import { createMetrics } from '../aws/context.js'
import type { ReleaseStats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'
import { GetBucketPolicyCommand, S3Client } from '@aws-sdk/client-s3'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { GetCachePolicyCommand, GetDistributionConfigCommand } from '@aws-sdk/client-cloudfront'
import { FUNCTION_SIZE_LIMIT, STABLE_MIRROR, defaultEdgeOptions, extractOptions, type EdgeOptions } from '@kkanari/edge'
import {
  VIEWER_EVENTS,
  createCloudFront,
  functionNameFromArn,
  readFunction,
  type BehaviorLike,
  type CachePolicyLike,
  type CfSend,
  type DistributionConfigLike,
  type ViewerEvent,
} from '../aws/cloudfront.js'
import { toEdgeOptions, type ResolvedConfig } from '../core/config.js'
import { reconcile } from '../core/state.js'
import { ConfigLoadError } from '../load-config.js'
import type { Ctx } from './context.js'
import type { CliEnv, ExtraCommand } from './extra.js'
import { flagString, loadConfigAllowingMissingKvs } from './shared.js'
import { defaultOrigin } from './link.js'

export interface Finding {
  id: string
  level: 'ok' | 'warn' | 'fail'
  message: string
  fix?: string
}

const ADOPTION = 'docs/adoption.md'

// ───────────────────────── a. 설정과 상태 ─────────────────────────

/** KVS·릴리스·미러·진행 상태가 서로 맞는지 본다. fix면 미러와 진행 상태를 KVS에 맞춘다 */
export async function checkState(
  ctx: Pick<Ctx, 'store' | 'storage' | 'clock'>,
  opts: { fix: boolean; dryRun?: boolean } = { fix: false },
): Promise<Finding[]> {
  const findings: Finding[] = []
  const fix = opts.fix && !opts.dryRun
  let channel
  let corrupt = false
  try {
    const read = await ctx.store.read()
    channel = read.state
    corrupt = read.corrupt === true
  } catch (e) {
    return [{ id: 'state.kvs', level: 'fail', message: `KVS를 읽지 못했다: ${(e as Error).message}`, fix: 'provider.kvsArn과 AWS 권한을 확인한다' }]
  }
  if (!channel) {
    const lost = await ctx.storage.getMirror().catch(() => null)
    if (corrupt || lost) {
      return [{
        id: 'state.kvs',
        level: 'fail',
        message: `${corrupt ? 'KVS 값을 읽을 수 없다(손상됐거나 이 버전보다 새 형식)' : 'KVS에 상태가 없는데 stable 미러가 있다(상태가 지워졌다)'}. 방문자는 stable 미러(${lost ?? '없음'})를 받고, 카나리·고정·미리 보기는 동작하지 않는다`,
        fix: lost ? `\`kkanari promote ${lost}\`로 상태를 다시 만든다` : '`kkanari promote <릴리스>`로 상태를 다시 만든다',
      }]
    }
    return [{ id: 'state.kvs', level: 'warn', message: 'KVS에 상태가 없다 (첫 배포 전)', fix: '`kkanari deploy`로 첫 릴리스를 올리고 `kkanari promote`한다' }]
  }
  findings.push({
    id: 'state.kvs',
    level: 'ok',
    message: `KVS: stable=${channel.stable} canary=${channel.canary ?? '없음'} weight=${channel.weight}%`,
  })

  const roles: [string, string, Finding['level']][] = [[channel.stable, 'stable', 'fail']]
  if (channel.canary) roles.push([channel.canary, 'canary', 'fail'])
  for (const id of channel.previews) roles.push([id, '미리 보기', 'warn'])
  let stableComplete = true
  for (const [id, role, level] of roles) {
    if (await ctx.storage.getMeta(id)) {
      findings.push({ id: `state.release.${id}`, level: 'ok', message: `${role} 릴리스 ${id}가 버킷에 완성돼 있다` })
    } else {
      if (role === 'stable') stableComplete = false
      findings.push({
        id: `state.release.${id}`,
        level,
        message: `${role} 릴리스 ${id}가 버킷에 없거나 업로드가 끝나지 않았다. 이 릴리스로 가는 방문자는 404를 받는다`,
        fix: role === 'stable' ? '같은 ID로 다시 올리거나(`kkanari deploy --release <id>`) `kkanari revert`로 직전 stable로 돌아간다' : role === 'canary' ? '`kkanari rollback`으로 canary를 내린다' : `\`kkanari preview rm ${id}\``,
      })
    }
  }

  const mirror = await ctx.storage.getMirror()
  if (mirror === channel.stable) {
    findings.push({ id: 'state.mirror', level: 'ok', message: `stable 미러가 stable(${channel.stable})과 같다` })
  } else if (fix && stableComplete) {
    await ctx.storage.mirrorStable(channel.stable)
    findings.push({ id: 'state.mirror', level: 'ok', message: `stable 미러(${mirror ?? '없음'})를 stable(${channel.stable})에 맞췄다 (고침)` })
  } else {
    findings.push({
      id: 'state.mirror',
      level: 'fail',
      message: `stable 미러(${mirror ?? '없음'})가 stable(${channel.stable})과 다르다. KVS를 읽지 못하는 순간 옛 버전이 나간다`,
      fix: stableComplete ? '`kkanari doctor --fix`' : 'stable 릴리스를 먼저 복구한 뒤 `kkanari doctor --fix`',
    })
  }

  const stored = await ctx.storage.readRollout()
  const { rollout, drift } = reconcile(channel, stored.rollout, ctx.clock.now())
  if (!drift) {
    findings.push({ id: 'state.drift', level: 'ok', message: '진행 상태가 KVS와 맞는다' })
  } else if (fix) {
    await ctx.storage.writeRollout(rollout, stored.version)
    findings.push({ id: 'state.drift', level: 'ok', message: `진행 상태를 KVS에 맞췄다 (고침): ${drift}` })
  } else {
    findings.push({ id: 'state.drift', level: 'warn', message: `진행 상태가 KVS와 어긋나 있다: ${drift}`, fix: '`kkanari doctor --fix` (다음 명령이 실행될 때도 저절로 맞춰진다)' })
  }
  return findings
}

// ───────────────────────── b. 배포 (순수) ─────────────────────────

export interface FunctionInfo {
  arn: string
  code: string
  stage: string
}

export interface InspectInput {
  distributionConfig: DistributionConfigLike
  /** GetCachePolicy의 CachePolicy.CachePolicyConfig. 기본 동작이 캐시 정책을 쓸 때만 */
  cachePolicy?: CachePolicyLike | undefined
  /** 기본 동작의 viewer-request에 붙은 함수 */
  requestFunction?: FunctionInfo | undefined
  responseFunction?: FunctionInfo | undefined
  /** 설정 파일에서 만든 옵션. secret은 비교하지 않는다 */
  expected: EdgeOptions
  /** attach가 만든 함수의 ARN. IaC가 만든 함수는 코드에 옵션이 박혀 있는지로 알아본다 */
  ours: { requestArn?: string | undefined; responseArn?: string | undefined }
  preflight: boolean
  /** 설정의 provider.bucket. 주면 기본 동작의 오리진 버킷과 비교한다 */
  bucket?: string | undefined
}

/** CloudFront 경로 패턴(*는 0자 이상, ?는 한 글자)이 경로에 맞는지. 대소문자를 구분한다 */
const ASSET_EXTENSIONS = [
  'js', 'mjs', 'css', 'map', 'json', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'ico',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp4', 'webm', 'mp3', 'wasm', 'txt', 'xml', 'webmanifest', 'pdf',
]
const ROOT_FILE_SAMPLES = ['/favicon.ico', '/favicon.svg', '/logo.png', '/manifest.json', '/site.webmanifest', '/apple-touch-icon.png', '/og-image.jpg', '/fonts/main.woff2']

/** 다른 동작이 가로채는지 볼 릴리스 자산 주소들 */
export function releaseAssetSamples(prefix: string): string[] {
  const base = `/${prefix}/a1b2c3d`
  return [`${base}/index.html`, ...ASSET_EXTENSIONS.flatMap((ext) => [`${base}/assets/x.${ext}`, `${base}/x.${ext}`, `${base}/static/media/x.${ext}`])]
}

export function matchPathPattern(pattern: string, path: string): boolean {
  const body = (pattern.startsWith('/') ? pattern : `/${pattern}`)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${body}$`).test(path)
}

/** 함수 코드가 한도까지 이만큼도 안 남으면 경고한다 */
const SIZE_WARN_MARGIN = 200

const OPTION_FIELDS = [
  'key',
  'prefix',
  'routing',
  'trailingSlash',
  'pagePatterns',
  'alwaysStable',
  'cookie',
  'maxAgeDays',
  'stableUserAgents',
  'segments',
] as const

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

/** 쿠키 전달 설정이 방문자 쿠키를 캐시 키에 넣는지 */
function cookieInKey(behavior: string | undefined, names: string[], cookie: string): boolean {
  const ours = (n: string) => n === cookie || n === `${cookie}_pin` || n === '*'
  if (!behavior || behavior === 'none') return false
  if (behavior === 'whitelist') return names.some(ours)
  if (behavior === 'allExcept') return !names.includes(cookie)
  return true // all
}

/** 배포 설정과 배포된 함수 코드를 보고 연결 상태와 걸림돌을 찾는다. I/O 없음 */
export function inspectDistribution(input: InspectInput): Finding[] {
  const { distributionConfig: dc, expected, preflight } = input
  const findings: Finding[] = []
  const behavior: BehaviorLike = dc.DefaultCacheBehavior ?? {}
  const lambdas = behavior.LambdaFunctionAssociations?.Items ?? []
  const prefix = expected.prefix

  // 연결
  const deployed: Record<ViewerEvent, FunctionInfo | undefined> = {
    'viewer-request': input.requestFunction,
    'viewer-response': input.responseFunction,
  }
  const oursArn: Record<ViewerEvent, string | undefined> = {
    'viewer-request': input.ours.requestArn,
    'viewer-response': input.ours.responseArn,
  }
  const verified: { event: ViewerEvent; fn: FunctionInfo; options: EdgeOptions }[] = []
  for (const event of VIEWER_EVENTS) {
    const id = `dist.${event}`
    const lambda = lambdas.find((l) => l.EventType === event)
    if (lambda) {
      findings.push({
        id,
        level: 'fail',
        message: `기본 동작의 ${event}에 Lambda@Edge가 있다 (${lambda.LambdaFunctionARN}). 같은 동작의 viewer 이벤트에는 CloudFront Functions와 함께 쓸 수 없다`,
        fix: `Lambda@Edge가 하던 일을 CloudFront Function으로 옮겨 합치거나 origin 이벤트로 옮긴다 (${ADOPTION})`,
      })
      continue
    }
    const attached = behavior.FunctionAssociations?.Items?.find((a) => a.EventType === event)
    if (!attached?.FunctionARN) {
      findings.push(
        preflight
          ? { id, level: 'ok', message: `기본 동작의 ${event}가 비어 있다 (아직 연결 전)` }
          : {
              id,
              level: 'fail',
              message: `기본 동작의 ${event}에 엣지 함수가 연결돼 있지 않다`,
              fix: 'IaC 모듈을 apply하거나, IaC가 없으면 `kkanari attach`',
            },
      )
      continue
    }
    const fn = deployed[event]?.arn === attached.FunctionARN ? deployed[event] : undefined
    const options = fn ? extractOptions(fn.code) : null
    if (attached.FunctionARN === oursArn[event] || options) {
      findings.push({ id, level: 'ok', message: `기본 동작의 ${event}에 kkanari 함수가 연결돼 있다 (${attached.FunctionARN})` })
      if (fn && options) verified.push({ event, fn, options })
    } else {
      findings.push({
        id,
        level: 'fail',
        message: `기본 동작의 ${event}에 다른 함수가 있다 (${attached.FunctionARN}). 이벤트 하나에는 함수 하나만 붙는다`,
        fix: `기존 함수의 코드를 kkanari 함수와 합친다 (${ADOPTION}의 "이미 엣지 함수가 있을 때")`,
      })
    }
  }
  const originRequest = lambdas.find((l) => l.EventType === 'origin-request')
  if (originRequest) {
    findings.push({
      id: 'dist.origin-request',
      level: 'warn',
      message: `기본 동작의 origin-request에 Lambda@Edge가 있다 (${originRequest.LambdaFunctionARN}). 엣지 함수가 바꾼 주소(/${prefix}/<릴리스>/...)를 다시 바꾸면 안 된다`,
      fix: '이 Lambda가 URI를 고쳐 쓰는지(index.html 붙이기 등) 확인하고, 그렇다면 그 부분을 뺀다',
    })
  }

  // 배포된 함수 코드
  for (const { event, fn, options } of verified) {
    const id = `function.${event}`
    if (options.proto !== expected.proto) {
      findings.push({
        id: `${id}.proto`,
        level: 'fail',
        message: `${event} 함수의 프로토콜 버전(${options.proto})이 CLI(${expected.proto})와 다르다`,
        fix: options.proto < expected.proto ? 'IaC 모듈을 올리거나 `kkanari attach --prepare`로 함수를 다시 게시한다' : 'CLI(@kkanari/cli)를 올린다',
      })
    }
    const differing = OPTION_FIELDS.filter((f) => canonical(options[f]) !== canonical(expected[f]))
    if (differing.length) {
      findings.push({
        id: `${id}.options`,
        level: 'fail',
        message: `${event} 함수에 박힌 옵션이 설정 파일과 다르다: ${differing
          .map((f) => `${f} (함수 ${JSON.stringify(options[f])} / 설정 ${JSON.stringify(expected[f])})`)
          .join(', ')}`,
        fix: 'IaC 모듈 변수와 kkanari.config.ts를 맞춘다 (attach로 만든 함수면 `kkanari attach --prepare`)',
      })
    } else if (options.proto === expected.proto) {
      findings.push({ id: `${id}.options`, level: 'ok', message: `${event} 함수의 옵션이 설정 파일과 같다` })
    }
    const size = Buffer.byteLength(fn.code)
    // 기본 설정만으로 9.5KB 안팎이라 비율이 아니라 남은 바이트로 본다
    if (FUNCTION_SIZE_LIMIT - size < SIZE_WARN_MARGIN) {
      findings.push({
        id: `${id}.size`,
        level: 'warn',
        message: `${event} 함수가 ${size}B로 한도 ${FUNCTION_SIZE_LIMIT}B까지 ${FUNCTION_SIZE_LIMIT - size}B 남았다`,
        fix: 'segments·pagePatterns·alwaysStable·stableUserAgents를 줄인다',
      })
    }
  }

  // 오류 응답
  const errorPages = (dc.CustomErrorResponses?.Items ?? []).filter((r) => r.ErrorCode === 403 || r.ErrorCode === 404)
  const rootFallback = errorPages.filter((r) => r.ResponsePagePath?.endsWith('/index.html') && !r.ResponsePagePath.startsWith(`/${prefix}/`))
  if (rootFallback.length) {
    findings.push({
      id: 'dist.error-pages',
      level: 'warn',
      message: `오류 응답이 ${rootFallback.map((r) => `${r.ErrorCode} → ${r.ResponsePagePath}`).join(', ')}로 돼 있다. SPA 폴백은 이제 엣지 함수가 한다. 버킷 루트의 index.html은 옛 버전이라, 없는 자산을 요청하면 옛 화면이 나온다`,
      fix: '전환이 끝나면 이 오류 응답을 지운다',
    })
  }
  if (expected.routing === 'static') {
    const want = `/${prefix}/${STABLE_MIRROR}/404.html`
    const has = errorPages.some((r) => r.ResponsePagePath === want)
    findings.push({
      id: 'dist.error-pages.static',
      level: 'ok',
      message: has ? `403/404 오류 응답이 ${want}를 가리킨다` : `참고: static 모드에서는 403/404 오류 응답을 ${want}로 두면 없는 페이지에 404 화면이 나온다`,
    })
  }

  // 오리진
  const origins = dc.Origins?.Items ?? []
  const origin = origins.find((o) => o.Id === behavior.TargetOriginId) ?? origins[0]
  if (origin?.OriginPath) {
    findings.push({
      id: 'dist.origin-path',
      level: 'warn',
      message: `기본 동작의 오리진에 OriginPath(${origin.OriginPath})가 있다. 엣지는 /${prefix}/<릴리스>/...로 바꾸지만 S3에서는 ${origin.OriginPath}/${prefix}/<릴리스>/...를 찾는다`,
      fix: 'OriginPath를 비운다. CLI는 버킷의 <prefix>/에 올리고 엣지는 같은 prefix로 주소를 바꾸므로, OriginPath가 있으면 둘이 어긋난다 (지원하지 않는 구성)',
    })
  }

  // 캐시 키
  const cookie = expected.cookie
  const SPLIT = `방문자 쿠키 ${cookie}가 캐시 키에 들어가 방문자마다 캐시가 따로 생긴다(적중률이 0에 가까워진다)`
  if (behavior.CachePolicyId) {
    const params = input.cachePolicy?.ParametersInCacheKeyAndForwardedToOrigin
    if (!input.cachePolicy) {
      findings.push({ id: 'dist.cache-key', level: 'ok', message: `참고: 캐시 정책 ${behavior.CachePolicyId}를 읽지 않아 캐시 키는 확인하지 못했다` })
    } else if (cookieInKey(params?.CookiesConfig?.CookieBehavior, params?.CookiesConfig?.Cookies?.Items ?? [], cookie)) {
      findings.push({
        id: 'dist.cache-key',
        level: 'warn',
        message: `캐시 정책 ${input.cachePolicy.Name ?? behavior.CachePolicyId}의 쿠키 설정이 ${params?.CookiesConfig?.CookieBehavior}다. ${SPLIT}`,
        fix: '기본 동작의 캐시 정책에서 쿠키를 none으로 둔다 (관리형 CachingOptimized가 그렇다). 엣지 함수는 캐시 조회 전에 주소를 바꾸므로 쿠키가 캐시 키에 있을 필요가 없다',
      })
    } else {
      findings.push({ id: 'dist.cache-key', level: 'ok', message: '캐시 키에 방문자 쿠키가 들어가지 않는다' })
    }
    if (params?.QueryStringsConfig?.QueryStringBehavior === 'all') {
      findings.push({ id: 'dist.cache-key.query', level: 'ok', message: '참고: 쿼리 문자열 전체가 캐시 키에 들어간다. 동작에는 문제없지만 ?utm_ 같은 쿼리마다 캐시가 따로 생긴다' })
    }
  } else if (behavior.ForwardedValues) {
    const cookies = behavior.ForwardedValues.Cookies
    if (cookieInKey(cookies?.Forward, cookies?.WhitelistedNames?.Items ?? [], cookie)) {
      findings.push({
        id: 'dist.cache-key',
        level: 'warn',
        message: `기본 동작이 옛 방식(ForwardedValues)으로 쿠키를 전달한다(${cookies?.Forward}). ${SPLIT}`,
        fix: '캐시 정책(CachingOptimized)으로 바꾸거나 쿠키 전달을 none으로 둔다',
      })
    } else {
      findings.push({ id: 'dist.cache-key', level: 'ok', message: '캐시 키에 방문자 쿠키가 들어가지 않는다 (ForwardedValues)' })
    }
  }

  // 오리진 버킷: 연결하면 모든 요청이 /<prefix>/<릴리스>/로 바뀐다. 릴리스가 있는 버킷이어야 한다
  if (input.bucket) {
    const origin = defaultOrigin(dc)
    if (origin.kind === 'missing') {
      findings.push({ id: 'dist.origin-bucket', level: 'fail', message: `기본 동작의 오리진(${origin.target ?? '지정 없음'})을 오리진 목록에서 찾지 못했다` })
    } else if (origin.kind === 'custom') {
      findings.push({
        id: 'dist.origin-bucket',
        level: 'warn',
        message: `기본 동작의 오리진(${origin.domain})이 S3 버킷 주소가 아니다. 버킷 ${input.bucket}의 /${prefix}/를 그대로 내보내는지 확인하지 못했다`,
      })
    } else if (origin.bucket !== input.bucket) {
      findings.push({
        id: 'dist.origin-bucket',
        level: 'fail',
        message: `기본 동작은 버킷 ${origin.bucket}을 보는데, 설정의 provider.bucket은 ${input.bucket}이다. 이대로 연결하면 사이트 전체가 403/404가 된다`,
        fix: '설정의 provider.bucket 또는 provider.distributionId를 바로잡는다 (kkanari link --distribution)',
      })
    } else {
      findings.push({ id: 'dist.origin-bucket', level: 'ok', message: `기본 동작의 오리진이 설정한 버킷(${input.bucket})이다` })
    }
  }

  // 다른 동작
  const others = dc.CacheBehaviors?.Items ?? []
  if (others.length) {
    findings.push({
      id: 'dist.behaviors',
      level: 'ok',
      message: `참고: 다른 동작 ${others.length}개(${others.map((b) => b.PathPattern).join(', ')})는 건드리지 않는다. 그 경로는 카나리 대상이 아니다`,
    })
    // 릴리스 자산 경로를 다른 오리진으로 가져가면 그 자산이 깨진다. 흔한 확장자를 모두 본다 (*.png, *.woff2 같은 동작이 흔하다)
    const stealing = others.filter(
      (b) =>
        b.PathPattern &&
        b.TargetOriginId !== behavior.TargetOriginId &&
        releaseAssetSamples(prefix).some((s) => matchPathPattern(b.PathPattern as string, s)),
    )
    if (stealing.length) {
      findings.push({
        id: 'dist.behaviors.prefix',
        level: 'warn',
        message: `동작 ${stealing.map((b) => b.PathPattern).join(', ')}가 /${prefix}/* 경로의 자산을 다른 오리진으로 보낸다. 전환하면 그 자산이 깨진다`,
        fix: `그 패턴을 좁히거나, /${prefix}/* 동작을 더 앞 순서로 두어 S3 오리진으로 보낸다`,
      })
    }
    // 루트 파일(/favicon.ico 등)을 다른 동작이 받으면 엣지 함수를 거치지 않아 버킷 루트의 옛 파일이 나간다
    const bypassing = others.filter((b) => b.PathPattern && ROOT_FILE_SAMPLES.some((s) => matchPathPattern(b.PathPattern as string, s)))
    if (bypassing.length) {
      const hit = ROOT_FILE_SAMPLES.filter((s) => bypassing.some((b) => matchPathPattern(b.PathPattern as string, s)))
      findings.push({
        id: 'dist.behaviors.root',
        level: 'warn',
        message: `동작 ${bypassing.map((b) => b.PathPattern).join(', ')}가 ${hit.slice(0, 4).join(', ')} 같은 루트 파일을 받는다. 이 요청은 엣지 함수를 거치지 않아 릴리스 폴더가 아니라 다른 곳에서 나간다`,
        fix: '그 동작에도 kkanari 함수를 연결하거나, 패턴을 그 파일들이 걸리지 않게 좁힌다',
      })
    }
  }

  if (dc.DefaultRootObject) {
    findings.push({
      id: 'dist.root-object',
      level: 'ok',
      message: `참고: 기본 루트 객체(${dc.DefaultRootObject})가 설정돼 있다. 엣지 함수가 먼저 주소를 바꾸므로 쓰이지 않는다. 그대로 둬도 된다`,
    })
  }
  return findings
}

/** 배포 설정, 캐시 정책, 붙어 있는 함수 코드를 읽어 inspectDistribution에 넘긴다 */
export async function checkDistribution(
  cf: CfSend,
  input: { distributionId: string; expected: EdgeOptions; preflight: boolean; bucket?: string | undefined },
): Promise<Finding[]> {
  let dc: DistributionConfigLike
  try {
    dc = ((await cf.send(new GetDistributionConfigCommand({ Id: input.distributionId }))).DistributionConfig ?? {}) as DistributionConfigLike
  } catch (e) {
    return [{ id: 'dist.read', level: 'fail', message: `배포 ${input.distributionId}의 설정을 읽지 못했다: ${(e as Error).message}`, fix: '배포 ID와 cloudfront:GetDistributionConfig 권한을 확인한다' }]
  }
  const behavior = dc.DefaultCacheBehavior ?? {}
  const notes: Finding[] = []

  let cachePolicy: CachePolicyLike | undefined
  if (behavior.CachePolicyId) {
    try {
      cachePolicy = (await cf.send(new GetCachePolicyCommand({ Id: behavior.CachePolicyId }))).CachePolicy?.CachePolicyConfig
    } catch {
      // 권한이 없으면 inspectDistribution이 "확인하지 못했다"고 알린다
    }
  }
  const load = async (event: ViewerEvent): Promise<FunctionInfo | undefined> => {
    const arn = behavior.FunctionAssociations?.Items?.find((a) => a.EventType === event)?.FunctionARN
    const name = arn ? functionNameFromArn(arn) : null
    if (!arn || !name) return undefined
    try {
      const fn = await readFunction(cf, name, 'LIVE')
      return fn ? { arn, code: fn.code, stage: fn.stage } : undefined
    } catch (e) {
      notes.push({ id: `function.${event}.read`, level: 'warn', message: `${event} 함수 ${name}의 코드를 읽지 못해 옵션을 비교하지 못했다: ${(e as Error).message}` })
      return undefined
    }
  }
  const [requestFunction, responseFunction] = await Promise.all([load('viewer-request'), load('viewer-response')])
  return [
    { id: 'dist.read', level: 'ok', message: `배포 ${input.distributionId}의 설정을 읽었다` },
    ...inspectDistribution({
      distributionConfig: dc,
      cachePolicy,
      requestFunction,
      responseFunction,
      expected: input.expected,
      ours: {},
      preflight: input.preflight,
      bucket: input.bucket,
    }),
    ...notes,
  ]
}

// ───────────────────────── c. 저장소 ─────────────────────────

export interface RepoFile {
  /** cwd 기준, 슬래시 구분 */
  path: string
  content: string
}

const CI_FILE_RE = /^(\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|bitbucket-pipelines\.yml|Jenkinsfile|buildspec\.ya?ml)$|(^|\/)package\.json$/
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

/** CI 설정과 소스에서 카나리 배포를 깨뜨릴 것을 찾는다. I/O 없음 */
/**
 * notify를 설정했는데 kkanari를 실행하는 GitHub Actions 워크플로가 그 환경변수를 넘기지 않으면
 * CI에서 알림이 조용히 빠진다 (외부 검토 7번)
 */
export function checkWorkflowNotifyEnv(files: RepoFile[], envNames: string[]): Finding[] {
  if (!envNames.length) return []
  const workflows = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f.path) && /\bkkanari\s+(deploy|tick|watch|set|approve|promote|rollback|revert|pause|resume)\b/.test(f.content))
  const out: Finding[] = []
  for (const wf of workflows) {
    const missing = envNames.filter((name) => !new RegExp(`^\\s*${name}\\s*:`, 'm').test(wf.content))
    if (missing.length) {
      out.push({
        id: 'repo.notify-env',
        level: 'warn',
        message: `${wf.path}이 kkanari를 실행하지만 알림 환경변수 ${missing.join(', ')}를 넘기지 않는다. CI에서는 알림이 오지 않는다`,
        fix: `kkanari 실행 단계의 env에 ${missing.map((m) => `${m}: \${{ secrets.${m} }}`).join(', ')}를 넣는다. 확인: kkanari notify --test`,
      })
    }
  }
  return out
}

