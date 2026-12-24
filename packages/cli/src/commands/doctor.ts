import { rootAt, rootName } from '../core/config.js'
import { awsExplained, awsHelp, explainAwsError } from '../aws/errors.js'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { FUNCTION_SIZE_LIMIT, extractOptions, type EdgeOptions } from '@kkanari/edge'
import { emptyChannel, liveCanary } from '../core/actions.js'
import { configId, toEdgeOptions } from '../core/config.js'
import { ConflictError, type KvsView, type SiteResponse } from '../ports/index.js'
import type { BehaviorLike, CachePolicyLike, DeployedFunction, DistributionConfigLike } from '../ports/infra.js'
import type { Ctx } from './context.js'
import { KVS_PRICE_CHECKED, estimateCost } from './tick.js'

/**
 * 점검 결과 한 줄.
 * unknown은 "확인하지 못했다"다. 읽지 못한 것을 정상이라고 하지 않는다 (R2).
 */
export interface Finding {
  id: string
  level: 'ok' | 'info' | 'warn' | 'fail' | 'unknown'
  message: string
  /** 고치는 법. 명령이면 그대로 쳐서 되는 것만 적는다 (R5) */
  fix?: string
}

export interface DoctorArgs {
  /** 함수를 배포에 붙이기 전, 또는 뗀 뒤의 점검. 함수가 붙어 있지 않은 것이 정상이다 */
  preflight?: boolean
  /** KVS에 첫 값("카나리 없음")이 없으면 넣는다. 그 밖의 것은 고치지 않는다 */
  fix?: boolean
  /** 설정의 provider.distributionId 대신 볼 배포 */
  distribution?: string
  /** 저장소(CI 설정)를 훑을 폴더 */
  cwd: string
}

export interface DoctorResult {
  ok: boolean
  /** KVS나 버킷을 읽지 못했다(로그인이 없는 것도 여기다). 실패가 없어도 종료 코드는 1이다 */
  blind: boolean
  findings: Finding[]
}

/** 이것을 읽지 못했으면 점검이 끝난 것이 아니다. 배포 설정이나 버킷 정책은 권한이 좁아 못 읽을 수 있어 넣지 않는다 */
const MUST_READ = new Set(['aws.login', 'kvs.read', 'bucket.read'])

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 로그인이나 권한 문제면 할 일을 적는다. 아니면 원래의 안내를 쓴다 */
function fixFor(e: unknown, command: string, otherwise?: string): string | undefined {
  const help = awsHelp(e, command).filter((l) => !l.startsWith('자세히'))
  return help.length ? help.join('\n      ') : otherwise
}

// ───────────────────────── KVS ─────────────────────────

export function inspectKvs(view: KvsView, o: { app: string; key: string; nowMs: number }): Finding[] {
  if (view.channelState === 'missing') {
    return [
      {
        id: 'kvs.value',
        level: 'fail',
        message: `KVS에 '${o.key}' 값이 없다. 값이 없으면 명령은 "확인하지 못했다"로 끝나고 카나리를 시작할 수 없다`,
        fix: 'Terraform 모듈을 apply하면 첫 값이 들어간다. 이미 있는 KVS를 쓰는 경우: kkanari doctor --fix',
      },
    ]
  }
  if (view.channelState === 'broken' || !view.channel) {
    return [
      {
        id: 'kvs.value',
        level: 'fail',
        message: `KVS의 '${o.key}' 값을 읽을 수 없다(손상됐거나 이 CLI보다 새 형식이다). 엣지 함수는 이것을 카나리가 없는 것으로 본다`,
        fix: 'kkanari rollback --force',
      },
    ]
  }
  const ch = view.channel
  const out: Finding[] = []
  if (ch.app !== o.app) {
    return [
      {
        id: 'kvs.app',
        level: 'fail',
        message: `KVS의 '${o.key}' 값은 앱 '${ch.app}'의 것이다. 이 설정의 앱은 '${o.app}'이다`,
        fix: '설정의 app, provider.kvsArn, provider.key를 확인한다. 앱마다 KVS 키가 달라야 한다',
      },
    ]
  }
  if (!ch.canary) out.push({ id: 'kvs.value', level: 'ok', message: 'KVS 값을 읽었다. 카나리 없음' })
  else if (liveCanary(ch, new Date(o.nowMs))) out.push({ id: 'kvs.value', level: 'ok', message: `KVS 값을 읽었다. 카나리 ${ch.canary} ${ch.weight}%` })
  else {
    out.push({
      id: 'kvs.expired',
      level: 'warn',
      message: `카나리 ${ch.canary}는 유효 시간이 지나 꺼졌는데 값이 남아 있다. 방문자는 모두 사내 배포를 본다`,
      fix: `kkanari rollback ${ch.canary}`,
    })
  }
  if (view.run.kind === 'broken' || view.run.kind === 'newer') {
    out.push({
      id: 'kvs.run',
      level: 'warn',
      message: `진행 상태('${o.key}.run')를 읽을 수 없다(${view.run.kind === 'newer' ? '이 CLI보다 새 형식' : '손상'}). 방문자가 보는 것에는 영향이 없다`,
      ...(ch.canary ? { fix: `kkanari rollback ${ch.canary}` } : {}),
    })
  } else if (ch.canary && (view.run.kind !== 'run' || view.run.run.canary !== ch.canary || view.run.run.salt !== ch.salt)) {
    out.push({
      id: 'kvs.run',
      level: 'warn',
      message: `진행 상태('${o.key}.run')가 지금 카나리 ${ch.canary}의 것이 아니다. 언제 누가 시작했는지 알 수 없다`,
    })
  }
  return out
}

// ───────────────────────── 버킷 정책 (순수) ─────────────────────────

/**
 * 버킷 정책이 내부 파일(`_canary/*`, `_release.json`)을 CloudFront에 거부하는지.
 * 엣지 함수가 먼저 막지만, 함수를 떼면 이 거부만 남는다. 없으면 실행자·커밋·앱 이름이 주소로 보인다.
 */
export function inspectBucketPolicy(policy: string | null, o: { bucket: string; prefix: string }): Finding[] {
  const targets = `/${o.prefix}/_canary/*, /${o.prefix}/*/_release.json`
  const fix = `버킷 정책에 CloudFront에 대한 Deny(s3:GetObject)를 넣는다: ${targets}. 예시는 infra/terraform/README.md`
  if (!policy) {
    return [{ id: 'bucket.policy', level: 'fail', message: '버킷 정책이 없다. 엣지 함수를 떼면 이력과 배포 기록이 주소로 보인다', fix }]
  }
  let statements: Record<string, unknown>[]
  try {
    const doc = JSON.parse(policy) as { Statement?: unknown }
    statements = (Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement]).filter(Boolean) as Record<string, unknown>[]
  } catch {
    return [{ id: 'bucket.policy', level: 'unknown', message: '버킷 정책을 해석하지 못해 내부 파일을 막는지 확인하지 못했다' }]
  }
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === undefined ? [] : [String(v)])
  const arnMatches = (pattern: string, arn: string) =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(arn)
  const denies = (arn: string) =>
    statements.some((st) => {
      if (st.Effect !== 'Deny') return false
      if (!list(st.Action).some((a) => a === '*' || a === 's3:*' || a === 's3:GetObject' || a === 's3:Get*')) return false
      const principal = st.Principal as unknown
      const forCloudFront =
        principal === '*' ||
        (typeof principal === 'object' &&
          principal !== null &&
          (list((principal as Record<string, unknown>).Service).includes('cloudfront.amazonaws.com') || list((principal as Record<string, unknown>).AWS).includes('*')))
      return forCloudFront && list(st.Resource).some((r) => arnMatches(r, arn))
    })
  const base = `arn:aws:s3:::${o.bucket}/${o.prefix}`
  const missing = [
    denies(`${base}/_canary/owner.json`) && denies(`${base}/_canary/history/x.json`) ? null : `/${o.prefix}/_canary/*`,
    denies(`${base}/a1b2c3d/_release.json`) ? null : `/${o.prefix}/*/_release.json`,
  ].filter((m): m is string => m !== null)
  if (missing.length) {
    return [{ id: 'bucket.policy', level: 'fail', message: `버킷 정책이 CloudFront에 ${missing.join(', ')}를 거부하지 않는다. 엣지 함수를 떼면 주소로 보인다`, fix }]
  }
  return [{ id: 'bucket.policy', level: 'ok', message: '버킷 정책이 내부 파일을 CloudFront에 거부한다 (엣지 함수를 떼도 보이지 않는다)' }]
}

