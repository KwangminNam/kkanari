import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CreateFunctionCommand,
  CreateKeyValueStoreCommand,
  DescribeFunctionCommand,
  DescribeKeyValueStoreCommand,
  GetDistributionCommand,
  GetDistributionConfigCommand,
  ListTagsForResourceCommand,
  PublishFunctionCommand,
  UpdateDistributionCommand,
  UpdateFunctionCommand,
} from '@aws-sdk/client-cloudfront'
import { buildFunctionCode, extractOptions, type EdgeOptions, type FunctionKind } from '@kkanari/edge'
import {
  VIEWER_EVENTS,
  accountFromArn,
  createCloudFront,
  edgeNames,
  isNotFound,
  readFunction,
  type CfSend,
  type DistributionConfigLike,
  type FunctionAssociationLike,
} from '../aws/cloudfront.js'
import { toEdgeOptions, type ResolvedConfig } from '../core/config.js'
import type { Ctx } from './context.js'
import type { CliEnv, ExtraCommand } from './extra.js'
import { applyProviderValues, defaultOrigin } from './link.js'
import { CommandError, fail, flagString, loadConfigAllowingMissingKvs, sleepMs } from './shared.js'

export interface EdgeArns {
  requestArn: string
  responseArn: string
}

// ───────────────────────── 배포 설정 변환 (순수) ─────────────────────────

const MERGE_GUIDE = '기존 함수의 코드와 합치는 길은 docs/adoption.md의 "이미 엣지 함수가 있을 때"를 본다'

/**
 * 기본 동작에 두 함수를 연결한 설정을 만든다. 입력은 바꾸지 않는다.
 * viewer 이벤트에 다른 함수나 Lambda@Edge가 있으면 거절한다(이벤트당 함수 하나, 둘은 함께 쓸 수 없다).
 */
export function planAttach<T extends DistributionConfigLike>(
  distributionConfig: T,
  arns: EdgeArns,
): { ok: true; config: T; changed: boolean } | { ok: false; reason: string } {
  const config = structuredClone(distributionConfig)
  const behavior = config.DefaultCacheBehavior
  if (!behavior) return { ok: false, reason: '배포 설정에 기본 동작(DefaultCacheBehavior)이 없다' }

  const lambdas = (behavior.LambdaFunctionAssociations?.Items ?? []).filter((l) =>
    (VIEWER_EVENTS as readonly string[]).includes(l.EventType ?? ''),
  )
  if (lambdas.length) {
    return {
      ok: false,
      reason: `기본 동작의 ${lambdas.map((l) => l.EventType).join(', ')}에 Lambda@Edge가 있다 (${lambdas
        .map((l) => l.LambdaFunctionARN)
        .join(', ')}). 같은 동작의 viewer 이벤트에는 CloudFront Functions와 Lambda@Edge를 함께 쓸 수 없다. ${MERGE_GUIDE}`,
    }
  }

  const items: FunctionAssociationLike[] = [...(behavior.FunctionAssociations?.Items ?? [])]
  const wanted = { 'viewer-request': arns.requestArn, 'viewer-response': arns.responseArn } as const
  let changed = false
  for (const event of VIEWER_EVENTS) {
    const existing = items.find((a) => a.EventType === event)
    if (!existing) {
      items.push({ FunctionARN: wanted[event], EventType: event })
      changed = true
    } else if (existing.FunctionARN !== wanted[event]) {
      return {
        ok: false,
        reason: `기본 동작의 ${event}에 이미 다른 함수가 있다 (${existing.FunctionARN}). 이벤트 하나에는 함수 하나만 붙는다. ${MERGE_GUIDE}`,
      }
    }
  }
  behavior.FunctionAssociations = { ...behavior.FunctionAssociations, Quantity: items.length, Items: items }
  return { ok: true, config, changed }
}