export function scanRepository(files: RepoFile[], opts: { prefix: string; notifyEnvs?: string[] }): Finding[] {
  const findings: Finding[] = [...checkWorkflowNotifyEnv(files, opts.notifyEnvs ?? [])]
  const { prefix } = opts
  const sample = `${prefix}/a1b2c3d/index.html`
  const swFiles = new Set<string>()

  for (const file of files) {
    const isPackageJson = /(^|\/)package\.json$/.test(file.path)
    if (CI_FILE_RE.test(file.path)) {
      for (const { line, text } of logicalLines(file.content)) {
        if (/\bs3\s+sync\b/.test(text) && /--delete\b/.test(text)) {
          const excludes = [...text.matchAll(/--exclude[=\s]+(?:\\?["'])?([^"'\s\\]+)/g)].map((m) => m[1] as string)
          if (!excludes.some((glob) => globMatches(glob, sample))) {
            findings.push({
              id: `repo.sync-delete:${file.path}:${line}`,
              level: 'fail',
              message: `${file.path}:${line}의 \`s3 sync --delete\`가 버킷의 ${prefix}/를 통째로 지운다. 서비스 중인 릴리스와 stable 미러, 진행 상태가 사라진다`,
              fix: `이 단계를 \`kkanari deploy\`로 바꾼다. 전환 중에 함께 돌려야 하면 --exclude "${prefix}/*"를 붙인다`,
            })
          }
        }
        if (/\bcreate-invalidation\b/.test(text)) {
          findings.push({
            id: `repo.invalidation:${file.path}:${line}`,
            level: 'ok',
            message: `참고: ${file.path}:${line}의 CloudFront 무효화는 더 이상 필요 없다. 릴리스마다 경로가 달라 캐시를 지울 일이 없다`,
          })
        }
      }
    }
    if (isPackageJson && /"(vite-plugin-pwa|next-pwa|@ducanh2912\/next-pwa|workbox-[a-z-]+)"\s*:/.test(file.content)) swFiles.add(file.path)
    if (SOURCE_RE.test(file.path) && /serviceWorker\s*\.\s*register\s*\(|\bworkbox\b/.test(file.content)) swFiles.add(file.path)
  }

  if (swFiles.size) {
    findings.push({
      id: 'repo.service-worker',
      level: 'warn',
      message: `서비스 워커를 쓰는 흔적이 있다 (${[...swFiles].slice(0, 5).join(', ')}${swFiles.size > 5 ? ' 외' : ''}). 서비스 워커가 HTML을 캐시하면 엣지의 버전 선택을 거치지 않아 비율과 롤백이 듣지 않는다. 지원하지 않는 구성이다`,
      fix: '서비스 워커가 HTML(내비게이션 요청)을 캐시하지 않게 하거나 서비스 워커를 뺀다',
    })
  }
  if (!findings.some((f) => f.level !== 'ok')) {
    findings.unshift({ id: 'repo', level: 'ok', message: `저장소의 CI 설정과 소스 ${files.length}개 파일에서 걸리는 것을 찾지 못했다` })
  }
  return findings
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo', '.cache', 'coverage', '.kkanari', '.terraform'])
const MAX_FILES = 2000
const MAX_BYTES = 512 * 1024

/** scanRepository가 볼 파일만 모은다. 파일 2000개까지만 훑는다 */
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

// ───────────────────────── d. 실측 ─────────────────────────

export interface LiveResponse {
  status: number
  headers: { get(name: string): string | null; forEach(cb: (value: string, key: string) => void): void }
}
export type FetchLike = (url: string, init: { headers: Record<string, string>; redirect: 'manual' }) => Promise<LiveResponse>

export interface LiveTally {
  /** 보낸 요청 수 */
  total: number
  /** 응답을 받지 못한 요청 수 */
  errors: number
  /** 400 이상 응답 수 */
  errorStatus: number
  /** x-canary-proto가 있는 응답 수 */
  proto: number
  /** x-canary-channel 값별 응답 수 */
  channels: Record<string, number>
  html: number
  /** cache-control이 no-cache가 아닌 HTML 응답 수 */
  htmlCacheable: number
  /** CloudFront가 아닌 CDN의 흔적 */
  foreignCdn: string[]
  /** 같은 쿠키로 다시 요청했을 때의 x-cache. 요청하지 못했으면 null */
  secondXCache: string | null
  /** 대상 지정으로 정해진 응답 수 (대상 이름별). 비율 계산에서 뺀다 */
  segmented?: Record<string, number>
}

function foreignCdnOf(res: LiveResponse): string[] {
  const found: string[] = []
  const server = res.headers.get('server') ?? ''
  const brand = /cloudflare|akamai|fastly|varnish|netlify|vercel/i.exec(server)
  if (brand) found.push(`server: ${server}`)
  if (res.headers.get('cf-ray')) found.push('cf-ray (Cloudflare)')
  if (res.headers.get('x-served-by')) found.push(`x-served-by: ${res.headers.get('x-served-by')} (Fastly)`)
  res.headers.forEach((_value, key) => {
    if (key.toLowerCase().startsWith('x-akamai-')) found.push(`${key.toLowerCase()} (Akamai)`)
  })
  for (const hop of (res.headers.get('via') ?? '').split(',').map((v) => v.trim())) {
    if (hop && !/cloudfront/i.test(hop)) found.push(`via: ${hop}`)
  }
  return found
}

/** 방문자 쿠키를 매번 바꿔 가며 요청해 채널 헤더를 센다 */
export async function sampleLive(input: {
  url: string
  samples: number
  cookieName: string
  fetchImpl: FetchLike
  concurrency?: number
  randomId?: () => string
}): Promise<LiveTally> {
  const randomId = input.randomId ?? (() => randomBytes(8).toString('hex'))
  const tally: LiveTally = { total: input.samples, errors: 0, errorStatus: 0, proto: 0, channels: {}, html: 0, htmlCacheable: 0, foreignCdn: [], secondXCache: null }
  const foreign = new Set<string>()
  const request = (id: string) => input.fetchImpl(input.url, { headers: { cookie: `${input.cookieName}=${id}` }, redirect: 'manual' })
  let next = 0
  let firstOk: string | null = null
  const worker = async () => {
    while (next < input.samples) {
      next++
      const id = randomId()
      try {
        const res = await request(id)
        firstOk ??= id
        if (res.status >= 400) tally.errorStatus++
        if (res.headers.get('x-canary-proto') !== null) tally.proto++
        const channel = res.headers.get('x-canary-channel')
        // 대상 지정(IP 등)으로 정해진 응답은 비율과 상관없다. 재는 컴퓨터가 사내 대상에 들면 전부 canary로 나온다
        const segment = /canary-segment;desc="([^"]+)"/.exec(res.headers.get('server-timing') ?? '')?.[1]
        if (segment) (tally.segmented ??= {})[segment] = (tally.segmented[segment] ?? 0) + 1
        else if (channel) tally.channels[channel] = (tally.channels[channel] ?? 0) + 1
        if ((res.headers.get('content-type') ?? '').includes('text/html')) {
          tally.html++
          if (!/no-cache|no-store/i.test(res.headers.get('cache-control') ?? '')) tally.htmlCacheable++
        }
        for (const f of foreignCdnOf(res)) foreign.add(f)
      } catch {
        tally.errors++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(input.concurrency ?? 10, input.samples)) }, worker))
  tally.foreignCdn = [...foreign].sort()
  if (firstOk !== null) {
    try {
      tally.secondXCache = (await request(firstOk)).headers.get('x-cache') ?? ''
    } catch {
      tally.secondXCache = null
    }
  }
  return tally
}

/** 표본 비율이 기대 비율에서 벗어나도 되는 폭 (이항분포 99% 구간). n=200, 25%면 약 ±8%p */
export function ratioTolerance(weightPercent: number, n: number): number {
  const p = weightPercent / 100
  return n > 0 ? 2.576 * Math.sqrt((p * (1 - p)) / n) : 1
}

/** 실측 결과를 판정한다. weight는 KVS의 canary 비율(%), 모르면 null. I/O 없음 */
export function judgeLive(tally: LiveTally, expected: { weight: number | null }): Finding[] {
  const findings: Finding[] = []
  const answered = tally.total - tally.errors
  if (answered === 0) {
    return [{ id: 'live.reach', level: 'fail', message: `요청 ${tally.total}개가 모두 실패했다. 주소와 네트워크를 확인한다` }]
  }
  if (tally.errors) findings.push({ id: 'live.reach', level: 'warn', message: `요청 ${tally.total}개 중 ${tally.errors}개가 응답을 받지 못했다` })

  if (tally.proto === 0) {
    findings.push({
      id: 'live.proto',
      level: 'fail',
      message: `응답에 x-canary-proto가 없다. 응답 함수가 연결돼 있지 않다${tally.errorStatus ? ` (응답 ${tally.errorStatus}개가 400 이상이다. 오리진이 400 이상을 돌려주면 응답 함수는 실행되지 않는다)` : ''}`,
      fix: '`kkanari doctor`로 배포의 연결 상태를 보고, 이 주소가 그 배포를 가리키는지 확인한다',
    })
  } else {
    findings.push({ id: 'live.proto', level: 'ok', message: `응답 ${answered}개 중 ${tally.proto}개에 x-canary-proto가 있다. 응답 함수가 동작한다` })
    const stable = tally.channels.stable ?? 0
    const canary = tally.channels.canary ?? 0
    const fallback = tally.channels.fallback ?? 0
    const n = stable + canary
    const segmented = Object.entries(tally.segmented ?? {})
    const segmentedTotal = segmented.reduce((sum, [, c]) => sum + c, 0)
    if (segmentedTotal) {
      findings.push({
        id: 'live.segment',
        level: n === 0 ? 'warn' : 'ok',
        message:
          `응답 ${segmentedTotal}개는 대상 지정(${segmented.map(([name]) => name).join(', ')})으로 정해져 비율 계산에서 뺐다` +
          (n === 0 ? '. 이 컴퓨터가 대상에 들어 비율을 잴 수 없다. 대상 밖의 네트워크에서 다시 잰다' : ''),
      })
    }
    if (fallback) {
      findings.push({
        id: 'live.fallback',
        level: 'warn',
        message: `응답 ${fallback}개가 fallback 채널이다. 엣지가 KVS를 읽지 못해 stable 미러로 보냈다`,
        fix: '함수에 KVS가 묶여 있는지, 함수의 key 옵션이 설정과 같은지 `kkanari doctor`로 확인한다',
      })
    }
    if (segmentedTotal && n === 0 && !fallback) {
      // 위 live.segment가 이유를 알렸다
    } else if (Object.keys(tally.channels).length === 0) {
      findings.push({
        id: 'live.ratio',
        level: 'warn',
        message: '이 환경에서는 응답 함수가 채널 헤더를 볼 수 없어 비율을 실측할 수 없다 (x-canary-channel이 어느 응답에도 없다)',
        fix: '비율은 지표 공급자(Sentry의 release 태그)의 표본 수로 확인한다',
      })
    } else if (expected.weight === null) {
      findings.push({ id: 'live.ratio', level: 'ok', message: `참고: stable ${stable} / canary ${canary}. KVS의 비율을 몰라 비교하지 않았다` })
    } else if (n > 0) {
      const share = canary / n
      const tolerance = ratioTolerance(expected.weight, n)
      const pct = (x: number) => `${(x * 100).toFixed(1)}%`
      const within = Math.abs(share - expected.weight / 100) <= tolerance + 1e-9
      findings.push(
        within
          ? { id: 'live.ratio', level: 'ok', message: `canary 비율 ${pct(share)} (${canary}/${n}). 설정 ${expected.weight}%의 허용 범위 ±${pct(tolerance)}p 안이다` }
          : {
              id: 'live.ratio',
              level: 'fail',
              message: `canary 비율 ${pct(share)} (${canary}/${n})가 설정 ${expected.weight}%의 허용 범위 ±${pct(tolerance)}p를 벗어났다`,
              fix: '앞단의 다른 CDN·프록시가 HTML을 캐시하는지, 캐시 키에 쿠키가 들어가는지 확인한다. 실측 중에 비율을 바꿨다면 다시 잰다',
            },
      )
    }
  }

  if (tally.htmlCacheable) {
    findings.push({
      id: 'live.cache-control',
      level: 'warn',
      message: `HTML 응답 ${tally.html}개 중 ${tally.htmlCacheable}개의 cache-control이 no-cache가 아니다. 브라우저가 HTML을 붙잡고 있으면 비율 변경과 롤백이 늦게 듣는다`,
      fix: '응답 함수가 연결돼 있는지, 그 뒤에서 cache-control을 덮어쓰는 응답 헤더 정책이 없는지 확인한다',
    })
  } else if (tally.html) {
    findings.push({ id: 'live.cache-control', level: 'ok', message: 'HTML 응답의 cache-control이 no-cache다' })
  }

  if (tally.foreignCdn.length) {
    findings.push({
      id: 'live.outer-cdn',
      level: 'warn',
      message: `CloudFront가 아닌 CDN·프록시의 흔적이 있다 (${tally.foreignCdn.slice(0, 4).join('; ')}). 앞단이 HTML을 캐시하면 쿠키와 무관하게 같은 버전이 나가 비율이 깨진다`,
      fix: '앞단 CDN에서 HTML을 캐시하지 않게 한다',
    })
  }

  if (tally.secondXCache !== null) {
    const hit = /hit from cloudfront/i.test(tally.secondXCache)
    findings.push({
      id: 'live.cache-hit',
      level: 'ok',
      message: hit
        ? '같은 쿠키로 다시 요청하니 CloudFront 캐시에서 나왔다 (x-cache: Hit from cloudfront)'
        : `참고: 같은 쿠키로 다시 요청해도 캐시에서 나오지 않았다 (x-cache: ${tally.secondXCache || '없음'}). 캐시 정책의 TTL이 0이거나 쿠키가 캐시 키에 들어가 있을 수 있다`,
    })
  }
  return findings
}

const defaultFetch: FetchLike = async (url, init) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) })
  void res.body?.cancel().catch(() => undefined)
  return res
}