// ───────────────────────── 배포 (순수) ─────────────────────────

const VIEWER_EVENTS = ['viewer-request', 'viewer-response'] as const
type ViewerEvent = (typeof VIEWER_EVENTS)[number]

const ASSET_EXTENSIONS = ['js', 'mjs', 'css', 'json', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'ico', 'woff', 'woff2', 'ttf', 'mp4', 'wasm']

/** CloudFront 경로 패턴(*는 0자 이상, ?는 한 글자)이 경로에 맞는지. 대소문자를 구분한다 */
export function matchPathPattern(pattern: string, path: string): boolean {
  const body = (pattern.startsWith('/') ? pattern : `/${pattern}`)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${body}$`).test(path)
}

/** 키 순서와 상관없이 비교한다. Terraform의 jsonencode는 객체 키를 알파벳순으로 내보낸다 */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined && o[k] !== null)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

const OPTION_FIELDS = ['key', 'prefix', 'id', 'now', 'pagePatterns', 'alwaysStable', 'cookie', 'maxAgeDays', 'stableUserAgents', 'segments'] as const

function cookieInKey(behavior: string | undefined, names: string[], cookie: string): boolean {
  const ours = (n: string) => n === cookie || n === `${cookie}_pin` || n === '*'
  if (!behavior || behavior === 'none') return false
  if (behavior === 'whitelist') return names.some(ours)
  if (behavior === 'allExcept') return !names.includes(cookie)
  return true
}

/** `bucket.s3.ap-northeast-2.amazonaws.com` → bucket. S3 주소가 아니면 null */
function bucketOfOrigin(domain: string): string | null {
  const m = /^(.+?)\.s3[.-](?:website[.-])?(?:[a-z0-9-]+\.)?amazonaws\.com(?:\.cn)?$/.exec(domain)
  return m ? (m[1] as string) : null
}

export interface InspectInput {
  distributionConfig: DistributionConfigLike
  /** 기본 동작이 캐시 정책을 쓸 때. 읽지 못했으면 undefined */
  cachePolicy?: CachePolicyLike | null | undefined
  /** 설정에서 빠른 롤백을 켰다. 캐시 정책의 최소 캐시 시간을 함께 본다 */
  fastRollback?: boolean
  /** 기본 동작에 붙은 함수의 코드. 읽지 못했으면 undefined */
  functions: Partial<Record<ViewerEvent, DeployedFunction | null>>
  /** 설정 파일에서 만든 옵션. secret은 비교하지 않는다 */
  expected: EdgeOptions
  kvsArn: string
  bucket: string
  preflight: boolean
}

export interface InspectOutput {
  findings: Finding[]
  /** 요청 함수가 이 설정(앱·KVS·키)으로 만든 것이고 그 KVS에 묶여 있다. `--fix`가 이것을 근거로 첫 값을 넣는다 */
  requestFunctionIsOurs: boolean
}

/** 배포 설정과 붙어 있는 함수 코드를 보고 연결 상태와 걸림돌을 찾는다. I/O 없음 */
export function inspectDistribution(input: InspectInput): InspectOutput {
  const { distributionConfig: dc, expected, preflight } = input
  const findings: Finding[] = []
  const behavior: BehaviorLike = dc.DefaultCacheBehavior ?? {}
  const lambdas = behavior.LambdaFunctionAssociations?.Items ?? []
  const prefix = expected.prefix
  let requestFunctionIsOurs = false

  for (const event of VIEWER_EVENTS) {
    const id = `dist.${event}`
    const lambda = lambdas.find((l) => l.EventType === event)
    if (lambda) {
      findings.push({
        id,
        level: 'fail',
        message: `기본 동작의 ${event}에 Lambda@Edge가 있다 (${lambda.LambdaFunctionARN}). 같은 이벤트에 CloudFront Function을 함께 붙일 수 없다. 지원하지 않는 구성이다`,
      })
      continue
    }
    const arn = behavior.FunctionAssociations?.Items?.find((a) => a.EventType === event)?.FunctionARN
    if (!arn) {
      findings.push(
        preflight
          ? { id, level: 'ok', message: `기본 동작의 ${event}가 비어 있다` }
          : { id, level: 'fail', message: `기본 동작의 ${event}에 엣지 함수가 붙어 있지 않다`, fix: `Terraform 모듈의 ${event === 'viewer-request' ? 'viewer_request_function_arn' : 'viewer_response_function_arn'}을 기본 캐시 동작에 연결하고 apply한다` },
      )
      continue
    }
    const fn = input.functions[event]
    if (fn === undefined) {
      findings.push({ id, level: 'unknown', message: `기본 동작의 ${event}에 함수가 붙어 있다 (${arn}). 코드를 읽지 못해 kkanari의 것인지 확인하지 못했다` })
      continue
    }
    const options = fn ? extractOptions(fn.code) : null
    if (!fn || !options) {
      findings.push({
        id,
        level: 'fail',
        message: `기본 동작의 ${event}에 kkanari가 아닌 함수가 있다 (${arn}). 이벤트 하나에는 함수 하나만 붙는다. kkanari는 이 함수를 덮어쓰지 않는다`,
        fix: '기존 함수의 코드를 kkanari 함수와 손으로 합쳐야 한다. 합치는 기능은 아직 없다',
      })
      continue
    }
    if (preflight) {
      findings.push({ id, level: 'warn', message: `기본 동작의 ${event}에 kkanari 함수가 아직 붙어 있다 (${arn}). 뗀 뒤라면 배포 설정이 아직 반영되지 않은 것이다` })
    } else {
      findings.push({ id, level: 'ok', message: `기본 동작의 ${event}에 kkanari 함수가 붙어 있다` })
    }
    if (options.proto !== expected.proto) {
      findings.push({
        id: `function.${event}.proto`,
        level: 'fail',
        message: `${event} 함수의 형식 버전(${options.proto})이 이 CLI(${expected.proto})와 다르다`,
        fix: options.proto < expected.proto ? 'Terraform 모듈을 이 CLI와 같은 버전으로 올리고 apply한다' : 'CLI(@kkanari/cli)를 올린다',
      })
    }
    const differing = OPTION_FIELDS.filter((f) => canonical(options[f]) !== canonical(expected[f]))
    if (differing.length) {
      findings.push({
        id: `function.${event}.options`,
        level: 'fail',
        message: `${event} 함수에 들어 있는 옵션이 설정 파일과 다르다: ${differing
          .map((f) => (f === 'id' ? 'id (앱 이름·KVS·키 가운데 하나가 다르다)' : `${f} (함수 ${JSON.stringify(options[f])} / 설정 ${JSON.stringify(expected[f])})`))
          .join(', ')}`,
        fix: `Terraform 모듈의 변수와 kkanari.config.ts에서 ${differing.map((f) => (f === 'id' ? 'app·kvs_key·KVS' : f)).join(', ')}를 같게 맞춘다`,
      })
    } else if (options.proto === expected.proto) {
      findings.push({ id: `function.${event}.options`, level: 'ok', message: `${event} 함수의 옵션이 설정 파일과 같다` })
    }
    if (event === 'viewer-request') {
      if (fn.kvsArn !== input.kvsArn) {
        findings.push({
          id: 'function.kvs',
          level: 'fail',
          message: `요청 함수에 묶인 KVS(${fn.kvsArn ?? '없음'})가 설정의 provider.kvsArn과 다르다. 명령이 바꾼 값을 엣지가 읽지 못한다`,
          fix: '설정의 provider.kvsArn을 Terraform 모듈 출력 kvs_arn으로 맞춘다',
        })
      } else if (!differing.includes('id') && !differing.includes('key')) {
        requestFunctionIsOurs = true
      }
    }
    const size = Buffer.byteLength(fn.code)
    if (FUNCTION_SIZE_LIMIT - size < 200) {
      findings.push({
        id: `function.${event}.size`,
        level: 'warn',
        message: `${event} 함수가 ${size}B로 한도 ${FUNCTION_SIZE_LIMIT}B까지 ${FUNCTION_SIZE_LIMIT - size}B 남았다`,
        fix: 'segments·pagePatterns·alwaysStable·stableUserAgents를 줄인다',
      })
    }
  }

  // 오리진
  const origins = dc.Origins?.Items ?? []
  const origin = origins.find((o) => o.Id === behavior.TargetOriginId)
  if (!origin?.DomainName) {
    findings.push({ id: 'dist.origin', level: 'fail', message: `기본 동작의 오리진(${behavior.TargetOriginId ?? '지정 없음'})을 오리진 목록에서 찾지 못했다` })
  } else {
    const bucket = bucketOfOrigin(origin.DomainName)
    if (!bucket) {
      findings.push({ id: 'dist.origin', level: 'unknown', message: `기본 동작의 오리진(${origin.DomainName})이 S3 버킷 주소가 아니다. 버킷 ${input.bucket}을 그대로 내보내는지 확인하지 못했다` })
    } else if (bucket !== input.bucket) {
      findings.push({
        id: 'dist.origin',
        level: 'fail',
        message: `기본 동작은 버킷 ${bucket}을 보는데 설정의 provider.bucket은 ${input.bucket}이다. 카나리 파일을 올려도 방문자가 받지 못한다`,
        fix: '설정의 provider.bucket 또는 provider.distributionId를 바로잡는다',
      })
    } else {
      findings.push({ id: 'dist.origin', level: 'ok', message: `기본 동작의 오리진이 설정한 버킷(${input.bucket})이다` })
    }
    if (origin.OriginPath) {
      findings.push({
        id: 'dist.origin-path',
        level: 'fail',
        message: `기본 동작의 오리진에 OriginPath(${origin.OriginPath})가 있다. 엣지는 /${prefix}/<릴리스>/로 보내지만 S3에서는 ${origin.OriginPath}/${prefix}/<릴리스>/를 찾는다. 아직 지원하지 않는 구성이다`,
      })
    }
  }

  // SPA 오류 응답: 사내 배포가 쓰는 것이다. 지우지 않는다
  const fallback = (dc.CustomErrorResponses?.Items ?? []).filter((r) => (r.ErrorCode === 403 || r.ErrorCode === 404) && r.ResponsePagePath)
  findings.push(
    fallback.length
      ? { id: 'dist.error-pages', level: 'ok', message: `오류 응답 ${fallback.map((r) => `${r.ErrorCode} → ${r.ResponsePagePath}`).join(', ')}이 있다. 사내 배포가 쓰므로 그대로 둔다` }
      : { id: 'dist.error-pages', level: 'info', message: '배포에 403/404 오류 응답이 없다. 깊은 주소(/products/1)를 다른 방법으로 처리하고 있지 않다면 SPA 화면이 열리지 않는다' },
  )

  // 캐시 키
  const cookie = expected.cookie
  const SPLIT = `방문자 쿠키 ${cookie}가 캐시 키에 들어가 방문자마다 캐시가 따로 생긴다`
  if (behavior.CachePolicyId) {
    const params = input.cachePolicy?.ParametersInCacheKeyAndForwardedToOrigin
    if (!input.cachePolicy) {
      findings.push({ id: 'dist.cache-key', level: 'unknown', message: `캐시 정책 ${behavior.CachePolicyId}를 읽지 못해 캐시 키를 확인하지 못했다` })
    } else if (cookieInKey(params?.CookiesConfig?.CookieBehavior, params?.CookiesConfig?.Cookies?.Items ?? [], cookie)) {
      findings.push({
        id: 'dist.cache-key',
        level: 'warn',
        message: `캐시 정책 ${input.cachePolicy.Name ?? behavior.CachePolicyId}의 쿠키 설정이 ${params?.CookiesConfig?.CookieBehavior}다. 카나리 중에는 ${SPLIT}`,
        fix: '기본 동작의 캐시 정책에서 쿠키를 none으로 둔다. 엣지 함수가 캐시 조회 전에 주소를 바꾸므로 쿠키가 캐시 키에 있을 필요가 없다',
      })
    } else {
      findings.push({ id: 'dist.cache-key', level: 'ok', message: '캐시 키에 방문자 쿠키가 들어가지 않는다' })
    }
    // 빠른 롤백은 카나리의 첫 화면을 사내 배포의 것으로 덮어쓴다. 최소 캐시 시간만큼은 엣지가 옛 화면을 계속 준다
    const minTtl = input.cachePolicy?.MinTTL
    if (input.fastRollback && typeof minTtl === 'number' && minTtl > FAST_ROLLBACK_TTL_SEC) {
      findings.push({
        id: 'dist.min-ttl',
        level: 'info',
        message: `캐시 정책 ${input.cachePolicy?.Name ?? behavior.CachePolicyId}의 최소 캐시 시간이 ${minTtl}초다. 롤백할 때 카나리의 첫 화면을 사내 배포의 것으로 덮어쓰는 효과가 그만큼 늦게 나타난다 (KVS가 퍼지는 약 1분보다 길면 효과가 없다)`,
        fix: '롤백이 몇 초 안에 보이게 하려면 최소 캐시 시간이 0~1초인 캐시 정책을 쓴다 (예: 관리형 CachingOptimized)',
      })
    }
  } else if (behavior.ForwardedValues) {
    const cookies = behavior.ForwardedValues.Cookies
    if (cookieInKey(cookies?.Forward, cookies?.WhitelistedNames?.Items ?? [], cookie)) {
      findings.push({ id: 'dist.cache-key', level: 'warn', message: `기본 동작이 옛 방식(ForwardedValues)으로 쿠키를 전달한다(${cookies?.Forward}). 카나리 중에는 ${SPLIT}`, fix: '캐시 정책으로 바꾸거나 쿠키 전달을 none으로 둔다' })
    } else {
      findings.push({ id: 'dist.cache-key', level: 'ok', message: '캐시 키에 방문자 쿠키가 들어가지 않는다' })
    }
  }

  // 다른 동작이 카나리 파일을 다른 오리진으로 가져가면 카나리 방문자의 화면이 깨진다 (*.png, *.woff2 같은 동작이 흔하다)
  const others = dc.CacheBehaviors?.Items ?? []
  const samples = ASSET_EXTENSIONS.flatMap((ext) => [`/${prefix}/a1b2c3d/assets/x.${ext}`, `/${prefix}/a1b2c3d/x.${ext}`])
  const stealing = others.filter((b) => b.PathPattern && b.TargetOriginId !== behavior.TargetOriginId && samples.some((s) => matchPathPattern(b.PathPattern as string, s)))
  if (stealing.length) {
    findings.push({
      id: 'dist.behaviors',
      level: 'fail',
      message: `동작 ${stealing.map((b) => b.PathPattern).join(', ')}가 /${prefix}/ 아래의 파일을 다른 오리진으로 보낸다. 카나리 방문자가 그 파일을 받지 못한다`,
      fix: `그 패턴을 좁히거나, /${prefix}/* 동작을 더 앞 순서에 두어 이 버킷으로 보낸다`,
    })
  } else if (others.length) {
    findings.push({ id: 'dist.behaviors', level: 'info', message: `다른 동작 ${others.length}개(${others.map((b) => b.PathPattern).join(', ')})의 주소는 카나리 대상이 아니다. 엣지 함수는 기본 동작에만 붙는다` })
  }
  return { findings, requestFunctionIsOurs }
}

// ───────────────────────── 저장소 (순수) ─────────────────────────

export interface RepoFile {
  /** cwd 기준, 슬래시 구분 */
  path: string
  content: string
}