/** 기본 동작에서 우리 두 함수의 연결만 뺀 설정을 만든다. 입력은 바꾸지 않는다 */
export function planDetach<T extends DistributionConfigLike>(distributionConfig: T, arns: EdgeArns): { config: T; changed: boolean } {
  const config = structuredClone(distributionConfig)
  const behavior = config.DefaultCacheBehavior
  const before = behavior?.FunctionAssociations?.Items ?? []
  const ours = new Set([arns.requestArn, arns.responseArn])
  const items = before.filter((a) => !ours.has(a.FunctionARN ?? ''))
  if (!behavior || items.length === before.length) return { config, changed: false }
  // 비었으면 Items를 아예 뺀다 (Quantity 0과 빈 Items를 함께 보내지 않는다)
  behavior.FunctionAssociations = items.length ? { Quantity: items.length, Items: items } : { Quantity: 0 }
  return { config, changed: true }
}

/** 태그로 본 IaC 관리 흔적. 없으면 빈 배열 */
export function detectIacTags(tags: { Key?: string | undefined; Value?: string | undefined }[]): string[] {
  return tags
    .filter((t) => {
      const key = t.Key ?? ''
      return key.startsWith('aws:cloudformation:') || key.startsWith('pulumi:') || /^(terraform|managed[-_]?by)$/i.test(key)
    })
    .map((t) => `${t.Key}=${t.Value ?? ''}`)
}

// ───────────────────────── 공통 I/O ─────────────────────────

export interface AttachDeps {
  cf: CfSend
  fetchImpl?: (url: string) => Promise<{ status: number; headers: { get(name: string): string | null } }>
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
}

/** 변경 직후 상태를 읽기 전에 기다리는 시간 */
const SETTLE_MS = 10_000
const LIVE_INTERVAL_MS = 10_000
const LIVE_TIMEOUT_MS = 120_000
const POLL_INTERVAL_MS = 15_000
const POLL_TIMEOUT_MS = 20 * 60_000

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function checkNames(app: string): ReturnType<typeof edgeNames> {
  const names = edgeNames(app)
  if (names.response.length > 64) throw new CommandError(2, `app 이름이 길어 함수 이름(${names.response})이 64자를 넘는다`)
  return names
}

/** 전파가 끝날 때까지 기다린다. 끝나면 배포의 도메인을 돌려준다. 시간이 넘으면 null */
async function waitDeployed(env: CliEnv, deps: AttachDeps, distributionId: string): Promise<{ domain: string | null } | null> {
  const sleep = deps.sleep ?? sleepMs
  env.out('엣지로 전파되기를 기다린다 (보통 수 분, 최대 20분. 기다리지 않으려면 --no-wait)')
  // 바꾼 직후에는 상태가 아직 InProgress로 넘어가지 않아 Deployed로 읽힐 수 있다 (실측)
  await sleep(SETTLE_MS)
  for (let waited = 0; waited <= POLL_TIMEOUT_MS; waited += POLL_INTERVAL_MS) {
    const res = await deps.cf.send(new GetDistributionCommand({ Id: distributionId }))
    if (res.Distribution?.Status === 'Deployed') {
      const alias = res.Distribution?.DistributionConfig?.Aliases?.Items?.[0] as string | undefined
      return { domain: alias ?? (res.Distribution?.DomainName as string | undefined) ?? null }
    }
    await sleep(POLL_INTERVAL_MS)
  }
  return null
}