// ───────────────────────── 명령 ─────────────────────────

const MARK = { ok: '✓', warn: '!', fail: '✗' } as const

export function formatFindings(findings: Finding[]): string {
  return findings.map((f) => `${MARK[f.level]} ${f.message}${f.fix ? `\n    → ${f.fix}` : ''}`).join('\n')
}

export interface DoctorDeps {
  /** 지표 공급자. 없으면 설정 파일로 만든다 */
  metrics?: MetricProvider | null
  cf?: CfSend
  fetchImpl?: FetchLike
  s3?: { send(command: GetBucketPolicyCommand): Promise<{ Policy?: string | undefined }> }
}

/**
 * 버킷 정책이 CloudFront에 대해 진행 상태(_canary/)와 릴리스 메타데이터(_release.json)를 거부하는지.
 * 엣지 함수가 1차로 막지만, 함수 연결이 빠지거나 우회되면 이 거부가 남은 방어다 (인코딩 우회가 실측으로 S3까지 닿았다)
 */
const METRICS_LOOKBACK_MS = 24 * 3_600_000

/**
 * 지표 도구가 stable 릴리스의 표본을 실제로 돌려주는지. stable은 트래픽이 있으니 0이면 연결이 틀린 것이다.
 * 잘못 연결돼도 오류가 아니라 0이 오고, 그러면 canary가 망가져도 "표본 부족"으로만 보인다 (외부 검토 18번)
 */