const CI_FILE_RE = /^(\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|bitbucket-pipelines\.yml|Jenkinsfile|buildspec\.ya?ml)$|(^|\/)package\.json$|\.sh$/
const SOURCE_RE = /(^|\/)src\/.+\.(m?[jt]sx?|vue|svelte|html)$/

function globMatches(glob: string, path: string): boolean {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${body}$`).test(path)
}

/** 줄 끝의 \로 이어진 명령을 한 줄로 합친다 */
function logicalLines(content: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = []
  let pending: { line: number; text: string } | null = null
  const rows = content.split(/\r?\n/)
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i] as string
    const continued = /\\\s*$/.test(raw)
    const text = raw.replace(/\\\s*$/, ' ')
    if (pending) pending.text += text.trimStart()
    else pending = { line: i + 1, text }
    if (!continued) {
      out.push(pending)
      pending = null
    }
  }
  if (pending) out.push(pending)
  return out
}

/** CI 설정과 소스에서 카나리를 깨뜨릴 것을 찾는다. I/O 없음 */
export function scanRepository(files: RepoFile[], o: { prefix: string }): Finding[] {
  const findings: Finding[] = []
  const sample = `${o.prefix}/a1b2c3d/index.html`
  const swFiles = new Set<string>()
  for (const file of files) {
    if (CI_FILE_RE.test(file.path)) {
      for (const { line, text } of logicalLines(file.content)) {
        if (/\bs3\s+sync\b/.test(text) && /--delete\b/.test(text)) {
          const excludes = [...text.matchAll(/--exclude[=\s]+(?:\\?["'])?([^"'\s\\]+)/g)].map((m) => m[1] as string)
          if (!excludes.some((glob) => globMatches(glob, sample))) {
            findings.push({
              id: `repo.sync-delete:${file.path}:${line}`,
              level: 'fail',
              message: `${file.path}:${line}의 \`s3 sync --delete\`가 버킷의 ${o.prefix}/ 폴더를 지운다. 사내 배포가 돌 때마다 나가고 있는 카나리의 파일과 이력이 사라진다`,
              fix: `그 명령에 --exclude "${o.prefix}/*"를 붙인다`,
            })
          }
        }
      }
    }
    if (/(^|\/)package\.json$/.test(file.path) && /"(vite-plugin-pwa|next-pwa|@ducanh2912\/next-pwa|workbox-[a-z-]+)"\s*:/.test(file.content)) swFiles.add(file.path)
    if (SOURCE_RE.test(file.path) && /serviceWorker\s*\.\s*register\s*\(|\bworkbox\b/.test(file.content)) swFiles.add(file.path)
  }
  if (swFiles.size) {
    findings.push({
      id: 'repo.service-worker',
      level: 'warn',
      message: `서비스 워커를 쓰는 흔적이 있다 (${[...swFiles].slice(0, 5).join(', ')}${swFiles.size > 5 ? ' 외' : ''}). 서비스 워커가 HTML을 캐시하면 엣지를 거치지 않아 비율과 롤백이 듣지 않는다. 지원하지 않는 구성이다`,
      fix: '서비스 워커가 HTML(내비게이션 요청)을 캐시하지 않게 한다',
    })
  }
  if (!findings.length) findings.push({ id: 'repo', level: 'ok', message: `저장소의 CI 설정과 소스 ${files.length}개 파일에서 걸리는 것을 찾지 못했다` })
  return findings
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.turbo', '.cache', 'coverage', '.kkanari', '.terraform'])
const MAX_FILES = 2000
const MAX_BYTES = 512 * 1024