/** 변경을 보내고, 전파를 기다리고, 종료 코드를 돌려준다 */
async function updateAndWait(
  env: CliEnv,
  deps: AttachDeps,
  input: { distributionId: string; config: unknown; etag: string; expectHeader: boolean; summary: Record<string, unknown> },
): Promise<number> {
  await deps.cf.send(
    new UpdateDistributionCommand({ Id: input.distributionId, IfMatch: input.etag, DistributionConfig: input.config as never }),
  )
  env.out(`배포 ${input.distributionId}의 설정을 바꿨다`)
  if (env.flags['no-wait'] === true || env.flags.wait === false) {
    env.out('--no-wait: 전파를 기다리지 않았다. 반영까지 수 분이 걸린다')
    env.result({ ok: true, ...input.summary, deployed: null, live: null })
    return 0
  }
  const deployed = await waitDeployed(env, deps, input.distributionId)
  if (!deployed) {
    return fail(env, 1, `20분 안에 전파가 끝나지 않았다. 설정은 바뀌었다. 콘솔에서 배포 ${input.distributionId}의 상태를 확인한다`)
  }
  env.out('전파가 끝났다')

  let live: boolean | null = null
  if (deployed.domain) {
    const url = `https://${deployed.domain}/`
    const sleep = deps.sleep ?? sleepMs
    const get = deps.fetchImpl ?? ((u: string) => fetch(u, { redirect: 'manual' }))
    let status = 0
    // Deployed가 된 뒤에도 엣지에 반영되기까지 수십 초가 더 걸린다 (실측). 잠시 다시 확인한다
    for (let waited = 0; waited <= LIVE_TIMEOUT_MS; waited += LIVE_INTERVAL_MS) {
      try {
        const res = await get(`${url}?__canary_probe=${Date.now()}-${waited}`)
        status = res.status
        live = res.headers.get('x-canary-proto') !== null
      } catch (e) {
        env.out(`경고: ${url}에 요청하지 못했다 (${(e as Error).message}). 직접 확인한다`)
        live = null
        break
      }
      if (live === input.expectHeader) break
      await sleep(LIVE_INTERVAL_MS)
    }
    if (live === input.expectHeader) {
      env.out(input.expectHeader ? `${url} 응답에 x-canary-proto가 있다. 엣지 함수가 동작한다` : `${url} 응답에 x-canary-proto가 없다. 해제됐다`)
      if (input.expectHeader) {
        env.out(
          '권장: 버킷 정책에 CloudFront의 /<prefix>/_canary/*, /<prefix>/*/_release.json 읽기 거부를 넣는다. ' +
            '엣지 함수와 함께 진행 상태·배포 기록을 이중으로 막는다 (예시: docs/security.md, `kkanari doctor`가 확인한다)',
        )
      }
    } else if (live !== null && input.expectHeader) {
      env.out(
        `경고: ${url} 응답(${status})에 x-canary-proto가 없다. 오리진이 400 이상을 돌려주면 응답 함수가 실행되지 않는다. \`kkanari doctor --live=${url}\`로 다시 확인한다`,
      )
    } else if (live !== null) {
      env.out(`경고: ${url} 응답에 아직 x-canary-proto가 있다. 다른 동작에 함수가 남아 있는지 확인한다`)
    }
  }
  env.result({ ok: true, ...input.summary, deployed: true, live })
  return 0
}

// ───────────────────────── attach --prepare ─────────────────────────

/** KVS와 두 함수를 만들거나 갱신하고 게시한다. 배포는 건드리지 않는다 */
/** 배포된 함수 코드의 옵션과 새 옵션의 차이. 비밀값은 비교하지 않는다 */
export function optionChanges(oldCode: string, next: EdgeOptions): string[] {
  const prev = extractOptions(oldCode)
  if (!prev) return ['기존 코드에서 옵션을 읽지 못했다 (kkanari 함수가 아닐 수 있다)']
  const out: string[] = []
  for (const key of Object.keys(next) as (keyof EdgeOptions)[]) {
    if (key === 'secret') continue
    const a = JSON.stringify(prev[key])
    const b = JSON.stringify(next[key])
    if (a !== b) out.push(`${key} ${a} → ${b}`)
  }
  return out
}