export function judgeMetrics(stats: ReleaseStats | Error, o: { stable: string; provider: string }): Finding[] {
  if (stats instanceof Error) {
    return [{ id: 'metrics.read', level: 'warn', message: `지표(${o.provider})를 읽지 못했다: ${stats.message}`, fix: '토큰 환경변수와 권한, 지표 공급자 설정을 확인한다' }]
  }
  if (stats.samples === 0) {
    return [{
      id: 'metrics.read',
      level: 'warn',
      message: `지표(${o.provider})에서 stable ${o.stable}의 최근 24시간 표본이 0이다. 이대로면 canary가 망가져도 자동 롤백되지 않고 "표본 부족"에 머문다`,
      fix: '앱이 릴리스 ID(@kkanari/runtime의 release)를 지표 도구에 넘기는지, 검색어·속성 이름이 맞는지 확인한다 (docs/metrics.md)',
    }]
  }
  return [{ id: 'metrics.read', level: 'ok', message: `지표(${o.provider})가 stable ${o.stable}의 표본 ${stats.samples.toLocaleString()}개(오류 ${stats.errored})를 돌려준다` }]
}

async function checkMetrics(ctx: Ctx, config: ResolvedConfig, configPath: string, injected?: MetricProvider | null): Promise<Finding[]> {
  const provider = config.guard!.provider.type
  let metrics: MetricProvider | null
  try {
    metrics = injected !== undefined ? injected : await createMetrics(config, configPath)
  } catch (e) {
    return [{ id: 'metrics.read', level: 'warn', message: `지표 공급자(${provider})를 만들지 못했다: ${(e as Error).message}` }]
  }
  if (!metrics) return []
  const { state } = await ctx.store.read()
  if (!state) return []
  const now = ctx.clock.now()
  const stats = await metrics.getStats({ release: state.stable, since: new Date(now.getTime() - METRICS_LOOKBACK_MS), until: now }).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))))
  return judgeMetrics(stats, { stable: state.stable, provider })
}