/** scanRepository가 볼 파일만 모은다. 파일 2,000개까지만 훑는다 */
export function collectRepoFiles(cwd: string): RepoFile[] {
  const out: RepoFile[] = []
  let visited = 0
  const queue: string[] = ['']
  while (queue.length && visited < MAX_FILES) {
    const rel = queue.shift() as string
    let entries
    try {
      entries = readdirSync(join(cwd, rel), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && path.split('/').length <= 8) queue.push(path)
        continue
      }
      if (!entry.isFile() || ++visited > MAX_FILES) continue
      if (!CI_FILE_RE.test(path) && !SOURCE_RE.test(path)) continue
      try {
        const abs = join(cwd, path)
        if (statSync(abs).size >= MAX_BYTES) continue
        const content = readFileSync(abs, 'utf8')
        if (!content.includes('\u0000')) out.push({ path, content })
      } catch {
        // 읽지 못하는 파일은 건너뛴다
      }
    }
  }
  return out
}

// ───────────────────────── 사이트 (방문자가 쓰는 주소로 받아 본다) ─────────────────────────

function maxAge(cacheControl: string | undefined): number | null {
  if (!cacheControl) return null
  if (/no-store|no-cache/.test(cacheControl)) return 0
  const m = /max-age=(\d+)/.exec(cacheControl)
  return m ? Number(m[1]) : null
}

function seconds(n: number): string {
  if (n < 120) return `${n}초`
  if (n < 7200) return `${Math.round(n / 60)}분`
  if (n < 172800) return `${Math.round(n / 3600)}시간`
  return `${Math.round(n / 86400)}일`
}

/** 최소 캐시 시간이 이보다 길면 빠른 롤백이 눈에 띄게 늦다 */
const FAST_ROLLBACK_TTL_SEC = 5

const looksLikeHtml = (res: SiteResponse): boolean => /^\s*<(!doctype|html)/i.test(res.body.subarray(0, 200).toString('utf8'))