export async function prepareEdge(env: CliEnv, deps: AttachDeps): Promise<number> {
  const { cf } = deps
  const sleep = deps.sleep ?? sleepMs
  const { config, kvsMissing } = await loadConfigAllowingMissingKvs(env)
  const names = checkNames(config.app)

  // 1. KVS. 설정에 이미 있으면 그것을 쓴다
  let kvsArn = kvsMissing ? null : config.provider.kvsArn
  if (!kvsArn) {
    let kvs: { ARN?: string; Status?: string } | undefined
    try {
      kvs = (await cf.send(new DescribeKeyValueStoreCommand({ Name: names.kvs }))).KeyValueStore
    } catch (e) {
      if (!isNotFound(e)) throw e
    }
    if (!kvs) {
      if (env.dryRun) {
        env.out(`--dry-run: KeyValueStore ${names.kvs}와 함수 ${names.request}, ${names.response}를 만들 것이다. 아무것도 바꾸지 않았다`)
        env.result({ ok: true, dryRun: true, kvs: names.kvs, functions: [names.request, names.response] })
        return 0
      }
      kvs = (await cf.send(new CreateKeyValueStoreCommand({ Name: names.kvs, Comment: `kkanari ${config.app}` }))).KeyValueStore
      env.out(`KeyValueStore ${names.kvs}를 만들었다. 준비되기를 기다린다`)
    }
    for (let waited = 0; kvs?.Status !== 'READY'; waited += 3_000) {
      if (waited > 5 * 60_000) throw new CommandError(1, `KeyValueStore ${names.kvs}가 5분 안에 준비되지 않았다. 잠시 뒤 다시 실행한다`)
      await sleep(3_000)
      kvs = (await cf.send(new DescribeKeyValueStoreCommand({ Name: names.kvs }))).KeyValueStore
    }
    kvsArn = kvs.ARN ?? null
    if (!kvsArn) throw new CommandError(1, `KeyValueStore ${names.kvs}의 ARN을 받지 못했다`)
  }

  // 2. 함수. 비밀값은 다시 실행해도 같아야 방문자 배정이 흔들리지 않는다
  const kinds: { kind: FunctionKind; name: string }[] = [
    { kind: 'viewer-request', name: names.request },
    { kind: 'viewer-response', name: names.response },
  ]
  const existing = await Promise.all(kinds.map((k) => readFunction(cf, k.name, 'DEVELOPMENT')))
  const secret =
    existing.map((fn) => (fn ? extractOptions(fn.code)?.secret : undefined)).find((s) => typeof s === 'string' && s !== '') ??
    randomBytes(16).toString('hex')
  const options = toEdgeOptions(config, secret)

  // 이미 있는 함수를 바꾸면 그 함수가 연결된 배포의 운영 트래픽에 바로 반영된다. 무엇이 바뀌는지 보여 주고 묻는다
  const codes = kinds.map((k) => buildFunctionCode(k.kind, options))
  const changing = kinds
    .map((k, i) => ({ ...k, current: existing[i] ?? null, code: codes[i] as string }))
    .filter((f) => f.current && f.current.code !== f.code)
  if (changing.length && !env.dryRun) {
    env.out('이미 있는 함수의 코드가 바뀐다. 이 함수가 배포에 연결돼 있으면 게시하는 순간 운영 트래픽에 반영된다')
    for (const f of changing) {
      const diff = optionChanges(f.current!.code, options)
      env.out(`  ${f.name}: ${diff.length ? diff.join(', ') : '옵션은 같고 함수 코드(도구 버전)가 바뀐다'}`)
    }
    if (!(await env.confirm('바꾸고 게시할까요?'))) return fail(env, 1, '함수를 바꾸지 않았다')
  }

  const arns: string[] = []
  for (const [i, { kind, name }] of kinds.entries()) {
    const code = codes[i] as string
    const current = existing[i] ?? null
    if (current && current.code === code && !env.dryRun) {
      arns.push(current.arn)
      env.out(`함수 ${name}는 이미 같다. 바꾸지 않았다`)
      continue
    }
    const FunctionConfig = {
      Comment: `kkanari ${kind} (${config.app})`,
      Runtime: 'cloudfront-js-2.0' as const,
      ...(kind === 'viewer-request' ? { KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: kvsArn }] } } : {}),
    }
    if (env.dryRun) {
      env.out(`--dry-run: 함수 ${name}를 ${current ? '갱신' : '생성'}하고 게시할 것이다 (${Buffer.byteLength(code)}B)`)
      arns.push(current?.arn ?? '')
      continue
    }
    const FunctionCode = Buffer.from(code, 'utf8')
    const res = current
      ? await cf.send(new UpdateFunctionCommand({ Name: name, IfMatch: current.etag, FunctionConfig, FunctionCode }))
      : await cf.send(new CreateFunctionCommand({ Name: name, FunctionConfig, FunctionCode }))
    await cf.send(new PublishFunctionCommand({ Name: name, IfMatch: res.ETag }))
    arns.push(res.FunctionSummary?.FunctionMetadata?.FunctionARN ?? current?.arn ?? '')
    env.out(`함수 ${name}를 ${current ? '갱신' : '생성'}하고 게시했다`)
  }

  // 3. 설정 파일에 KVS ARN을 적는다
  env.out(`KVS ARN  ${kvsArn}`)
  let written = false
  if (kvsMissing) {
    const path = env.configPath()
    const applied = applyProviderValues(readFileSync(path, 'utf8'), { kvsArn })
    if (!applied.ok) env.out(`참고: ${path}의 provider 블록을 안전하게 고칠 수 없다. provider.kvsArn에 위 값을 직접 적는다`)
    else if (env.dryRun) env.out(`--dry-run: ${path}을 고치지 않았다`)
    else {
      writeFileSync(path, applied.source)
      written = true
      env.out(`${path}의 provider.kvsArn에 적었다`)
    }
  }
  if (!env.dryRun) env.out('다음: `kkanari deploy`로 첫 릴리스를 올리고 promote한 뒤 `kkanari attach`로 배포에 연결한다')
  env.result({ ok: true, kvsArn, functions: { request: arns[0], response: arns[1] }, written, ...(env.dryRun ? { dryRun: true } : {}) })
  return 0
}