export function inspectBucketPolicy(policy: string | null | Error, o: { bucket: string; prefix: string }): Finding[] {
  const fix = 'CloudFront에 대한 Deny를 추가한다. 예시: infra/terraform/README.md의 "버킷 정책", docs/security.md'
  if (policy instanceof Error) {
    return [{ id: 'bucket.policy', level: 'warn', message: `버킷 정책을 읽지 못해 확인하지 못했다: ${policy.message}`, fix: 's3:GetBucketPolicy 권한을 주거나 콘솔에서 직접 확인한다' }]
  }
  if (!policy) {
    return [{ id: 'bucket.policy', level: 'warn', message: '버킷 정책이 없다. 진행 상태와 배포 기록을 엣지 함수 하나만 막고 있다', fix }]
  }
  let statements: Record<string, unknown>[] = []
  try {
    const doc = JSON.parse(policy) as { Statement?: unknown }
    statements = (Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement]).filter(Boolean) as Record<string, unknown>[]
  } catch {
    return [{ id: 'bucket.policy', level: 'warn', message: '버킷 정책을 해석하지 못했다' }]
  }
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === undefined ? [] : [String(v)])
  const arnMatches = (pattern: string, arn: string) =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(arn)
  const covers = (arn: string) =>
    statements.some((st) => {
      if (st.Effect !== 'Deny') return false
      const actions = list(st.Action)
      if (!actions.some((a) => a === '*' || a === 's3:*' || a === 's3:GetObject' || a === 's3:Get*')) return false
      const principal = st.Principal as unknown
      const forCloudFront =
        principal === '*' ||
        (typeof principal === 'object' && principal !== null &&
          (list((principal as Record<string, unknown>).Service).includes('cloudfront.amazonaws.com') ||
            list((principal as Record<string, unknown>).AWS).includes('*')))
      return forCloudFront && list(st.Resource).some((r) => arnMatches(r, arn))
    })
  const base = `arn:aws:s3:::${o.bucket}/${o.prefix}`
  const missing = [
    covers(`${base}/_canary/state.json`) ? null : `/${o.prefix}/_canary/*`,
    covers(`${base}/a1b2c3d/_release.json`) ? null : `/${o.prefix}/*/_release.json`,
  ].filter((m): m is string => m !== null)
  if (missing.length) {
    return [{ id: 'bucket.policy', level: 'warn', message: `버킷 정책이 CloudFront에 대해 ${missing.join(', ')}를 거부하지 않는다. 엣지 함수 하나만 막고 있다`, fix }]
  }
  return [{ id: 'bucket.policy', level: 'ok', message: '버킷 정책이 진행 상태와 배포 기록을 CloudFront에 거부한다 (엣지 함수와 이중 차단)' }]
}