async function checkSite(ctx: Ctx, view: KvsView | null, preflight: boolean): Promise<Finding[]> {
  const { provider } = ctx.config
  const site = provider.siteUrl
  if (!site) {
    return [{ id: 'site', level: 'unknown', message: '설정에 provider.siteUrl이 없어 방문자 쪽은 확인하지 못했다', fix: "설정의 provider에 siteUrl: 'https://<사이트 주소>'를 넣는다" }]
  }
  const findings: Finding[] = []
  const prefix = provider.prefix
  const get = async (path: string, headers?: Record<string, string>): Promise<SiteResponse | Error> => {
    try {
      return await ctx.fetch(`${site}${path}`, headers)
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e))
    }
  }

  // 1. 요청 함수: 내부 파일 주소에 함수가 직접 주는 빈 403이 오는지. S3의 403은 본문이 있고, SPA 오류 응답은 200이다
  const probe = await get(`/${prefix}/_canary/owner.json`)
  if (probe instanceof Error) {
    return [{ id: 'site.reach', level: 'unknown', message: `사이트(${site})에 요청하지 못해 방문자 쪽은 확인하지 못했다: ${probe.message}` }]
  }
  const functionAnswered = probe.status === 403 && probe.body.length === 0
  /** 엣지가 KVS의 새 값을 아직 받지 못했다. 방금 바꾼 것이 퍼지는 중이다 */
  let spreading = false
  let exposed = false
  if (probe.status === 200 && !looksLikeHtml(probe)) {
    exposed = true
    findings.push({
      id: 'site.internal',
      level: 'fail',
      message: `내부 파일이 주소로 보인다: ${site}/${prefix}/_canary/owner.json 이 200을 준다`,
      fix: `버킷 정책에 CloudFront에 대한 Deny를 넣는다: /${prefix}/_canary/*, /${prefix}/*/_release.json`,
    })
  }
  if (preflight) {
    if (functionAnswered) findings.push({ id: 'site.function', level: 'warn', message: '요청 함수가 아직 응답한다. 뗀 뒤라면 배포 설정이 퍼지는 중이다(몇 분 걸린다)' })
    else if (!exposed) findings.push({ id: 'site.function', level: 'ok', message: '요청 함수가 붙어 있지 않고, 내부 파일은 주소로 보이지 않는다' })
    if (!functionAnswered) findings.push({ id: 'site.release-html', level: 'info', message: `함수가 없는 동안에는 올려 둔 카나리 빌드를 /${prefix}/<릴리스>/index.html 주소로 열 수 있다. 이력·소유자·배포 기록은 버킷 정책이 막는다` })
  } else if (functionAnswered) {
    findings.push({ id: 'site.function', level: 'ok', message: `요청 함수가 ${site}에서 응답한다` })
  } else {
    findings.push({
      id: 'site.function',
      level: 'fail',
      message: `요청 함수가 ${site}에서 응답하지 않는다 (/${prefix}/_canary/owner.json: ${probe.status}). 함수가 붙어 있지 않거나, 함수의 prefix가 설정과 다르거나, siteUrl이 다른 배포의 주소다`,
      fix: 'Terraform 모듈의 함수 두 개를 기본 캐시 동작에 연결했는지, 모듈의 prefix와 설정의 provider.prefix가 같은지 확인한다',
    })
  }

  // 2. 상태 주소: 함수가 이 설정으로 만든 것인지(h), 엣지가 KVS와 같은 값을 보는지
  if (!preflight && functionAnswered) {
    const now = await get(`/${prefix}/_canary/now`)
    if (now instanceof Error) {
      findings.push({ id: 'site.now', level: 'unknown', message: `상태 주소를 읽지 못했다: ${now.message}` })
    } else if (!provider.publicStatus) {
      findings.push(
        now.status === 403
          ? { id: 'site.now', level: 'ok', message: '상태 주소(_canary/now)가 꺼져 있다 (설정대로)' }
          : { id: 'site.now', level: 'fail', message: `설정은 provider.publicStatus: false인데 상태 주소가 ${now.status}를 준다. 함수는 공개하도록 만들어졌다`, fix: 'Terraform 모듈에 public_status = false를 주고 apply한다' },
      )
    } else if (now.status !== 200) {
      findings.push({ id: 'site.now', level: 'fail', message: `상태 주소(/${prefix}/_canary/now)가 ${now.status}를 준다. 함수는 공개하지 않도록 만들어졌는데 설정은 공개다`, fix: 'Terraform 모듈의 public_status와 설정의 provider.publicStatus를 맞춘다' })
    } else {
      let body: { c?: unknown; w?: unknown; h?: unknown } | null | undefined
      try {
        body = JSON.parse(now.body.toString('utf8')) as typeof body
      } catch {
        body = undefined
      }
      const ch = view && view.channelState === 'ok' ? view.channel : null
      if (body === undefined) {
        findings.push({ id: 'site.now', level: 'unknown', message: '상태 주소의 응답을 해석하지 못했다' })
      } else if (body === null) {
        if (ch) {
          findings.push({
            id: 'site.now',
            level: 'fail',
            message: 'KVS API로는 값이 읽히는데 엣지는 읽지 못한다. 함수에 묶인 KVS나 키가 설정과 다르다. 이대로면 카나리를 시작해도 방문자에게 나가지 않는다',
            fix: 'Terraform 모듈의 kvs_key와 설정의 provider.key, 모듈 출력 kvs_arn과 설정의 provider.kvsArn을 맞춘다',
          })
        } else {
          findings.push({ id: 'site.now', level: 'info', message: '엣지도 KVS 값을 읽지 못한다 (위의 KVS 항목과 같은 원인)' })
        }
      } else if (body.h !== configId(ctx.config)) {
        findings.push({
          id: 'site.now',
          level: 'fail',
          message: `${site}의 함수는 다른 설정(앱 이름·KVS·키)으로 만든 것이다. 이 설정으로 명령을 쳐도 이 사이트의 방문자는 바뀌지 않는다`,
          fix: 'Terraform 모듈의 app·kvs_key와 설정의 app·provider.key·provider.kvsArn을 맞춘다. siteUrl이 다른 사이트의 주소는 아닌지도 본다',
        })
      } else if (ch && (body.c !== ch.canary || body.w !== Math.round(ch.weight * 100))) {
        findings.push({
          id: 'site.now',
          level: 'warn',
          message: `엣지가 보는 값(${body.c ? `카나리 ${String(body.c)} ${Number(body.w) / 100}%` : '카나리 없음'})이 KVS(${ch.canary ? `카나리 ${ch.canary} ${ch.weight}%` : '카나리 없음'})와 다르다. 방금 바꿨다면 퍼지는 중이다(1~2분)`,
          fix: '2분 뒤에 kkanari doctor를 다시 실행한다',
        })
        spreading = true
      } else {
        // KVS를 읽지 못했으면 비교한 것이 없다. 같다고 말하지 않는다
        findings.push({ id: 'site.now', level: 'ok', message: ch ? '함수가 이 설정으로 만든 것이고, 엣지가 KVS와 같은 값을 본다' : `함수가 이 설정으로 만든 것이다. 엣지는 ${body.c ? `카나리 ${String(body.c)} ${Number(body.w) / 100}%를 내보낸다` : '카나리가 없다'}고 한다 (KVS를 읽지 못해 비교하지 못했다)` })
      }
    }
  }

  const liveId = view && view.channelState === 'ok' && view.channel ? liveCanary(view.channel, ctx.clock.now()) : null
  // KVS를 읽지 못했으면 카나리가 없는지도 모른다. "없는데 붙는다"는 검사를 하지 않는다
  const knowNone = !!view && view.channelState === 'ok' && !liveId
  if (ctx.config.routing.mode === 'files') {
    // 고정 주소 파일을 나누는 설치: 화면은 내 것이 아니다. 적어 둔 주소를 받아 본다
    for (const file of ctx.config.routing.files) {
      const res = await get(file)
      if (res instanceof Error) {
        findings.push({ id: 'site.root', level: 'unknown', message: `${file}을 받지 못했다: ${res.message}` })
        continue
      }
      if (res.status !== 200 || looksLikeHtml(res)) {
        findings.push({ id: 'site.root', level: 'fail', message: `${site}${file}이 ${res.status !== 200 ? `${res.status}를 준다` : '파일 대신 HTML을 준다'}. 카나리로 뽑히지 않은 방문자가 받을 기존 파일이 버킷에 있어야 한다`, fix: '평소 방식으로 먼저 배포한다. kkanari는 버킷 루트에 쓰지 않는다' })
        continue
      }
      const age = maxAge(res.headers['cache-control'])
      if (age !== null && age > 300) {
        findings.push({
          id: 'site.root',
          level: 'warn',
          message: `브라우저가 ${file}을 ${seconds(age)} 캐시한다. 그동안 그 방문자는 카나리에 들어오지 않는다. 실제 비율이 설정보다 낮게 나온다`,
          fix: '기존 파일을 올릴 때 Cache-Control을 짧게(5분 이하나 no-cache) 준다',
        })
      } else {
        findings.push({ id: 'site.root', level: age === null ? 'info' : 'ok', message: age === null ? `${file}에 Cache-Control이 없다. 브라우저가 캐시하는 동안 그 방문자는 카나리에 들어오지 않는다` : `${file}의 브라우저 캐시가 ${age === 0 ? '매번 확인' : seconds(age)}이다` })
      }
      // 남의 사이트가 fetch, type="module", import()로 부르려면 CORS 헤더가 있어야 한다.
      // 실측: CloudFront의 Managed-SimpleCORS는 허용하지 않은 요청 헤더가 있으면 헤더를 붙이지 않는다. Chrome은 fetch와 모듈 요청에 priority를 붙인다
      const asked = { origin: 'https://kkanari-doctor.invalid' }
      const plain = await get(file, asked)
      const chrome = await get(file, { ...asked, priority: 'u=1' })
      if (!(plain instanceof Error) && !(chrome instanceof Error)) {
        const allowed = (r: SiteResponse) => r.headers['access-control-allow-origin'] !== undefined
        if (allowed(plain) && !allowed(chrome)) {
          findings.push({
            id: 'site.cors',
            level: 'warn',
            message: `${file}에 CORS 헤더가 붙다가, 브라우저가 붙이는 요청 헤더(priority)가 있으면 붙지 않는다. Chrome에서 fetch, type="module", import()로 부르면 막힌다. <script src>로만 부르면 괜찮다`,
            fix: '배포의 응답 헤더 정책이 요청 헤더를 허용하게 한다. CloudFront의 Managed-SimpleCORS가 이렇게 동작한다. Managed-CORS-With-Preflight나 Access-Control-Allow-Headers를 준 정책으로 바꾼다',
          })
        } else if (!allowed(chrome)) {
          findings.push({ id: 'site.cors', level: 'info', message: `${file}에 CORS 헤더가 없다. <script src>로 부르는 것은 된다. 남의 사이트가 fetch, type="module", import()로 부르면 브라우저가 막는다` })
        } else {
          findings.push({ id: 'site.cors', level: 'ok', message: `${file}에 CORS 헤더가 붙는다 (fetch, type="module", import()로도 부를 수 있다)` })
        }
      }
      if (knowNone && (res.headers['set-cookie'] !== undefined || res.headers['x-canary-release'] !== undefined)) {
        findings.push({ id: 'site.untouched', level: 'fail', message: `카나리가 없는데 ${file}의 응답에 kkanari의 쿠키나 헤더가 붙는다. 카나리가 없으면 붙이기 전과 같아야 한다` })
      }
    }
    if (!preflight && functionAnswered && liveId) {
      for (const file of ctx.config.routing.files) {
        const got = await get(`${file}?__canary=${liveId}`)
        const hit = !(got instanceof Error) && got.status === 200 && got.headers['x-canary-release'] === liveId && !looksLikeHtml(got)
        if (hit) findings.push({ id: 'site.canary', level: 'ok', message: `카나리 ${liveId}의 ${file}을 받았다` })
        else if (got instanceof Error) findings.push({ id: 'site.canary', level: 'unknown', message: `카나리 ${liveId}의 ${file}을 받지 못했다: ${got.message}` })
        else if (spreading) findings.push({ id: 'site.canary', level: 'unknown', message: `카나리 ${liveId}의 ${file}은 아직 확인하지 못했다. 엣지에 퍼지는 중이다`, fix: '2분 뒤에 kkanari doctor를 다시 실행한다' })
        else {
          findings.push({
            id: 'site.canary',
            level: 'fail',
            message: `카나리 ${liveId}의 ${file}을 받지 못했다 (응답 ${got.status}${got.headers['x-canary-release'] ? `, 받은 버전 ${got.headers['x-canary-release']}` : ''}). 카나리로 뽑힌 방문자가 깨진 파일을 받을 수 있다`,
            fix: `kkanari rollback ${liveId}`,
          })
        }
      }
    }
    return findings
  }

  // 3. 루트 화면: 브라우저가 오래 캐시하면 카나리 시작·비율·롤백이 그만큼 늦게 보인다
  const root = await get('/')
  if (root instanceof Error) {
    findings.push({ id: 'site.root', level: 'unknown', message: `첫 화면을 받지 못했다: ${root.message}` })
  } else if (root.status !== 200) {
    findings.push({ id: 'site.root', level: 'fail', message: `첫 화면(${site}/)이 ${root.status}를 준다. 버킷 루트에 사내 배포가 있는지 확인한다` })
  } else {
    const age = maxAge(root.headers['cache-control'])
    if (age === null) {
      findings.push({ id: 'site.root', level: 'info', message: '첫 화면에 Cache-Control이 없다. 브라우저가 알아서 얼마간 캐시할 수 있고, 그동안은 카나리 시작·비율 변경·롤백이 그 사람에게 보이지 않는다' })
    } else if (age > 300) {
      findings.push({
        id: 'site.root',
        level: 'warn',
        message: `브라우저가 첫 화면(HTML)을 ${seconds(age)} 캐시한다. 그동안은 카나리 시작·비율 변경·롤백이 그 사람에게 보이지 않는다`,
        fix: '사내 배포가 index.html을 올릴 때 Cache-Control을 no-cache나 5분 이하로 준다',
      })
    } else {
      findings.push({ id: 'site.root', level: 'ok', message: `첫 화면의 브라우저 캐시가 ${age === 0 ? '매번 확인' : seconds(age)}이다` })
    }
    const touched = (root.headers['set-cookie'] ?? '').includes(`${ctx.config.sticky.cookie}=`) || root.headers['x-canary-release'] !== undefined
    if (knowNone && touched) {
      findings.push({ id: 'site.untouched', level: 'fail', message: '카나리가 없는데 응답에 kkanari의 쿠키나 헤더가 붙는다. 카나리가 없으면 붙이기 전과 같아야 한다' })
    }
  }

  // 4. 깊은 주소: SPA면 화면이 와야 한다. 사내 배포가 원래 하던 일이고 kkanari는 바꾸지 않는다
  const deep = await get('/kkanari-doctor/deep-link')
  if (!(deep instanceof Error)) {
    findings.push(
      deep.status === 200 && looksLikeHtml(deep)
        ? { id: 'site.deep', level: 'ok', message: '깊은 주소(/a/b)에 화면이 온다' }
        : {
            id: 'site.deep',
            level: 'warn',
            message: `깊은 주소(/kkanari-doctor/deep-link)가 ${deep.status}를 준다. 카나리로 뽑힌 방문자는 엣지가 화면을 주지만, 나머지 방문자는 지금처럼 이 응답을 받는다`,
            fix: 'SPA라면 배포에 403/404 → /index.html 오류 응답이 있는지 확인한다',
          },
    )
  }

  // 5. 카나리가 나가는 중이면 그 화면과 화면이 가리키는 파일을 실제로 받아 본다
  if (!preflight && functionAnswered && liveId) {
    const page = await get('/', { cookie: `${ctx.config.sticky.cookie}_pin=${liveId}` })
    if (page instanceof Error) {
      findings.push({ id: 'site.canary', level: 'unknown', message: `카나리 화면을 받지 못했다: ${page.message}` })
    } else if (spreading && (page.status !== 200 || page.headers['x-canary-release'] !== liveId)) {
      // 엣지가 아직 이 카나리를 모른다. 화면이 안 오는 것은 당연하고, 멀쩡한 카나리를 끄라고 하면 안 된다
      findings.push({ id: 'site.canary', level: 'unknown', message: `카나리 ${liveId}의 화면은 아직 확인하지 못했다. 엣지에 퍼지는 중이다`, fix: '2분 뒤에 kkanari doctor를 다시 실행한다' })
    } else if (page.status !== 200 || page.headers['x-canary-release'] !== liveId) {
      findings.push({
        id: 'site.canary',
        level: 'fail',
        message: `카나리 ${liveId}의 화면을 받지 못했다 (응답 ${page.status}${page.headers['x-canary-release'] ? `, 받은 버전 ${page.headers['x-canary-release']}` : ''}). 카나리로 뽑힌 방문자가 깨진 화면을 볼 수 있다`,
        fix: `kkanari rollback ${liveId}`,
      })
    } else {
      const ref = new RegExp(`/${prefix}/${liveId}/[^"'\\s>]+\\.(?:js|css)`).exec(page.body.toString('utf8'))?.[0]
      // 엣지는 이 카나리로 보냈는데 화면에 이 릴리스의 파일이 하나도 없다: 첫 화면이 사내 배포의 것으로 덮여 있다.
      // 롤백하면서 덮어썼는데 KVS에는 카나리가 남은 것이다. 방문자는 사내 배포를 본다
      if (!ref && !page.body.includes(`/${prefix}/${liveId}/`)) {
        findings.push({
          id: 'site.canary',
          level: 'fail',
          message: `카나리 ${liveId}로 보내진 방문자가 받는 화면이 이 릴리스의 것이 아니다. 첫 화면이 사내 배포의 것으로 덮여 있다(롤백한 릴리스다). 방문자는 사내 배포를 보는데 KVS에는 카나리가 남아 있다`,
          fix: `kkanari rollback ${liveId}`,
        })
        return findings
      }
      const asset = ref ? await get(ref) : null
      if (asset && (asset instanceof Error || asset.status !== 200 || looksLikeHtml(asset))) {
        findings.push({
          id: 'site.canary',
          level: 'fail',
          message: `카나리 ${liveId}의 화면이 가리키는 파일(${ref})을 받지 못했다. 카나리 방문자의 화면이 깨진다. 사내 배포의 \`sync --delete\`가 지웠을 수 있다`,
          fix: `kkanari rollback ${liveId}`,
        })
      } else {
        findings.push({ id: 'site.canary', level: 'ok', message: `카나리 ${liveId}의 화면${ref ? '과 그 화면이 가리키는 파일' : ''}을 받았다` })
      }
    }
  }
  return findings
}