// ───────────────────────── attach ─────────────────────────

async function publishedArn(cf: CfSend, name: string): Promise<string | null> {
  try {
    const res = await cf.send(new DescribeFunctionCommand({ Name: name, Stage: 'LIVE' }))
    return (res.FunctionSummary?.FunctionMetadata?.FunctionARN as string | undefined) ?? null
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}

/** 기본 동작에 두 함수를 연결한다. 배포를 바꾸는 유일한 길이다 */
export async function attachDistribution(env: CliEnv, ctx: Pick<Ctx, 'config' | 'store' | 'storage'>, deps: AttachDeps): Promise<number> {
  const { cf } = deps
  const { config } = ctx
  const distributionId = flagString(env, 'distribution') ?? config.provider.distributionId
  if (!distributionId) {
    return fail(env, 3, '어느 배포에 연결할지 모른다. 설정의 provider.distributionId를 채우거나 --distribution=<배포 ID>를 준다')
  }

  // 연결하는 순간부터 모든 요청이 릴리스 폴더로 간다. 갈 곳이 준비됐는지 먼저 본다
  const { state } = await ctx.store.read()
  if (!state?.stable) {
    return fail(env, 3, 'KVS에 stable이 없다. 연결하면 모든 요청이 갈 곳이 없다. `kkanari deploy`로 첫 릴리스를 올리고 `kkanari promote`한 뒤 다시 실행한다')
  }
  if (!(await ctx.storage.getMeta(state.stable))) {
    return fail(env, 3, `stable 릴리스 ${state.stable}가 버킷에 없거나 업로드가 끝나지 않았다. 연결하면 방문자가 404를 받는다`)
  }
  const mirror = await ctx.storage.getMirror()
  if (mirror !== state.stable) {
    return fail(env, 3, `stable 미러(${mirror ?? '없음'})가 stable(${state.stable})과 다르다. \`kkanari doctor --fix\`로 맞춘 뒤 다시 실행한다`)
  }
  const names = checkNames(config.app)
  const [requestArn, responseArn] = await Promise.all([publishedArn(cf, names.request), publishedArn(cf, names.response)])
  if (!requestArn || !responseArn) {
    const missing = [!requestArn && names.request, !responseArn && names.response].filter(Boolean).join(', ')
    return fail(env, 3, `함수 ${missing}가 없거나 게시되지 않았다. \`kkanari attach --prepare\`를 먼저 실행한다`)
  }

  const current = await cf.send(new GetDistributionConfigCommand({ Id: distributionId }))
  const dc = (current.DistributionConfig ?? {}) as DistributionConfigLike
  // 연결하는 순간 모든 요청이 /<prefix>/<릴리스>/로 바뀐다. 그 릴리스가 있는 버킷을 보는 배포여야 한다
  const origin = defaultOrigin(dc)
  if (origin.kind === 'missing') {
    return fail(env, 3, `배포 ${distributionId}의 기본 동작 오리진(${origin.target ?? '지정 없음'})을 찾지 못했다`)
  }
  if (origin.kind === 's3' && origin.bucket !== ctx.config.provider.bucket) {
    return fail(
      env,
      3,
      `배포 ${distributionId}의 기본 동작은 버킷 ${origin.bucket}을 보는데, 설정의 provider.bucket은 ${ctx.config.provider.bucket}이다. ` +
        '연결하면 릴리스가 없는 버킷으로 요청이 가서 사이트 전체가 403/404가 된다. 설정이나 배포 ID를 확인한다',
    )
  }
  if (origin.kind === 'custom') {
    env.out(`주의: 기본 동작의 오리진(${origin.domain})이 S3 버킷 주소가 아니다. 이 오리진이 버킷 ${ctx.config.provider.bucket}의 /${ctx.config.provider.prefix}/를 그대로 내보내는지 확인한다`)
    if (!(await env.confirm('이 오리진에서 릴리스가 나가는 것을 확인했나요?'))) return fail(env, 1, '연결하지 않았다. 바뀐 것은 없다')
  }
  const plan = planAttach(dc, { requestArn, responseArn })
  if (!plan.ok) return fail(env, 3, plan.reason)
  const summary = { distributionId, functions: { request: requestArn, response: responseArn } }
  if (!plan.changed) {
    env.out(`배포 ${distributionId}의 기본 동작에 두 함수가 이미 연결돼 있다. 바꿀 것이 없다`)
    env.result({ ok: true, ...summary, changed: false })
    return 0
  }

  env.out(`배포 ${distributionId}의 기본 동작에 연결한다 (다른 동작은 건드리지 않는다)`)
  env.out(`  viewer-request   ${requestArn}`)
  env.out(`  viewer-response  ${responseArn}`)
  if (env.dryRun) {
    env.out('--dry-run: 아무것도 바꾸지 않았다')
    env.result({ ok: true, ...summary, changed: false, dryRun: true })
    return 0
  }

  const account = accountFromArn(requestArn)
  let iacTags: string[] = []
  try {
    const tags = await cf.send(new ListTagsForResourceCommand({ Resource: `arn:aws:cloudfront::${account}:distribution/${distributionId}` }))
    iacTags = detectIacTags(tags.Tags?.Items ?? [])
  } catch (e) {
    env.out(`참고: 배포의 태그를 읽지 못했다 (${(e as Error).message})`)
  }
  const question = iacTags.length
    ? `경고: 이 배포에는 IaC가 관리하는 흔적이 있다 (${iacTags.join(', ')}).\n여기서 연결해도 다음 IaC apply가 연결을 지운다. IaC 쪽에 kkanari 모듈을 넣는 것이 맞다.\n그래도 지금 연결할까요?`
    : '이 배포를 Terraform·CDK·CloudFormation 같은 IaC로 관리한다면, 다음 apply가 이 연결을 지운다.\nIaC 없이 콘솔로만 관리하는 배포가 맞고, 지금 연결할까요?'
  if (!(await env.confirm(question))) return fail(env, 1, '연결하지 않았다. 바뀐 것은 없다')

  const dir = join(env.cwd, '.kkanari')
  mkdirSync(dir, { recursive: true })
  const backup = join(dir, `backup-${distributionId}-${stamp((deps.now ?? (() => new Date()))())}.json`)
  writeFileSync(
    backup,
    JSON.stringify({ distributionId, etag: current.ETag, savedAt: new Date().toISOString(), config: current.DistributionConfig }, null, 2),
  )
  env.out(`바꾸기 전 설정을 ${backup}에 저장했다 (되돌리기: kkanari detach --restore=${backup})`)

  return updateAndWait(env, deps, {
    distributionId,
    config: plan.config,
    etag: current.ETag,
    expectHeader: true,
    summary: { ...summary, changed: true, backup },
  })
}

// ───────────────────────── detach ─────────────────────────

/** 우리 두 함수의 연결만 뺀다. --restore면 저장해 둔 설정으로 통째로 되돌린다 */
export async function detachDistribution(env: CliEnv, config: ResolvedConfig, deps: AttachDeps): Promise<number> {
  const { cf } = deps
  const restore = flagString(env, 'restore')

  let saved: { distributionId?: string; config?: unknown } | null = null
  if (restore) {
    const file = resolve(env.cwd, restore)
    try {
      saved = JSON.parse(readFileSync(file, 'utf8')) as { distributionId?: string; config?: unknown }
    } catch (e) {
      return fail(env, 2, `백업 파일 ${file}을 읽지 못했다: ${(e as Error).message}`)
    }
    if (!saved?.config || typeof saved.config !== 'object') return fail(env, 2, `${file}은 attach가 만든 백업 파일이 아니다`)
  }

  const distributionId = flagString(env, 'distribution') ?? config.provider.distributionId ?? saved?.distributionId
  if (!distributionId) {
    return fail(env, 3, '어느 배포에서 해제할지 모른다. 설정의 provider.distributionId를 채우거나 --distribution=<배포 ID>를 준다')
  }
  if (saved?.distributionId && saved.distributionId !== distributionId) {
    return fail(env, 3, `백업은 배포 ${saved.distributionId}의 것인데 대상은 ${distributionId}다`)
  }

  const current = await cf.send(new GetDistributionConfigCommand({ Id: distributionId }))

  if (saved) {
    env.out(`배포 ${distributionId}의 설정 전체를 ${restore}의 내용으로 되돌린다`)
    if (env.dryRun) {
      env.out('--dry-run: 아무것도 바꾸지 않았다')
      env.result({ ok: true, distributionId, changed: false, dryRun: true })
      return 0
    }
    const yes = await env.confirm('경고: 백업 뒤에 이 배포에 한 다른 변경(오리진, 동작, 인증서 등)도 모두 사라진다. 되돌릴까요?')
    if (!yes) return fail(env, 1, '되돌리지 않았다. 바뀐 것은 없다')
    return updateAndWait(env, deps, {
      distributionId,
      config: saved.config,
      etag: current.ETag,
      expectHeader: false,
      summary: { distributionId, changed: true, restored: true },
    })
  }

  // 함수가 이미 지워졌어도 해제할 수 있게, 배포에 적힌 ARN을 이름으로 찾는다
  const names = edgeNames(config.app)
  const dc = (current.DistributionConfig ?? {}) as DistributionConfigLike
  const attached = dc.DefaultCacheBehavior?.FunctionAssociations?.Items ?? []
  const arnOf = (name: string) => attached.find((a) => a.FunctionARN?.endsWith(`:function/${name}`))?.FunctionARN ?? ''
  const plan = planDetach(dc, { requestArn: arnOf(names.request), responseArn: arnOf(names.response) })
  if (!plan.changed) {
    env.out(`배포 ${distributionId}의 기본 동작에 ${names.request}, ${names.response}가 연결돼 있지 않다. 바꿀 것이 없다`)
    env.result({ ok: true, distributionId, changed: false })
    return 0
  }
  env.out(`배포 ${distributionId}의 기본 동작에서 ${names.request}, ${names.response} 연결을 뺀다 (다른 연결은 그대로 둔다)`)
  env.out('해제하면 요청이 버킷 루트로 간다. 루트에 예전 방식의 파일이 없으면 방문자가 403/404를 받는다')
  if (env.dryRun) {
    env.out('--dry-run: 아무것도 바꾸지 않았다')
    env.result({ ok: true, distributionId, changed: false, dryRun: true })
    return 0
  }
  if (!(await env.confirm('해제할까요?'))) return fail(env, 1, '해제하지 않았다. 바뀐 것은 없다')
  return updateAndWait(env, deps, {
    distributionId,
    config: plan.config,
    etag: current.ETag,
    expectHeader: false,
    summary: { distributionId, changed: true },
  })
}

// ───────────────────────── 명령 ─────────────────────────

async function guarded(env: CliEnv, run: () => Promise<number>): Promise<number> {
  try {
    return await run()
  } catch (e) {
    if (e instanceof CommandError) return fail(env, e.exitCode, e.message)
    throw e
  }
}

/**
 *   kkanari attach --prepare    KVS와 함수를 만든다 (배포는 그대로)
 *   kkanari attach              기본 동작에 함수를 연결한다
 */
export const attach: ExtraCommand = (env) =>
  guarded(env, async () => {
    const deps: AttachDeps = { cf: createCloudFront() }
    if (env.flags.prepare === true) return prepareEdge(env, deps)
    return attachDistribution(env, await env.createCtx(), deps)
  })

/**
 *   kkanari detach                      우리 연결만 뺀다
 *   kkanari detach --restore=<백업 파일>  attach 전 설정으로 통째로 되돌린다
 */
export const detach: ExtraCommand = (env) =>
  guarded(env, async () => detachDistribution(env, await env.loadConfig(), { cf: createCloudFront() }))