/**
 * 진단한다. --fix 없이는 아무것도 바꾸지 않는다.
 *
 *   kkanari doctor [--fix] [--distribution=<배포 ID>] [--live=<주소> [--samples=200]]
 *   kkanari doctor --preflight [--distribution=<배포 ID>]   도입 전 점검 (KVS·첫 릴리스 없이도 된다)
 */
export async function runDoctor(env: CliEnv, deps: DoctorDeps = {}): Promise<number> {
  const preflight = env.flags.preflight === true
  const distributionFlag = flagString(env, 'distribution')
  const liveUrl = flagString(env, 'live')
  const samplesFlag = flagString(env, 'samples')
  const samples = samplesFlag === undefined ? 200 : Number(samplesFlag)
  if (!Number.isInteger(samples) || samples < 1 || samples > 5000) throw new ConfigLoadError('--samples는 1 이상 5000 이하의 정수여야 한다')
  if (liveUrl && !/^https?:\/\//.test(liveUrl)) throw new ConfigLoadError('--live에는 https://로 시작하는 주소를 준다')

  const findings: Finding[] = []
  let config: ResolvedConfig | null = null
  let ctx: Ctx | null = null

  if (preflight) {
    // 도입 전에는 설정 파일이 없거나 kvsArn이 비어 있을 수 있다
    try {
      config = (await loadConfigAllowingMissingKvs(env)).config
    } catch (e) {
      if (!(e instanceof ConfigLoadError)) throw e
      findings.push({ id: 'config', level: 'warn', message: `설정 파일을 읽지 못해 기본값(prefix 'releases')으로 본다: ${e.message.split('\n')[0]}` })
    }
  } else {
    config = await env.loadConfig()
    findings.push({ id: 'config', level: 'ok', message: `설정 파일을 읽었다 (app=${config.app})` })
    try {
      ctx = await env.createCtx()
      findings.push(...(await checkState(ctx, { fix: env.flags.fix === true, dryRun: env.dryRun })))
      if (config.guard) findings.push(...(await checkMetrics(ctx, config, env.configPath(), deps.metrics)))
    } catch (e) {
      findings.push({ id: 'state.aws', level: 'fail', message: `AWS의 상태를 읽지 못했다: ${(e as Error).message}`, fix: 'AWS 자격증명(AWS_PROFILE)과 권한을 확인한다' })
    }
  }

  const expected = config ? toEdgeOptions(config, '') : defaultEdgeOptions('')
  const distributionId = distributionFlag ?? config?.provider.distributionId ?? null
  if (distributionId) {
    findings.push(...(await checkDistribution(deps.cf ?? createCloudFront(), { distributionId, expected, preflight, bucket: config?.provider.bucket })))
  } else if (preflight) {
    findings.push({ id: 'dist.read', level: 'fail', message: '어느 배포를 볼지 모른다', fix: '--distribution=<배포 ID>를 주거나 설정의 provider.distributionId를 채운다' })
  } else {
    findings.push({ id: 'dist.read', level: 'ok', message: '참고: provider.distributionId가 없어 배포의 연결 상태는 보지 않았다 (--distribution=<배포 ID>로 볼 수 있다)' })
  }

  if (config) {
    const s3 = deps.s3 ?? new S3Client({ region: config.provider.region })
    let policy: string | null | Error
    try {
      policy = (await s3.send(new GetBucketPolicyCommand({ Bucket: config.provider.bucket }))).Policy ?? null
    } catch (e) {
      const name = (e as { name?: string }).name
      policy = name === 'NoSuchBucketPolicy' ? null : (e as Error)
    }
    findings.push(...inspectBucketPolicy(policy, { bucket: config.provider.bucket, prefix: expected.prefix }))
  }

  const notifyEnvs = config ? [config.notify.slack?.webhookEnv, config.notify.webhook?.urlEnv].filter((v): v is string => !!v) : []
  findings.push(...scanRepository(collectRepoFiles(env.cwd), { prefix: expected.prefix, notifyEnvs }))

  if (liveUrl) {
    let weight: number | null = null
    if (ctx) {
      try {
        const { state } = await ctx.store.read()
        if (state) weight = state.canary ? state.weight : 0
      } catch {
        // 위 checkState가 이미 알렸다
      }
    }
    const tally = await sampleLive({ url: liveUrl, samples, cookieName: expected.cookie, fetchImpl: deps.fetchImpl ?? defaultFetch })
    findings.push(...judgeLive(tally, { weight }))
  }

  const ok = !findings.some((f) => f.level === 'fail')
  env.out(formatFindings(findings))
  const count = (level: Finding['level']) => findings.filter((f) => f.level === level).length
  env.out(`\n${ok ? '문제없다' : '고칠 것이 있다'}: 실패 ${count('fail')} · 경고 ${count('warn')} · 정상 ${count('ok')}`)
  env.result({ ok, findings })
  return ok ? 0 : 1
}

export const doctor: ExtraCommand = (env) => runDoctor(env)