// ───────────────────────── 실행 ─────────────────────────

/**
 * 점검한다. `--fix` 없이는 아무것도 바꾸지 않는다.
 * KVS API는 읽기 두 번만 부른다 (`--fix`가 실제로 넣을 때만 더 부른다).
 */
export async function doctor(ctx: Ctx, args: DoctorArgs): Promise<DoctorResult> {
  const { config } = ctx
  const preflight = args.preflight === true
  const findings: Finding[] = [{ id: 'config', level: 'ok', message: `설정 파일을 읽었다 (앱 ${config.app}, 폴더 /${config.provider.prefix}/)` }]

  // KVS
  let view: KvsView | null = null
  let noLogin = false
  try {
    view = await ctx.store.read()
    findings.push(...inspectKvs(view, { app: config.app, key: config.provider.key, nowMs: ctx.clock.now().getTime() }))
  } catch (e) {
    const aws = awsExplained(explainAwsError(e))
    if (aws && aws.problem !== 'denied') {
      // 로그인이 없으면 아래의 AWS 항목도 모두 같은 이유로 실패한다. 한 번만 적는다
      noLogin = true
      findings.push({ id: 'aws.login', level: 'fail', message: `${message(e)}. KVS, 버킷, 배포 설정은 보지 못했다. 로그인 없이 되는 사이트 검사만 했다`, fix: fixFor(e, 'doctor') })
    } else {
      findings.push({ id: 'kvs.read', level: 'unknown', message: `KVS를 읽지 못해 지금 상태를 확인하지 못했다: ${message(e)}`, fix: fixFor(e, 'status', 'provider.kvsArn과 네트워크를 확인한다') })
    }
  }

  // 버킷: 사내 배포, 폴더 주인, 정책
  if (!noLogin) try {
    const root = await ctx.storage.getRoot()
    findings.push(
      root
        ? { id: 'bucket.root', level: 'ok', message: `${rootAt(config)}이 있다 (사내 배포)` }
        : { id: 'bucket.root', level: 'fail', message: `${rootAt(config)}이 없다. 카나리로 뽑히지 않은 방문자가 받을 것이 없다`, fix: '평소 방식으로 먼저 배포한다. kkanari는 버킷 루트에 쓰지 않는다' },
    )
    const owner = await ctx.storage.getOwner()
    if (owner === null) findings.push({ id: 'bucket.owner', level: 'info', message: `폴더 /${config.provider.prefix}/를 아직 아무 앱도 쓰지 않았다. 첫 canary 때 이 앱의 것으로 적는다` })
    else if (owner === config.app) findings.push({ id: 'bucket.owner', level: 'ok', message: `폴더 /${config.provider.prefix}/는 이 앱(${owner})의 것이다` })
    else {
      findings.push({
        id: 'bucket.owner',
        level: 'fail',
        message: `폴더 /${config.provider.prefix}/는 앱 '${owner}'이 쓰고 있다. 이 설정의 앱은 '${config.app}'이다`,
        fix: '앱마다 provider.prefix(와 Terraform 모듈의 prefix)를 다르게 준다',
      })
    }
  } catch (e) {
    findings.push({ id: 'bucket.read', level: 'unknown', message: `버킷 ${config.provider.bucket}을 읽지 못해 사내 배포와 폴더 주인을 확인하지 못했다: ${message(explainAwsError(e))}`, fix: fixFor(e, 'status') })
  }
  if (!noLogin) try {
    findings.push(...inspectBucketPolicy(await ctx.infra.bucketPolicy(config.provider.bucket), { bucket: config.provider.bucket, prefix: config.provider.prefix }))
  } catch (e) {
    findings.push({ id: 'bucket.policy', level: 'unknown', message: `버킷 정책을 읽지 못해 내부 파일을 막는지 확인하지 못했다: ${message(e)}`, fix: 's3:GetBucketPolicy 권한이 있는 자격 증명으로 실행하거나 콘솔에서 직접 본다' })
  }

  // 배포
  const expected = toEdgeOptions(config, '')
  const distributionId = args.distribution ?? config.provider.distributionId
  let requestFunctionIsOurs = false
  if (noLogin) {
    // 위에 한 번 적었다
  } else if (!distributionId) {
    findings.push({ id: 'dist.read', level: 'unknown', message: '어느 배포인지 몰라 함수 연결과 캐시 설정을 확인하지 못했다', fix: '설정의 provider에 distributionId를 넣는다 (또는 kkanari doctor --distribution <배포 ID>)' })
  } else {
    try {
      const dc = await ctx.infra.distribution(distributionId)
      const behavior = dc.DefaultCacheBehavior ?? {}
      let cachePolicy: CachePolicyLike | null | undefined
      if (behavior.CachePolicyId) cachePolicy = await ctx.infra.cachePolicy(behavior.CachePolicyId).catch(() => undefined)
      const functions: InspectInput['functions'] = {}
      for (const event of VIEWER_EVENTS) {
        const arn = behavior.FunctionAssociations?.Items?.find((a) => a.EventType === event)?.FunctionARN
        if (arn) functions[event] = await ctx.infra.liveFunction(arn).catch(() => undefined)
      }
      const inspected = inspectDistribution({ distributionConfig: dc, cachePolicy, fastRollback: config.rollback.fast, functions, expected, kvsArn: config.provider.kvsArn, bucket: config.provider.bucket, preflight })
      requestFunctionIsOurs = inspected.requestFunctionIsOurs
      findings.push(...inspected.findings)
    } catch (e) {
      findings.push({ id: 'dist.read', level: 'unknown', message: `배포 ${distributionId}의 설정을 읽지 못해 함수 연결을 확인하지 못했다: ${message(e)}`, fix: '배포 ID와 cloudfront:GetDistributionConfig 권한을 확인한다' })
    }
  }

  // 사이트
  findings.push(...(await checkSite(ctx, view, preflight)))

  // 저장소
  findings.push(...scanRepository(collectRepoFiles(args.cwd), { prefix: config.provider.prefix }))
  if (config.routing.mode === 'files') {
    findings.push({ id: 'note.files', level: 'info', message: `고정 주소 파일을 나눈다(${rootName(config)}). 남의 사이트에서 불러 갈 때는 쿠키가 오지 않아 IP·브라우저·언어로 방문자를 가른다. IP가 바뀌면 받는 버전도 바뀔 수 있다` })
  } else findings.push({ id: 'note.page-patterns', level: 'info', message: "점이 든 화면 주소(/user/john.doe)가 있으면 설정의 routing.pagePatterns에 적는다. 적지 않으면 파일로 보고 카나리를 주지 않는다" })

  if (config.rollback.fast) {
    // 권한은 써 보지 않고는 확실히 알 수 없다. 운영 버킷에 시험 삼아 쓰지 않는다
    findings.push({
      id: 'rollback.fast',
      level: 'info',
      message: '빠른 롤백이 켜져 있다(rollback.fast). 롤백하는 역할에 첫 화면을 복사하는 권한이 있는지는 확인하지 못했다. 써 보지 않고는 알 수 없다. 권한이 없으면 롤백은 되고, 퍼지는 대로(1분쯤) 꺼진다',
      fix: 'Terraform 모듈에 fast_rollback = true를 주고, 출력 control_policy_json을 롤백하는 역할에 붙였는지 본다',
    })
  }

  // 요금. 계속 도는 비용은 KVS API뿐이다
  findings.push(costFinding(config))

  // 지표 연결. 붙이기 전 점검(--preflight)에서는 보지 않는다
  if (!args.preflight) findings.push(...(await metricsFindings(ctx)))

  // --fix: 첫 값만 넣는다. 아무 키에나 넣으면 "값이 없으면 확인하지 못했다"는 검사가 소용없어진다.
  // 그래서 이 사이트의 요청 함수가 이 앱·KVS·키로 만든 것임을 배포 설정에서 확인했을 때만 넣는다
  if (args.fix && view && view.channelState === 'missing') {
    const at = findings.findIndex((f) => f.id === 'kvs.value')
    if (!requestFunctionIsOurs) {
      findings.splice(at + 1, 0, {
        id: 'kvs.fix',
        level: 'fail',
        message: '첫 값을 넣지 않았다. 배포에 붙은 요청 함수가 이 설정(앱·KVS·키)으로 만든 것인지 확인하지 못했다. 틀린 키에 값을 넣으면 나가는 카나리를 "없다"고 하게 된다',
        fix: '설정에 provider.distributionId를 넣고 함수를 붙인 뒤 다시 실행한다. 또는 Terraform 모듈을 apply한다',
      })
    } else if (ctx.dryRun) {
      findings.splice(at + 1, 0, { id: 'kvs.fix', level: 'info', message: `--dry-run: KVS의 '${config.provider.key}'에 "카나리 없음"을 넣을 것이다` })
    } else {
      try {
        const { etag, view: again } = await ctx.store.open()
        if (again.channelState === 'missing') await ctx.store.write(emptyChannel(config.app, 1), null, etag)
        findings.splice(at, 1, { id: 'kvs.value', level: 'ok', message: `KVS의 '${config.provider.key}'에 첫 값("카나리 없음")을 넣었다 (고침)` })
      } catch (e) {
        findings.splice(at + 1, 0, {
          id: 'kvs.fix',
          level: e instanceof ConflictError ? 'warn' : 'unknown',
          message: `첫 값을 넣지 못했다: ${message(e)}`,
          fix: 'kkanari doctor --fix',
        })
      }
    }
  }

  return { ok: !findings.some((f) => f.level === 'fail'), blind: findings.some((f) => MUST_READ.has(f.id) && f.level !== 'ok'), findings }
}

/** 실제 계정에서 끝까지 돌려 보지 못한 지표 연결. 확인하면 여기서 뺀다 */
const UNVERIFIED_PROVIDERS: Record<string, string> = { 'datadog-rum': 'Datadog RUM' }

/**
 * 지표 연결이 살아 있는지. 전체(릴리스 조건 없음)의 지난 24시간을 한 번 읽는다.
 * 이름이 틀려도 오류 없이 0으로 오는 도구가 있다(CloudWatch). 그러면 카나리는 "표본이 모자라 기다린다"에서 멈춘다.
 */
export async function metricsFindings(ctx: Pick<Ctx, 'config' | 'metrics' | 'clock'>): Promise<Finding[]> {
  const guard = ctx.config.guard
  if (!guard) return []
  const findings: Finding[] = []
  const type = guard.provider.type
  const until = new Date(ctx.clock.now())
  const since = new Date(until.getTime() - 24 * 3_600_000)
  try {
    const provider = await ctx.metrics()
    const total = await provider.getStats({ since, until })
    if (total.samples > 0) {
      findings.push({ id: 'metrics', level: 'ok', message: `지표를 읽었다 (${type}): 지난 24시간 전체 표본 ${total.samples}, 오류 ${total.errored}` })
    } else {
      findings.push({
        id: 'metrics',
        level: 'warn',
        message: `지표는 읽히지만 지난 24시간 전체 표본이 0이다 (${type}). 이름(프로젝트, 환경, 네임스페이스, 지표 이름)이 틀렸거나 앱이 아직 보내지 않는다. 이대로면 카나리는 "표본이 모자라 기다린다"에서 멈춘다`,
        fix: '설정의 guard.provider와 앱이 보내는 값을 맞춘다. 사내 배포도 릴리스 ID를 넘겨야 전체에 들어간다 (docs/metrics.md)',
      })
    }
  } catch (e) {
    findings.push({
      id: 'metrics',
      level: 'warn',
      message: `지표를 읽지 못했다 (${type}): ${message(e)}. 이대로면 자동으로 올리지도 롤백하지도 않는다`,
      fix: '토큰이 든 환경변수와 설정의 guard.provider를 확인한다 (docs/metrics.md)',
    })
  }
  const name = UNVERIFIED_PROVIDERS[type]
  if (name) {
    findings.push({
      id: 'metrics.unverified',
      level: 'warn',
      message: `${name} 연결은 실험이다. 실제 계정에서 끝까지 돌려 보지 못했다. 처음에는 낮은 비율로 시작하고, 읽은 표본과 오류 수가 ${name} 화면의 값과 맞는지 비교한다`,
    })
  }
  return findings
}

/** 지금 설정으로 자동 진행을 돌릴 때의 KVS API 예상 요금 */
export function costFinding(config: Ctx['config']): Finding {
  const c = estimateCost(config)
  const usd = (n: number): string => (n === 0 ? '0달러' : `약 ${n < 10 ? n.toFixed(2) : Math.round(n)}달러`)
  const base = `예상 KVS API 요금(모듈의 스케줄러나 watch로 자동 진행을 1분마다 돌릴 때. kkanari tick을 cron으로 매번 새로 실행하면 카나리가 나가는 하루에 약 2.9달러다): 카나리가 없는 달 ${usd(c.idleMonthUsd)}, 카나리가 나가는 하루 ${usd(c.canaryDayUsd)}, ui는 ${c.viaEdge ? '열어 둬도 거의 0' : '보는 동안 분마다 2번'}. 단가는 1,000번에 1달러(${KVS_PRICE_CHECKED} 확인)이고 리전과 요금제에 따라 다를 수 있다`
  if (c.viaEdge) return { id: 'cost', level: 'info', message: base }
  return { id: 'cost', level: 'warn', message: `${base}. ${c.why}`, fix: '설정의 provider.siteUrl에 사이트 주소를 넣고 Terraform 모듈의 public_status를 켠다. 카나리가 없는 달이 0달러가 된다' }
}

const MARK: Record<Finding['level'], string> = { ok: '✓', info: '·', warn: '!', fail: '✗', unknown: '?' }

export function formatFindings(findings: Finding[]): string {
  const lines = findings.map((f) => `${MARK[f.level]} ${f.message}${f.fix ? `\n    → ${f.fix}` : ''}`)
  const count = (level: Finding['level']) => findings.filter((f) => f.level === level).length
  const fail = count('fail')
  const unknown = count('unknown')
  // KVS나 버킷을 읽지 못했으면 실패가 없어도 점검이 끝난 것이 아니다
  const blind = findings.some((f) => MUST_READ.has(f.id) && f.level === 'unknown')
  const head = fail ? '고칠 것이 있다' : blind ? 'KVS나 버킷을 읽지 못해 점검이 끝나지 않았다 (종료 코드 1)' : unknown ? '실패는 없지만 확인하지 못한 것이 있다' : '문제없다'
  lines.push('', `${head}: 실패 ${fail} · 경고 ${count('warn')} · 확인 못 함 ${unknown} · 정상 ${count('ok')}`)
  return lines.join('\n')
}
