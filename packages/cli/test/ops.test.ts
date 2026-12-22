import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildFunctionCode, defaultEdgeOptions, extractOptions, type ChannelState } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import type { CfSend, DistributionConfigLike } from '../src/aws/cloudfront.js'
import { attachDistribution, detachDistribution, detectIacTags, planAttach, planDetach, prepareEdge } from '../src/commands/attach.js'
import {
  checkState,
  formatFindings,
  inspectDistribution,
  judgeLive,
  matchPathPattern,
  ratioTolerance,
  runDoctor,
  sampleLive,
  scanRepository,
  type FetchLike,
  type Finding,
  type InspectInput,
  type LiveTally,
  inspectBucketPolicy,
  releaseAssetSamples,
  checkWorkflowNotifyEnv,
  judgeMetrics,
} from '../src/commands/doctor.js'
import type { CliEnv } from '../src/commands/extra.js'
import { applyProviderValues, parseS3Origin, pickTerraformOutputs, runLink } from '../src/commands/link.js'
import { toEdgeOptions } from '../src/core/config.js'
import { ConfigLoadError, findConfigPath } from '../src/load-config.js'
import { CANARY, STABLE, makeCtx, resolveConfig } from './helpers.js'

// ───────────────────────── 준비물 ─────────────────────────

const REQ = 'arn:aws:cloudfront::123456789012:function/shop-canary-viewer-request'
const RES = 'arn:aws:cloudfront::123456789012:function/shop-canary-viewer-response'
const OTHER = 'arn:aws:cloudfront::123456789012:function/security-headers'
const LAMBDA = 'arn:aws:lambda:us-east-1:123456789012:function:auth:3'
const KVS = 'arn:aws:cloudfront::123456789012:key-value-store/abcd'
const DIST = 'E1ABCDEF'
const ARNS = { requestArn: REQ, responseArn: RES }

function dist(patch: Partial<DistributionConfigLike> = {}, behavior: DistributionConfigLike['DefaultCacheBehavior'] = {}): DistributionConfigLike {
  return {
    Origins: { Items: [{ Id: 's3', DomainName: 'shop-releases.s3.ap-northeast-2.amazonaws.com', OriginPath: '' }] },
    DefaultCacheBehavior: { TargetOriginId: 's3', FunctionAssociations: { Quantity: 0 }, LambdaFunctionAssociations: { Quantity: 0 }, ...behavior },
    CacheBehaviors: { Quantity: 0 },
    CustomErrorResponses: { Items: [] },
    Aliases: { Items: [] },
    ...patch,
  }
}
const fa = (...items: [string, string][]) => ({ Quantity: items.length, Items: items.map(([EventType, FunctionARN]) => ({ EventType, FunctionARN })) })

interface TestEnv extends CliEnv {
  lines: string[]
  results: Record<string, unknown>[]
  questions: string[]
}

function makeEnv(opts: { cwd?: string; flags?: CliEnv['flags']; json?: boolean; yes?: boolean; dryRun?: boolean; answer?: boolean; config?: ReturnType<typeof resolveConfig> } = {}): TestEnv {
  const cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), 'kkanari-ops-'))
  const env: TestEnv = {
    cwd,
    positionals: [],
    flags: opts.flags ?? {},
    json: opts.json ?? false,
    yes: opts.yes ?? false,
    dryRun: opts.dryRun ?? false,
    lines: [],
    results: [],
    questions: [],
    configPath: () => findConfigPath(cwd),
    loadConfig: async () => opts.config ?? resolveConfig(),
    createCtx: async () => {
      throw new Error('테스트에서는 Ctx를 직접 넘긴다')
    },
    out: (text) => void env.lines.push(text),
    result: (data) => void env.results.push(data as Record<string, unknown>),
    confirm: async (question) => {
      env.questions.push(question)
      return opts.answer ?? true
    },
  }
  return env
}

/** 명령 이름별로 응답을 정해 두는 가짜 CloudFront. 보낸 명령을 순서대로 기록한다 */
function fakeCf(handlers: Record<string, (input: Record<string, any>) => unknown>) {
  const calls: { name: string; input: Record<string, any> }[] = []
  const cf: CfSend = {
    async send(command) {
      const name = (command.constructor as { name: string }).name
      calls.push({ name, input: command.input })
      const handler = handlers[name]
      if (!handler) throw new Error(`준비되지 않은 명령: ${name}`)
      return handler(command.input)
    },
  }
  return { cf, calls, names: () => calls.map((c) => c.name), of: (name: string) => calls.filter((c) => c.name === name) }
}

const notFound = () => {
  throw Object.assign(new Error('없다'), { name: 'NoSuchFunctionExists' })
}
const describeFn = (input: Record<string, any>) => ({
  ETag: 'FN-ETAG',
  FunctionSummary: { FunctionMetadata: { FunctionARN: `arn:aws:cloudfront::123456789012:function/${input.Name}`, Stage: input.Stage } },
})
const level = (findings: Finding[], id: string) => findings.find((f) => f.id === id)?.level
const idle: ChannelState = { stable: STABLE, canary: null, weight: 0, salt: STABLE, previews: [] }

// ───────────────────────── link ─────────────────────────

describe('link: 설정 파일 고치기', () => {
  const source = `import { defineConfig } from '@kkanari/cli'

export default defineConfig({
  app: 'shop',
  provider: {
    type: 'aws',
    region: 'us-east-1', // 리전
    bucket: "old-bucket",
    kvsArn: 'REPLACE_ME',
  },
  build: { command: 'npm run build', outDir: 'dist' },
  guard: {
    provider: { type: 'sentry', org: 'o', project: 'p' },
    rules: [{ metric: 'errorRate', max: 0.05 }],
  },
})
`
  it('있는 문자열 값은 바꾸고 없는 항목은 넣는다', () => {
    const r = applyProviderValues(source, { region: 'ap-northeast-2', bucket: 'shop-releases', kvsArn: KVS, distributionId: DIST })
    if (!r.ok) throw new Error('고치지 못했다')
    expect(r.source).toContain("region: 'ap-northeast-2', // 리전")
    expect(r.source).toContain('bucket: "shop-releases",')
    expect(r.source).toContain(`kvsArn: '${KVS}',`)
    expect(r.source).toContain(`  provider: {\n    distributionId: '${DIST}',\n    type: 'aws',`)
    // 다른 provider(guard.provider)와 나머지는 그대로다
    expect(r.source).toContain("provider: { type: 'sentry', org: 'o', project: 'p' }")
    expect(r.source).toContain("build: { command: 'npm run build', outDir: 'dist' }")
  })
  it('값이 이미 같으면 소스를 그대로 돌려준다', () => {
    expect(applyProviderValues(source, { region: 'us-east-1', bucket: 'old-bucket' })).toEqual({ ok: true, source })
  })
  it('한 줄짜리 블록에도 넣는다', () => {
    const r = applyProviderValues("export default { provider: { type: 'aws', region: 'r', bucket: 'b' } }", { kvsArn: KVS, key: 'shop' })
    expect(r).toEqual({ ok: true, source: `export default { provider: { kvsArn: '${KVS}', key: 'shop', type: 'aws', region: 'r', bucket: 'b' } }` })
  })
  it('주석과 문자열 안의 글자는 건드리지 않는다', () => {
    const src = `const note = "provider: { type: 'aws', bucket: 'x' }"
export default {
  provider: {
    type: 'aws',
    // bucket: 'commented',
    bucket: 'real', /* kvsArn: 'no' */
  },
}`
    const r = applyProviderValues(src, { bucket: 'new' })
    if (!r.ok) throw new Error('고치지 못했다')
    expect(r.source).toContain("bucket: 'new', /* kvsArn: 'no' */")
    expect(r.source).toContain("// bucket: 'commented',")
    expect(r.source).toContain(`"provider: { type: 'aws', bucket: 'x' }"`)
  })
  it('값이 문자열 리터럴이 아니면 손대지 않는다', () => {
    const src = "export default { provider: { type: 'aws', bucket: process.env.BUCKET!, kvsArn: 'x' } }"
    expect(applyProviderValues(src, { bucket: 'b' })).toEqual({ ok: false })
    // 바꿀 항목이 리터럴이면 다른 항목이 무엇이든 고친다
    expect(applyProviderValues(src, { kvsArn: KVS })).toMatchObject({ ok: true })
  })
  it('provider 블록을 하나로 특정하지 못하면 손대지 않는다', () => {
    expect(applyProviderValues('export default makeConfig()', { bucket: 'b' })).toEqual({ ok: false })
    expect(applyProviderValues('const provider = base\nexport default { provider }', { bucket: 'b' })).toEqual({ ok: false })
    const two = "const a = { provider: { type: 'aws' } }\nconst b = { provider: { type: 'aws' } }"
    expect(applyProviderValues(two, { bucket: 'b' })).toEqual({ ok: false })
  })
  it('고친 결과는 다시 읽어도 같은 값이다 (따옴표를 이스케이프한다)', () => {
    const r = applyProviderValues("export default { provider: { type: 'aws', bucket: 'a' } }", { bucket: "it's" })
    expect(r).toEqual({ ok: true, source: "export default { provider: { type: 'aws', bucket: 'it\\'s' } }" })
  })
})

describe('link: 값 찾기', () => {
  it('S3 오리진 도메인에서 버킷과 리전을 꺼낸다', () => {
    expect(parseS3Origin('shop-releases.s3.ap-northeast-2.amazonaws.com')).toEqual({ bucket: 'shop-releases', region: 'ap-northeast-2' })
    expect(parseS3Origin('my.dotted.bucket.s3.amazonaws.com')).toEqual({ bucket: 'my.dotted.bucket', region: null })
    expect(parseS3Origin('b.s3-website-us-east-1.amazonaws.com')).toEqual({ bucket: 'b', region: 'us-east-1' })
    expect(parseS3Origin('api.example.com')).toBeNull()
  })
  it('terraform 출력에서 kvs_arn으로 끝나는 값을 고른다', () => {
    const json = JSON.stringify({
      canary_kvs_arn: { value: KVS },
      site_bucket_name: { value: 'shop-releases' },
      distribution_id: { value: DIST },
      tags: { value: { a: 1 } },
    })
    expect(pickTerraformOutputs(json, { region: 'ap-northeast-2' }).values).toEqual({
      kvsArn: KVS,
      bucket: 'shop-releases',
      distributionId: DIST,
      region: 'ap-northeast-2',
    })
    // 플래그가 출력보다 먼저다
    expect(pickTerraformOutputs(json, { bucket: 'flag-bucket', region: 'r' }).values.bucket).toBe('flag-bucket')
    expect(() => pickTerraformOutputs('{}', {})).toThrow(/kvs_arn/)
  })
  it('--bucket이 오리진 버킷과 다르면 경고하고, 기본 동작의 오리진이 없으면 멈춘다', async () => {
    const code = buildFunctionCode('viewer-request', defaultEdgeOptions('s3cr3t'))
    const handlers = (dc: DistributionConfigLike) => ({
      GetDistributionConfigCommand: () => ({ ETag: 'E1', DistributionConfig: dc }),
      DescribeFunctionCommand: (input: any) => ({
        ...describeFn(input),
        FunctionSummary: { FunctionConfig: { KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: KVS }] } } },
      }),
      GetFunctionCommand: () => ({ FunctionCode: new TextEncoder().encode(code) }),
    })
    const attached = { FunctionAssociations: fa(['viewer-request', REQ]) }
    const env = makeEnv({ flags: { distribution: DIST, bucket: 'typo-bucket' }, json: true, dryRun: true })
    expect(await runLink(env, { cf: fakeCf(handlers(dist({}, attached))).cf })).toBe(0)
    expect(JSON.stringify(env.results[0])).toContain('오리진 버킷(shop-releases)과 다르다')

    const dangling = makeEnv({ flags: { distribution: DIST }, json: true, dryRun: true })
    await expect(runLink(dangling, { cf: fakeCf(handlers(dist({}, { ...attached, TargetOriginId: 'gone' }))).cf })).resolves.toBe(3)
  })
  it('배포에서 함수와 KVS를 따라가 찾고, 설정 파일이 없으면 만든다', async () => {
    const code = buildFunctionCode('viewer-request', { ...defaultEdgeOptions('s3cr3t'), prefix: 'rel', key: 'shop' })
    const { cf } = fakeCf({
      GetDistributionConfigCommand: () => ({ ETag: 'E1', DistributionConfig: dist({}, { FunctionAssociations: fa(['viewer-request', REQ]) }) }),
      DescribeFunctionCommand: (input) => ({
        ...describeFn(input),
        FunctionSummary: { FunctionConfig: { KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: KVS }] } } },
      }),
      GetFunctionCommand: () => ({ FunctionCode: new TextEncoder().encode(code) }),
    })
    const env = makeEnv({ flags: { distribution: DIST }, json: true })
    expect(await runLink(env, { cf })).toBe(0)
    const provider = { kvsArn: KVS, distributionId: DIST, prefix: 'rel', key: 'shop', bucket: 'shop-releases', region: 'ap-northeast-2' }
    expect(env.results[0]).toMatchObject({ ok: true, written: true, provider })
    const written = readFileSync(join(env.cwd, 'kkanari.config.ts'), 'utf8')
    expect(written).toContain(`kvsArn: '${KVS}'`)
    expect(written).toContain("prefix: 'rel'")
    // 만든 파일은 다시 link해도 고칠 수 있는 모양이다
    expect(applyProviderValues(written, { bucket: 'other' })).toMatchObject({ ok: true })
  })
  it('--dry-run이면 파일을 쓰지 않는다', async () => {
    const env = makeEnv({ flags: { 'from-terraform': '.' }, dryRun: true, json: true })
    const code = await runLink(env, { terraformOutput: async () => JSON.stringify({ kvs_arn: { value: KVS }, bucket: { value: 'b' } }) })
    expect(code).toBe(0)
    expect(env.results[0]).toMatchObject({ written: false, provider: { kvsArn: KVS, bucket: 'b' } })
    expect(existsSync(join(env.cwd, 'kkanari.config.ts'))).toBe(false)
  })
  it('--stack에 --region이 없으면 설정 파일의 리전으로 찾는다 (init 안내 그대로 쳤을 때)', async () => {
    const saved = { a: process.env.AWS_REGION, b: process.env.AWS_DEFAULT_REGION }
    delete process.env.AWS_REGION
    delete process.env.AWS_DEFAULT_REGION
    try {
      const env = makeEnv({ flags: { stack: 'shop-canary' }, dryRun: true, json: true })
      const cfn = {
        send: async () => ({
          Stacks: [{ Outputs: [{ OutputKey: 'KvsArn', OutputValue: KVS }, { OutputKey: 'BucketName', OutputValue: 'b' }] }],
        }),
      }
      expect(await runLink(env, { cfn } as never)).toBe(0)
      expect(env.results[0]).toMatchObject({ provider: { region: 'ap-northeast-2', kvsArn: KVS } })
    } finally {
      if (saved.a !== undefined) process.env.AWS_REGION = saved.a
      if (saved.b !== undefined) process.env.AWS_DEFAULT_REGION = saved.b
    }
  })
  it('viewer-request에 함수가 없으면 --function을 안내하고 종료 코드 3', async () => {
    const { cf } = fakeCf({ GetDistributionConfigCommand: () => ({ DistributionConfig: dist() }) })
    const env = makeEnv({ flags: { distribution: DIST }, json: true })
    expect(await runLink(env, { cf })).toBe(3)
    expect(String(env.results[0]?.message)).toContain('--function')
  })
  it('값 없는 플래그는 입력 오류다', async () => {
    await expect(runLink(makeEnv({ flags: { distribution: true } }))).rejects.toBeInstanceOf(ConfigLoadError)
  })
})

// ───────────────────────── attach / detach ─────────────────────────

describe('attach: 배포 설정 변환', () => {
  it('비어 있는 기본 동작에 두 함수를 넣는다', () => {
    const input = dist()
    const snapshot = structuredClone(input)
    const plan = planAttach(input, ARNS)
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.changed).toBe(true)
    expect(plan.config.DefaultCacheBehavior?.FunctionAssociations).toEqual(fa(['viewer-request', REQ], ['viewer-response', RES]))
    expect(input).toEqual(snapshot) // 입력은 그대로다
  })
  it('이미 연결돼 있으면 바꾸지 않는다', () => {
    const plan = planAttach(dist({}, { FunctionAssociations: fa(['viewer-request', REQ], ['viewer-response', RES]) }), ARNS)
    expect(plan).toMatchObject({ ok: true, changed: false })
  })
  it('하나만 연결돼 있으면 나머지를 넣는다', () => {
    const plan = planAttach(dist({}, { FunctionAssociations: fa(['viewer-request', REQ]) }), ARNS)
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.changed).toBe(true)
    expect(plan.config.DefaultCacheBehavior?.FunctionAssociations?.Quantity).toBe(2)
  })
  it('viewer 이벤트에 다른 함수가 있으면 거절하고 합치는 길을 알린다', () => {
    const plan = planAttach(dist({}, { FunctionAssociations: fa(['viewer-response', OTHER]) }), ARNS)
    expect(plan.ok).toBe(false)
    if (!plan.ok) expect(plan.reason).toMatch(/viewer-response.*security-headers[\s\S]*docs\/adoption\.md/)
  })
  it('viewer 이벤트에 Lambda@Edge가 있으면 거절한다', () => {
    const lambda = (EventType: string) => ({ LambdaFunctionAssociations: { Quantity: 1, Items: [{ EventType, LambdaFunctionARN: LAMBDA }] } })
    expect(planAttach(dist({}, lambda('viewer-request')), ARNS).ok).toBe(false)
    expect(planAttach(dist({}, lambda('origin-request')), ARNS).ok).toBe(true)
  })
  it('해제는 우리 함수만 빼고 다른 연결은 둔다', () => {
    const input = dist({}, { FunctionAssociations: fa(['viewer-request', REQ], ['viewer-response', OTHER]) })
    const snapshot = structuredClone(input)
    const plan = planDetach(input, ARNS)
    expect(plan.changed).toBe(true)
    expect(plan.config.DefaultCacheBehavior?.FunctionAssociations).toEqual(fa(['viewer-response', OTHER]))
    expect(input).toEqual(snapshot)
  })
  it('해제해서 비면 Items 없이 Quantity 0이다', () => {
    const plan = planDetach(dist({}, { FunctionAssociations: fa(['viewer-request', REQ], ['viewer-response', RES]) }), ARNS)
    expect(plan.config.DefaultCacheBehavior?.FunctionAssociations).toEqual({ Quantity: 0 })
    expect(planDetach(dist(), ARNS).changed).toBe(false)
  })
  it('태그에서 IaC 관리 흔적을 찾는다', () => {
    expect(detectIacTags([{ Key: 'aws:cloudformation:stack-name', Value: 'web' }, { Key: 'team', Value: 'fe' }])).toEqual(['aws:cloudformation:stack-name=web'])
    expect(detectIacTags([{ Key: 'ManagedBy', Value: 'terraform' }, { Key: 'pulumi:project', Value: 'p' }, { Key: 'Terraform', Value: 'true' }])).toHaveLength(3)
    expect(detectIacTags([{ Key: 'Name', Value: 'shop' }])).toEqual([])
  })
})

describe('attach: 실행', () => {
  const ctxWith = () => makeCtx({ config: { provider: { ...resolveConfig().provider, distributionId: DIST } as never } })
  const cfFor = (dc: DistributionConfigLike, extra: Record<string, (input: Record<string, any>) => unknown> = {}) =>
    fakeCf({
      DescribeFunctionCommand: describeFn,
      GetDistributionConfigCommand: () => ({ ETag: 'DIST-ETAG', DistributionConfig: dc }),
      ListTagsForResourceCommand: () => ({ Tags: { Items: [] } }),
      UpdateDistributionCommand: () => ({}),
      GetDistributionCommand: () => ({ Distribution: { Status: 'Deployed', DomainName: 'd111.cloudfront.net', DistributionConfig: dc } }),
      ...extra,
    })
  const liveFetch = (proto: string | null) => async () => ({ status: 200, headers: { get: (n: string) => (n === 'x-canary-proto' ? proto : null) } })

  it('두 함수를 기본 동작에만 넣고 IfMatch로 보낸 뒤 전파와 응답 헤더를 확인한다', async () => {
    const original = dist({ CacheBehaviors: { Quantity: 1, Items: [{ PathPattern: '/api/*', TargetOriginId: 'api' }] } })
    const fake = cfFor(original)
    const env = makeEnv({ json: true })
    const urls: string[] = []
    const code = await attachDistribution(env, ctxWith(), {
      cf: fake.cf,
      sleep: async () => {},
      now: () => new Date(2026, 0, 2, 3, 4, 5),
      fetchImpl: async (url) => (urls.push(url), liveFetch('1')()),
    })
    expect(code).toBe(0)
    const update = fake.of('UpdateDistributionCommand')[0]?.input
    expect(update).toMatchObject({ Id: DIST, IfMatch: 'DIST-ETAG' })
    expect(update?.DistributionConfig.DefaultCacheBehavior.FunctionAssociations).toEqual(fa(['viewer-request', REQ], ['viewer-response', RES]))
    expect(update?.DistributionConfig.CacheBehaviors).toEqual(original.CacheBehaviors)
    expect(fake.of('ListTagsForResourceCommand')[0]?.input.Resource).toBe(`arn:aws:cloudfront::123456789012:distribution/${DIST}`)
    expect(urls.map((u) => u.split('?')[0])).toEqual(['https://d111.cloudfront.net/'])
    expect(env.results[0]).toMatchObject({ ok: true, changed: true, deployed: true, live: true })
    // 바꾸기 전 설정을 남긴다
    const backup = JSON.parse(readFileSync(join(env.cwd, '.kkanari', `backup-${DIST}-20260102-030405.json`), 'utf8'))
    expect(backup).toMatchObject({ distributionId: DIST, etag: 'DIST-ETAG', config: original })
    expect(env.questions).toHaveLength(1)
  })
  it('배포의 오리진 버킷이 설정과 다르면 연결하지 않는다 (사이트 전체 403/404 방지)', async () => {
    const other = dist({ Origins: { Items: [{ Id: 's3', DomainName: 'some-other-bucket.s3.ap-northeast-2.amazonaws.com', OriginPath: '' }] } })
    const fake = cfFor(other)
    const env = makeEnv({ json: true })
    expect(await attachDistribution(env, ctxWith(), { cf: fake.cf })).toBe(3)
    expect(String(env.results[0]?.message)).toContain('some-other-bucket')
    expect(fake.names()).not.toContain('UpdateDistributionCommand')

    // 기본 동작이 가리키는 오리진이 목록에 없을 때도 멈춘다 (첫 번째 오리진으로 물러나지 않는다)
    const dangling = cfFor(dist({}, { TargetOriginId: 'nope' }))
    expect(await attachDistribution(makeEnv({ json: true }), ctxWith(), { cf: dangling.cf })).toBe(3)
    expect(dangling.names()).not.toContain('UpdateDistributionCommand')
  })
  it('오리진이 S3 주소가 아니면 확인을 받는다', async () => {
    const custom = dist({ Origins: { Items: [{ Id: 's3', DomainName: 'origin.example.com', OriginPath: '' }] } })
    const fake = cfFor(custom)
    expect(await attachDistribution(makeEnv({ json: true, answer: false }), ctxWith(), { cf: fake.cf })).toBe(1)
    expect(fake.names()).not.toContain('UpdateDistributionCommand')
  })
  it('다른 함수가 붙어 있으면 아무것도 바꾸지 않고 종료 코드 3', async () => {
    const fake = cfFor(dist({}, { FunctionAssociations: fa(['viewer-request', OTHER]) }))
    const env = makeEnv({ json: true })
    expect(await attachDistribution(env, ctxWith(), { cf: fake.cf })).toBe(3)
    expect(fake.names()).not.toContain('UpdateDistributionCommand')
    expect(String(env.results[0]?.message)).toContain('docs/adoption.md')
    expect(existsSync(join(env.cwd, '.kkanari'))).toBe(false)
  })
  it('이미 연결돼 있으면 묻지 않고 성공한다', async () => {
    const fake = cfFor(dist({}, { FunctionAssociations: fa(['viewer-request', REQ], ['viewer-response', RES]) }))
    const env = makeEnv({ json: true })
    expect(await attachDistribution(env, ctxWith(), { cf: fake.cf })).toBe(0)
    expect(env.results[0]).toMatchObject({ ok: true, changed: false })
    expect(env.questions).toEqual([])
    expect(fake.names()).not.toContain('UpdateDistributionCommand')
  })
  it('IaC 태그가 있으면 경고하고, 거절하면 바꾸지 않는다', async () => {
    const fake = cfFor(dist(), { ListTagsForResourceCommand: () => ({ Tags: { Items: [{ Key: 'aws:cloudformation:stack-name', Value: 'web' }] } }) })
    const env = makeEnv({ json: true, answer: false })
    expect(await attachDistribution(env, ctxWith(), { cf: fake.cf })).toBe(1)
    expect(env.questions[0]).toContain('aws:cloudformation:stack-name=web')
    expect(fake.names()).not.toContain('UpdateDistributionCommand')
  })
  it('--dry-run이면 계획만 보여 주고 바꾸지 않는다', async () => {
    const fake = cfFor(dist())
    const env = makeEnv({ dryRun: true })
    expect(await attachDistribution(env, ctxWith(), { cf: fake.cf })).toBe(0)
    expect(fake.names()).not.toContain('UpdateDistributionCommand')
    expect(env.lines.join('\n')).toContain('--dry-run')
    expect(existsSync(join(env.cwd, '.kkanari'))).toBe(false)
  })
  it('--no-wait이면 전파를 기다리지 않는다', async () => {
    const fake = cfFor(dist())
    const env = makeEnv({ json: true, flags: { 'no-wait': true } })
    expect(await attachDistribution(env, ctxWith(), { cf: fake.cf })).toBe(0)
    expect(fake.names()).toContain('UpdateDistributionCommand')
    expect(fake.names()).not.toContain('GetDistributionCommand')
  })
  it('전파가 끝날 때까지 상태를 다시 묻고, 별칭이 있으면 그 주소로 확인한다', async () => {
    let polls = 0
    const dc = dist({ Aliases: { Items: ['shop.example.com'] } })
    const fake = cfFor(dc, {
      GetDistributionCommand: () => ({ Distribution: { Status: ++polls < 3 ? 'InProgress' : 'Deployed', DomainName: 'd111.cloudfront.net', DistributionConfig: dc } }),
    })
    const env = makeEnv({})
    const sleeps: number[] = []
    const urls: string[] = []
    const code = await attachDistribution(env, ctxWith(), {
      cf: fake.cf,
      sleep: async (ms) => void sleeps.push(ms),
      fetchImpl: async (url) => (urls.push(url), liveFetch(null)()),
    })
    expect(code).toBe(0)
    // 바꾼 직후 10초 기다리고, 상태를 두 번 더 묻고, 헤더가 안 보이면 2분 동안 10초마다 다시 본다
    expect(sleeps.slice(0, 3)).toEqual([10_000, 15_000, 15_000])
    expect(sleeps.slice(3)).toEqual(new Array(13).fill(10_000))
    expect(new Set(urls.map((u) => u.split('?')[0]))).toEqual(new Set(['https://shop.example.com/']))
    // 캐시된 응답을 피하려고 매번 다른 쿼리를 붙인다
    expect(new Set(urls).size).toBeGreaterThan(1)
    expect(env.lines.join('\n')).toMatch(/경고: .*x-canary-proto가 없다/)
  })
  it('연결 전 조건이 안 맞으면 배포를 읽기도 전에 종료 코드 3', async () => {
    const cases: [string, () => ReturnType<typeof makeCtx>, RegExp][] = [
      ['배포 ID가 없다', () => makeCtx(), /distributionId/],
      ['KVS가 비었다', () => Object.assign(ctxWith(), { store: makeCtx({ channel: null }).store }), /stable이 없다/],
      ['stable 릴리스가 없다', () => Object.assign(ctxWith(), { storage: makeCtx({ releases: [] }).storage }), /업로드가 끝나지 않았다/],
      ['미러가 다르다', () => { const c = ctxWith(); c.storage.mirror = CANARY; return c }, /doctor --fix/], // prettier-ignore
    ]
    for (const [, make, pattern] of cases) {
      const fake = cfFor(dist())
      const env = makeEnv({ json: true })
      expect(await attachDistribution(env, make(), { cf: fake.cf })).toBe(3)
      expect(String(env.results[0]?.message)).toMatch(pattern)
      expect(fake.names()).toEqual([])
    }
  })
  it('함수가 게시돼 있지 않으면 --prepare를 안내한다', async () => {
    const fake = cfFor(dist(), { DescribeFunctionCommand: notFound })
    const env = makeEnv({ json: true })
    expect(await attachDistribution(env, ctxWith(), { cf: fake.cf })).toBe(3)
    expect(String(env.results[0]?.message)).toContain('attach --prepare')
    expect(fake.names()).not.toContain('GetDistributionConfigCommand')
  })
})

describe('detach: 실행', () => {
  const config = resolveConfig({ provider: { ...resolveConfig().provider, distributionId: DIST } as never })
  it('우리 연결만 빼서 IfMatch로 보낸다', async () => {
    const fake = fakeCf({
      GetDistributionConfigCommand: () => ({
        ETag: 'E9',
        DistributionConfig: dist({}, { FunctionAssociations: fa(['viewer-request', REQ], ['viewer-response', OTHER]) }),
      }),
      UpdateDistributionCommand: () => ({}),
    })
    const env = makeEnv({ json: true, flags: { 'no-wait': true } })
    expect(await detachDistribution(env, config, { cf: fake.cf })).toBe(0)
    const update = fake.of('UpdateDistributionCommand')[0]?.input
    expect(update).toMatchObject({ Id: DIST, IfMatch: 'E9' })
    expect(update?.DistributionConfig.DefaultCacheBehavior.FunctionAssociations).toEqual(fa(['viewer-response', OTHER]))
  })
  it('연결돼 있지 않으면 바꾸지 않는다', async () => {
    const fake = fakeCf({ GetDistributionConfigCommand: () => ({ ETag: 'E9', DistributionConfig: dist({}, { FunctionAssociations: fa(['viewer-request', OTHER]) }) }) })
    const env = makeEnv({ json: true })
    expect(await detachDistribution(env, config, { cf: fake.cf })).toBe(0)
    expect(env.results[0]).toMatchObject({ changed: false })
    expect(fake.names()).toEqual(['GetDistributionConfigCommand'])
  })
  it('--restore는 저장한 설정을 지금의 ETag로 통째로 되돌린다', async () => {
    const saved = dist({ DefaultRootObject: 'index.html' })
    const env = makeEnv({ json: true, flags: { restore: 'backup.json', 'no-wait': true } })
    writeFileSync(join(env.cwd, 'backup.json'), JSON.stringify({ distributionId: DIST, etag: 'OLD', config: saved }))
    const fake = fakeCf({
      GetDistributionConfigCommand: () => ({ ETag: 'NOW', DistributionConfig: dist({}, { FunctionAssociations: fa(['viewer-request', REQ]) }) }),
      UpdateDistributionCommand: () => ({}),
    })
    expect(await detachDistribution(env, config, { cf: fake.cf })).toBe(0)
    expect(fake.of('UpdateDistributionCommand')[0]?.input).toEqual({ Id: DIST, IfMatch: 'NOW', DistributionConfig: saved })
    expect(env.questions[0]).toContain('사라진다')
  })
  it('다른 배포의 백업은 거절한다', async () => {
    const env = makeEnv({ json: true, flags: { restore: 'backup.json' } })
    writeFileSync(join(env.cwd, 'backup.json'), JSON.stringify({ distributionId: 'EOTHER', config: dist() }))
    expect(await detachDistribution(env, config, { cf: fakeCf({}).cf })).toBe(3)
  })
})

describe('attach --prepare', () => {
  const configSource = (kvsArn: string) => `export default {
  app: 'shop',
  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'shop-releases',
    kvsArn: '${kvsArn}',
  },
  build: { command: 'true', outDir: 'dist' },
}
`
  function setup(kvsArn: string, flags: CliEnv['flags'] = {}, dryRun = false, answer = true) {
    const env = makeEnv({ json: true, flags, dryRun, answer })
    writeFileSync(join(env.cwd, 'kkanari.config.ts'), configSource(kvsArn))
    return env
  }

  it('KVS와 함수를 만들어 게시하고 설정 파일에 KVS ARN을 적는다', async () => {
    const env = setup('')
    let describes = 0
    const fake = fakeCf({
      DescribeKeyValueStoreCommand: () => {
        if (describes++ === 0) throw Object.assign(new Error('없다'), { name: 'EntityNotFound' })
        return { KeyValueStore: { ARN: KVS, Status: describes < 3 ? 'PROVISIONING' : 'READY' } }
      },
      CreateKeyValueStoreCommand: () => ({ KeyValueStore: { ARN: KVS, Status: 'PROVISIONING' } }),
      DescribeFunctionCommand: notFound,
      CreateFunctionCommand: (input) => ({ ...describeFn(input), ETag: `ETAG-${input.Name}` }),
      PublishFunctionCommand: () => ({}),
    })
    expect(await prepareEdge(env, { cf: fake.cf, sleep: async () => {} })).toBe(0)
    expect(fake.of('CreateKeyValueStoreCommand')[0]?.input.Name).toBe('shop-canary')
    const created = fake.of('CreateFunctionCommand')
    expect(created.map((c) => c.input.Name)).toEqual(['shop-canary-viewer-request', 'shop-canary-viewer-response'])
    expect(created[0]?.input.FunctionConfig).toMatchObject({
      Runtime: 'cloudfront-js-2.0',
      KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: KVS }] },
    })
    expect(created[1]?.input.FunctionConfig.KeyValueStoreAssociations).toBeUndefined()
    expect(fake.of('PublishFunctionCommand').map((c) => c.input)).toEqual([
      { Name: 'shop-canary-viewer-request', IfMatch: 'ETAG-shop-canary-viewer-request' },
      { Name: 'shop-canary-viewer-response', IfMatch: 'ETAG-shop-canary-viewer-response' },
    ])
    // 두 함수의 옵션은 같고 비밀값은 32자 16진수다
    const options = created.map((c) => extractOptions(Buffer.from(c.input.FunctionCode).toString('utf8')))
    expect(options[0]?.secret).toMatch(/^[0-9a-f]{32}$/)
    expect(options[1]).toEqual(options[0])
    expect(options[0]).toMatchObject({ prefix: 'releases', key: 'state', cookie: '__cv' })
    expect(readFileSync(join(env.cwd, 'kkanari.config.ts'), 'utf8')).toContain(`kvsArn: '${KVS}',`)
    expect(env.results[0]).toMatchObject({ ok: true, kvsArn: KVS, written: true })
    expect(fake.names()).not.toContain('UpdateDistributionCommand')
  })
  it('다시 실행하면 함수를 갱신하되 비밀값은 그대로 쓴다', async () => {
    const env = setup(KVS)
    // 옵션 하나(routing)가 달라 갱신이 필요한 상황
    const oldCode = buildFunctionCode('viewer-request', toEdgeOptions(resolveConfig({ routing: { mode: 'static' } }), 'keep-this-secret'))
    const fake = fakeCf({
      DescribeFunctionCommand: (input) => (input.Name.endsWith('request') ? describeFn(input) : notFound()),
      GetFunctionCommand: () => ({ FunctionCode: new TextEncoder().encode(oldCode) }),
      UpdateFunctionCommand: (input) => ({ ...describeFn(input), ETag: 'AFTER-UPDATE' }),
      CreateFunctionCommand: (input) => ({ ...describeFn(input), ETag: 'AFTER-CREATE' }),
      PublishFunctionCommand: () => ({}),
    })
    expect(await prepareEdge(env, { cf: fake.cf })).toBe(0)
    const update = fake.of('UpdateFunctionCommand')[0]?.input
    expect(update).toMatchObject({ Name: 'shop-canary-viewer-request', IfMatch: 'FN-ETAG' })
    const codes = [update?.FunctionCode, fake.of('CreateFunctionCommand')[0]?.input.FunctionCode]
    for (const code of codes) expect(extractOptions(Buffer.from(code).toString('utf8'))?.secret).toBe('keep-this-secret')
    expect(fake.of('PublishFunctionCommand').map((c) => c.input.IfMatch)).toEqual(['AFTER-UPDATE', 'AFTER-CREATE'])
    // 설정에 KVS가 이미 있으면 새로 만들지 않고 파일도 그대로 둔다
    expect(fake.names()).not.toContain('CreateKeyValueStoreCommand')
    expect(env.results[0]).toMatchObject({ kvsArn: KVS, written: false })
  })
  it('바뀌는 옵션을 보여 주고 확인을 받는다. 거절하면 바꾸지 않는다', async () => {
    const oldCode = buildFunctionCode('viewer-request', toEdgeOptions(resolveConfig({ routing: { mode: 'static' } }), 's3cr3t'))
    const handlers = {
      DescribeFunctionCommand: (input: any) => (input.Name.endsWith('request') ? describeFn(input) : notFound()),
      GetFunctionCommand: () => ({ FunctionCode: new TextEncoder().encode(oldCode) }),
      UpdateFunctionCommand: (input: any) => ({ ...describeFn(input), ETag: 'U' }),
      CreateFunctionCommand: (input: any) => ({ ...describeFn(input), ETag: 'C' }),
      PublishFunctionCommand: () => ({}),
    }
    const declined = setup(KVS, {}, false, false)
    const fake = fakeCf(handlers)
    expect(await prepareEdge(declined, { cf: fake.cf })).toBe(1)
    expect(declined.lines.join('\n')).toContain('운영 트래픽에 반영된다')
    expect(declined.lines.join('\n')).toContain('routing "static" → "spa"')
    expect(fake.names()).not.toContain('UpdateFunctionCommand')
    expect(fake.names()).not.toContain('PublishFunctionCommand')
  })
  it('코드가 같으면 갱신도 게시도 하지 않는다', async () => {
    const env = setup(KVS)
    const same = (kind: 'viewer-request' | 'viewer-response') => buildFunctionCode(kind, toEdgeOptions(resolveConfig(), 'same-secret'))
    const fake = fakeCf({
      DescribeFunctionCommand: (input) => describeFn(input),
      GetFunctionCommand: (input) => ({ FunctionCode: new TextEncoder().encode(same(input.Name.endsWith('request') ? 'viewer-request' : 'viewer-response')) }),
    })
    expect(await prepareEdge(env, { cf: fake.cf })).toBe(0)
    expect(fake.names()).not.toContain('UpdateFunctionCommand')
    expect(fake.names()).not.toContain('PublishFunctionCommand')
    expect(env.questions).toEqual([])
  })
  it('kvsArn 말고 다른 것이 틀린 설정은 통과시키지 않는다', async () => {
    const env = setup('')
    writeFileSync(join(env.cwd, 'kkanari.config.ts'), configSource('').replace("bucket: 'shop-releases',", ''))
    await expect(prepareEdge(env, { cf: fakeCf({}).cf })).rejects.toThrow(/provider\.bucket/)
  })
  it('--dry-run이면 만들지 않는다', async () => {
    const env = setup('', {}, true)
    const fake = fakeCf({ DescribeKeyValueStoreCommand: () => { throw Object.assign(new Error('없다'), { name: 'EntityNotFound' }) } }) // prettier-ignore
    expect(await prepareEdge(env, { cf: fake.cf })).toBe(0)
    expect(fake.names()).toEqual(['DescribeKeyValueStoreCommand'])
    expect(readFileSync(join(env.cwd, 'kkanari.config.ts'), 'utf8')).toContain("kvsArn: '',")
  })
})

// ───────────────────────── doctor ─────────────────────────

/** 진행 상태와 배포 기록을 CloudFront에 거부하는 버킷 정책 (init 템플릿과 같은 모양) */
const GOOD_POLICY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
    { Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject', Resource: 'arn:aws:s3:::shop-releases/releases/*' },
    {
      Effect: 'Deny',
      Principal: { Service: 'cloudfront.amazonaws.com' },
      Action: 's3:GetObject',
      Resource: ['arn:aws:s3:::shop-releases/releases/_canary/*', 'arn:aws:s3:::shop-releases/releases/*/_release.json'],
    },
  ],
})
const goodPolicy = { send: async () => ({ Policy: GOOD_POLICY }) }

describe('doctor: 배포의 오리진과 다른 동작', () => {
  const inspect = (dc: DistributionConfigLike, bucket = 'shop-releases') =>
    inspectDistribution({ distributionConfig: dc, expected: defaultEdgeOptions('s'), ours: {}, preflight: true, bucket })
  const find = (fs: ReturnType<typeof inspect>, id: string) => fs.find((f) => f.id === id)

  it('오리진 버킷이 설정과 다르면 실패', () => {
    expect(find(inspect(dist()), 'dist.origin-bucket')?.level).toBe('ok')
    const other = dist({ Origins: { Items: [{ Id: 's3', DomainName: 'other.s3.amazonaws.com', OriginPath: '' }] } })
    expect(find(inspect(other), 'dist.origin-bucket')).toMatchObject({ level: 'fail' })
  })
  it('*.png, *.woff2 같은 동작이 릴리스 자산을 다른 오리진으로 가져가면 경고 (샘플 3개로는 못 잡던 것)', () => {
    const withBehaviors = (patterns: string[]) =>
      dist({
        Origins: { Items: [{ Id: 's3', DomainName: 'shop-releases.s3.amazonaws.com', OriginPath: '' }, { Id: 'img', DomainName: 'img.example.com' }] },
        CacheBehaviors: { Quantity: patterns.length, Items: patterns.map((PathPattern) => ({ PathPattern, TargetOriginId: 'img' })) },
      })
    expect(find(inspect(withBehaviors(['*.png'])), 'dist.behaviors.prefix')?.message).toContain('*.png')
    expect(find(inspect(withBehaviors(['*.woff2'])), 'dist.behaviors.prefix')?.level).toBe('warn')
    expect(find(inspect(withBehaviors(['/api/*'])), 'dist.behaviors.prefix')).toBeUndefined()
    expect(releaseAssetSamples('releases').length).toBeGreaterThan(50)
  })
  it('루트 파일을 받는 동작은 엣지 함수를 거치지 않으므로 경고 (같은 오리진이어도)', () => {
    const dc = dist({ CacheBehaviors: { Quantity: 1, Items: [{ PathPattern: '*.ico', TargetOriginId: 's3' }] } })
    expect(find(inspect(dc), 'dist.behaviors.root')?.message).toContain('/favicon.ico')
    const api = dist({ CacheBehaviors: { Quantity: 1, Items: [{ PathPattern: '/api/*', TargetOriginId: 's3' }] } })
    expect(find(inspect(api), 'dist.behaviors.root')).toBeUndefined()
  })
})

describe('doctor: 워크플로의 알림 환경변수', () => {
  const wf = (env: string) => `jobs:\n  t:\n    steps:\n      - run: npx kkanari tick\n${env}`
  it('notify를 설정했는데 워크플로가 넘기지 않으면 경고한다', () => {
    const files = [
      { path: '.github/workflows/kkanari-tick.yml', content: wf('') },
      { path: '.github/workflows/kkanari-deploy.yml', content: wf('        env:\n          SLACK_WEBHOOK_URL: ${{ secrets.SLACK_WEBHOOK_URL }}\n') },
      { path: '.github/workflows/ci.yml', content: 'run: npm test' },
    ]
    const found = checkWorkflowNotifyEnv(files, ['SLACK_WEBHOOK_URL'])
    expect(found.map((f) => f.message)).toEqual([expect.stringContaining('kkanari-tick.yml')])
    expect(checkWorkflowNotifyEnv(files, [])).toEqual([])
  })
})

describe('doctor: 지표 연결 (외부 검토 18번)', () => {
  it('stable 표본이 0이면 연결이 틀렸다고 경고한다', () => {
    expect(judgeMetrics({ samples: 0, errored: 0, issueIds: [] }, { stable: 'a1b2c3d', provider: 'sentry' })[0]).toMatchObject({ level: 'warn' })
    expect(judgeMetrics({ samples: 1200, errored: 3, issueIds: [] }, { stable: 'a1b2c3d', provider: 'sentry' })[0]).toMatchObject({ level: 'ok' })
    expect(judgeMetrics(new Error('Sentry 401'), { stable: 'a1b2c3d', provider: 'sentry' })[0]!.message).toContain('Sentry 401')
  })
})

describe('doctor: 버킷 정책', () => {
  const o = { bucket: 'shop-releases', prefix: 'releases' }
  it('이중 차단이 있으면 정상', () => {
    expect(inspectBucketPolicy(GOOD_POLICY, o)).toMatchObject([{ id: 'bucket.policy', level: 'ok' }])
  })
  it('정책이 없거나 Deny가 빠지면 경고한다', () => {
    expect(inspectBucketPolicy(null, o)[0]).toMatchObject({ level: 'warn' })
    const allowOnly = JSON.stringify({ Statement: [JSON.parse(GOOD_POLICY).Statement[0]] })
    const r = inspectBucketPolicy(allowOnly, o)[0]!
    expect(r.level).toBe('warn')
    expect(r.message).toContain('/releases/_canary/*')
    expect(r.message).toContain('/releases/*/_release.json')
    // 다른 버킷이나 Allow인 규칙은 세지 않는다
    const wrong = JSON.stringify({ Statement: [{ ...JSON.parse(GOOD_POLICY).Statement[1], Resource: 'arn:aws:s3:::other/releases/_canary/*' }] })
    expect(inspectBucketPolicy(wrong, o)[0]!.level).toBe('warn')
  })
  it('모든 주체 거부, s3:*도 인정하고, 읽지 못하면 그렇다고 말한다', () => {
    const broad = JSON.stringify({ Statement: { Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: ['arn:aws:s3:::shop-releases/releases/_canary/*', 'arn:aws:s3:::shop-releases/releases/*/_release.json'] } })
    expect(inspectBucketPolicy(broad, o)[0]!.level).toBe('ok')
    expect(inspectBucketPolicy(new Error('AccessDenied'), o)[0]!.message).toContain('확인하지 못했다')
  })
})

describe('doctor: 설정과 상태', () => {
  it('모두 맞으면 실패도 경고도 없다', async () => {
    const findings = await checkState(makeCtx())
    expect(findings.filter((f) => f.level !== 'ok')).toEqual([])
    expect(findings.map((f) => f.id)).toEqual(['state.kvs', `state.release.${STABLE}`, 'state.mirror', 'state.drift'])
  })
  it('KVS가 비어 있으면 첫 배포 전이라고 경고한다', async () => {
    const findings = await checkState(makeCtx({ channel: null }))
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ id: 'state.kvs', level: 'warn' })
    expect(findings[0]?.message).toContain('첫 배포 전')
  })
  it('KVS 값이 손상됐거나 지워졌으면(미러가 있음) 실패로 알리고 복구 명령을 준다', async () => {
    const lost = makeCtx({ channel: null })
    lost.storage.mirror = STABLE
    const a = await checkState(lost)
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ id: 'state.kvs', level: 'fail' })
    expect(a[0]?.fix).toContain(`kkanari promote ${STABLE}`)

    const corrupt = makeCtx({ channel: null })
    corrupt.store.raw = 'not json'
    const b = await checkState(corrupt)
    expect(b[0]).toMatchObject({ id: 'state.kvs', level: 'fail' })
    expect(b[0]?.message).toContain('읽을 수 없다')
  })
  it('미완성 릴리스를 찾는다: stable·canary는 실패, 미리 보기는 경고', async () => {
    const ctx = makeCtx({ channel: { stable: STABLE, canary: CANARY, weight: 5, salt: CANARY, previews: ['f0f0f0f'] }, releases: [STABLE] })
    const findings = await checkState(ctx)
    expect(level(findings, `state.release.${STABLE}`)).toBe('ok')
    expect(level(findings, `state.release.${CANARY}`)).toBe('fail')
    expect(level(findings, 'state.release.f0f0f0f')).toBe('warn')
  })
  it('미러가 다르면 실패로 알리고 --fix면 맞춘다', async () => {
    const ctx = makeCtx()
    ctx.storage.mirror = CANARY
    expect(level(await checkState(ctx), 'state.mirror')).toBe('fail')
    expect(ctx.storage.mirror).toBe(CANARY) // --fix 없이는 바꾸지 않는다
    const fixed = await checkState(ctx, { fix: true })
    expect(fixed.find((f) => f.id === 'state.mirror')).toMatchObject({ level: 'ok' })
    expect(ctx.storage.mirror).toBe(STABLE)
  })
  it('진행 상태가 KVS와 어긋나면 경고하고 --fix면 KVS에 맞춰 쓴다', async () => {
    const ctx = makeCtx({ channel: { ...idle, canary: CANARY, weight: 5 } })
    const drift = (await checkState(ctx)).find((f) => f.id === 'state.drift')
    expect(drift).toMatchObject({ level: 'warn' })
    expect(drift?.message).toContain(CANARY)
    expect(ctx.storage.rollout).toBeNull()
    expect(level(await checkState(ctx, { fix: true }), 'state.drift')).toBe('ok')
    expect(ctx.storage.rollout).toMatchObject({ canary: CANARY, phase: 'progressing', step: null })
    expect(ctx.store.writes).toBe(0) // KVS는 건드리지 않는다
  })
  it('--fix와 --dry-run을 함께 주면 바꾸지 않는다', async () => {
    const ctx = makeCtx()
    ctx.storage.mirror = null
    expect(level(await checkState(ctx, { fix: true, dryRun: true }), 'state.mirror')).toBe('fail')
    expect(ctx.storage.mirror).toBeNull()
  })
})

describe('doctor: 배포', () => {
  const expected = toEdgeOptions(resolveConfig(), '')
  const codeOf = (kind: 'viewer-request' | 'viewer-response', patch: Partial<typeof expected> = {}) =>
    buildFunctionCode(kind, { ...expected, secret: 'deployed-secret', ...patch })
  const attached = { FunctionAssociations: fa(['viewer-request', REQ], ['viewer-response', RES]) }
  const inspect = (patch: Partial<InspectInput>) =>
    inspectDistribution({ distributionConfig: dist(), expected, ours: {}, preflight: false, ...patch })
  const healthy = (patch: Partial<InspectInput> = {}, dc: DistributionConfigLike = dist({}, attached)) =>
    inspect({
      distributionConfig: dc,
      requestFunction: { arn: REQ, code: codeOf('viewer-request'), stage: 'LIVE' },
      responseFunction: { arn: RES, code: codeOf('viewer-response'), stage: 'LIVE' },
      ...patch,
    })

  it('연결돼 있고 옵션이 같으면 모두 정상이다 (secret은 비교하지 않는다)', () => {
    const findings = healthy()
    expect(findings.filter((f) => f.level !== 'ok')).toEqual([])
    expect(findings.map((f) => f.id)).toEqual(
      expect.arrayContaining(['dist.viewer-request', 'dist.viewer-response', 'function.viewer-request.options', 'function.viewer-response.options']),
    )
  })
  it('연결이 없으면 실패, --preflight에서는 아직 연결 전으로 본다', () => {
    expect(level(inspect({}), 'dist.viewer-request')).toBe('fail')
    const pre = inspect({ preflight: true })
    expect(pre.find((f) => f.id === 'dist.viewer-response')).toMatchObject({ level: 'ok' })
    expect(pre.find((f) => f.id === 'dist.viewer-response')?.message).toContain('아직 연결 전')
  })
  it('다른 함수가 붙어 있으면 합치라고 알린다', () => {
    const dc = dist({}, { FunctionAssociations: fa(['viewer-request', OTHER]) })
    const f = inspect({ distributionConfig: dc, preflight: true, requestFunction: { arn: OTHER, code: 'function handler(e){return e.request}', stage: 'LIVE' } })
    expect(f.find((x) => x.id === 'dist.viewer-request')).toMatchObject({ level: 'fail' })
    expect(f.find((x) => x.id === 'dist.viewer-request')?.fix).toContain('docs/adoption.md')
  })
  it('코드를 읽지 못해도 attach가 만든 ARN이면 우리 함수로 본다', () => {
    const f = inspect({ distributionConfig: dist({}, attached), ours: ARNS })
    expect(level(f, 'dist.viewer-request')).toBe('ok')
    expect(level(f, 'dist.viewer-response')).toBe('ok')
  })
  it('viewer 이벤트의 Lambda@Edge는 실패, origin-request는 경고다', () => {
    const lambdas = { LambdaFunctionAssociations: { Quantity: 2, Items: [{ EventType: 'viewer-request', LambdaFunctionARN: LAMBDA }, { EventType: 'origin-request', LambdaFunctionARN: LAMBDA }] } } // prettier-ignore
    const f = inspect({ distributionConfig: dist({}, lambdas), preflight: true })
    expect(level(f, 'dist.viewer-request')).toBe('fail')
    expect(level(f, 'dist.origin-request')).toBe('warn')
  })
  it('함수에 박힌 옵션이 설정과 다르면 다른 항목 이름을 알린다', () => {
    const f = healthy({ requestFunction: { arn: REQ, code: codeOf('viewer-request', { prefix: 'rel', cookie: '__x' }), stage: 'LIVE' } })
    const finding = f.find((x) => x.id === 'function.viewer-request.options')
    expect(finding).toMatchObject({ level: 'fail' })
    expect(finding?.message).toMatch(/prefix .*cookie/)
    expect(finding?.message).not.toContain('secret')
    expect(finding?.fix).toContain('IaC 모듈 변수와 kkanari.config.ts를 맞춘다')
    expect(level(f, 'function.viewer-response.options')).toBe('ok')
  })
  it('프로토콜 버전이 다르면 실패다', () => {
    const f = healthy({ responseFunction: { arn: RES, code: codeOf('viewer-response', { proto: 0 }), stage: 'LIVE' } })
    expect(f.find((x) => x.id === 'function.viewer-response.proto')).toMatchObject({ level: 'fail' })
  })
  it('함수 크기가 한도까지 200B도 안 남으면 경고한다', () => {
    const code = codeOf('viewer-request')
    const big = code + `\n//${'x'.repeat(10240 - Buffer.byteLength(code) - 150)}`
    const f = healthy({ requestFunction: { arn: REQ, code: big, stage: 'LIVE' } })
    expect(level(f, 'function.viewer-request.size')).toBe('warn')
    expect(level(healthy(), 'function.viewer-request.size')).toBeUndefined()
  })
  it('403/404를 루트 index.html로 돌리는 오류 응답을 경고한다', () => {
    const dc = dist({ CustomErrorResponses: { Items: [{ ErrorCode: 403, ResponsePagePath: '/index.html' }, { ErrorCode: 500, ResponsePagePath: '/index.html' }] } })
    const finding = healthy({}, { ...dc, DefaultCacheBehavior: dist({}, attached).DefaultCacheBehavior }).find((x) => x.id === 'dist.error-pages')
    expect(finding).toMatchObject({ level: 'warn' })
    expect(finding?.message).toContain('403 → /index.html')
    expect(finding?.message).not.toContain('500')
    expect(level(healthy(), 'dist.error-pages')).toBeUndefined()
  })
  it('static 모드에서는 stable 미러의 404.html을 권한다', () => {
    const staticExpected = { ...expected, routing: 'static' as const }
    const f = inspect({ expected: staticExpected, preflight: true })
    expect(f.find((x) => x.id === 'dist.error-pages.static')?.message).toContain('/releases/_stable/404.html')
  })
  it('오리진에 OriginPath가 있으면 경고한다', () => {
    const dc = dist({ Origins: { Items: [{ Id: 's3', DomainName: 'b.s3.amazonaws.com', OriginPath: '/site' }] } })
    expect(level(inspect({ distributionConfig: dc, preflight: true }), 'dist.origin-path')).toBe('warn')
  })
  it('캐시 키에 방문자 쿠키가 들어가면 경고한다', () => {
    const withPolicy = (CookieBehavior: string, Items: string[] = [], QueryStringBehavior = 'none') =>
      inspect({
        preflight: true,
        distributionConfig: dist({}, { CachePolicyId: 'policy-1' }),
        cachePolicy: { Name: 'custom', ParametersInCacheKeyAndForwardedToOrigin: { CookiesConfig: { CookieBehavior, Cookies: { Items } }, QueryStringsConfig: { QueryStringBehavior } } },
      })
    expect(level(withPolicy('none'), 'dist.cache-key')).toBe('ok')
    expect(level(withPolicy('all'), 'dist.cache-key')).toBe('warn')
    expect(level(withPolicy('whitelist', ['__cv']), 'dist.cache-key')).toBe('warn')
    expect(level(withPolicy('whitelist', ['session']), 'dist.cache-key')).toBe('ok')
    expect(level(withPolicy('allExcept', ['__cv']), 'dist.cache-key')).toBe('ok')
    expect(level(withPolicy('none', [], 'all'), 'dist.cache-key.query')).toBe('ok')
    expect(level(withPolicy('none'), 'dist.cache-key.query')).toBeUndefined()
  })
  it('옛 방식(ForwardedValues)으로 쿠키를 전달하면 경고한다', () => {
    const legacy = (Forward: string) => inspect({ preflight: true, distributionConfig: dist({}, { ForwardedValues: { QueryString: false, Cookies: { Forward } } }) })
    expect(level(legacy('all'), 'dist.cache-key')).toBe('warn')
    expect(level(legacy('none'), 'dist.cache-key')).toBe('ok')
  })
  it('다른 동작은 참고로 알리고, 릴리스 경로를 다른 오리진으로 가로채면 경고한다', () => {
    const others = (...items: { PathPattern: string; TargetOriginId: string }[]) =>
      inspect({ preflight: true, distributionConfig: dist({ CacheBehaviors: { Quantity: items.length, Items: items } }) })
    const api = others({ PathPattern: '/api/*', TargetOriginId: 'api' })
    expect(api.find((f) => f.id === 'dist.behaviors')?.message).toContain('/api/*')
    expect(level(api, 'dist.behaviors.prefix')).toBeUndefined()
    expect(level(others({ PathPattern: '*.js', TargetOriginId: 'api' }), 'dist.behaviors.prefix')).toBe('warn')
    expect(level(others({ PathPattern: 'releases/*', TargetOriginId: 'api' }), 'dist.behaviors.prefix')).toBe('warn')
    // 같은 S3 오리진으로 가면 괜찮다
    expect(level(others({ PathPattern: '/releases/*', TargetOriginId: 's3' }), 'dist.behaviors.prefix')).toBeUndefined()
  })
  it('기본 루트 객체는 참고로만 알린다', () => {
    expect(level(inspect({ preflight: true, distributionConfig: dist({ DefaultRootObject: 'index.html' }) }), 'dist.root-object')).toBe('ok')
  })
  it('경로 패턴은 *와 ?만 특별하다', () => {
    expect(matchPathPattern('/api/*', '/api/v1/users')).toBe(true)
    expect(matchPathPattern('*.j?', '/releases/a/main.js')).toBe(true)
    expect(matchPathPattern('/a.b', '/aXb')).toBe(false)
  })
})

describe('doctor: 저장소', () => {
  const scan = (files: Record<string, string>, prefix = 'releases') =>
    scanRepository(Object.entries(files).map(([path, content]) => ({ path, content })), { prefix })

  it('--exclude 없는 s3 sync --delete는 실패이고 고칠 옵션을 그대로 알려 준다', () => {
    const f = scan({ '.github/workflows/deploy.yml': 'steps:\n  - run: aws s3 sync dist s3://shop --delete\n' })
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ id: 'repo.sync-delete:.github/workflows/deploy.yml:2', level: 'fail' })
    expect(f[0]?.fix).toContain('--exclude "releases/*"')
  })
  it('접두어를 덮는 --exclude가 있으면 넘어간다', () => {
    const ok = [
      'aws s3 sync dist s3://shop --delete --exclude "releases/*"',
      "aws s3 sync dist s3://shop --exclude 'rel*' --delete",
      'aws s3 sync dist s3://shop --delete --exclude=releases/*',
    ]
    for (const line of ok) expect(scan({ '.gitlab-ci.yml': line }).map((x) => x.level)).toEqual(['ok'])
    // 다른 폴더만 빼면 여전히 실패다
    expect(level(scan({ '.gitlab-ci.yml': 'aws s3 sync dist s3://shop --delete --exclude "assets/*"' }), 'repo.sync-delete:.gitlab-ci.yml:1')).toBe('fail')
    // 설정의 prefix를 따른다
    expect(scan({ 'buildspec.yml': 'aws s3 sync dist s3://shop --delete --exclude "releases/*"' }, 'v').some((x) => x.level === 'fail')).toBe(true)
  })
  it('여러 줄로 나눈 명령과 package.json 스크립트도 본다', () => {
    const multi = scan({ Jenkinsfile: 'sh """\naws s3 sync dist s3://shop \\\n  --delete\n"""' })
    expect(multi.map((x) => x.id)).toEqual(['repo.sync-delete:Jenkinsfile:2'])
    const pkg = scan({ 'package.json': '{"scripts":{"deploy":"aws s3 sync dist s3://shop --delete --exclude \\"releases/*\\""}}' })
    expect(pkg.map((x) => x.level)).toEqual(['ok'])
    expect(scan({ 'apps/web/package.json': '{"scripts":{"deploy":"aws s3 sync dist s3://shop --delete"}}' })[0]?.level).toBe('fail')
  })
  it('--delete가 없거나 CI 파일이 아니면 보지 않는다', () => {
    expect(scan({ 'bitbucket-pipelines.yml': 'aws s3 sync dist s3://shop' }).map((x) => x.id)).toEqual(['repo'])
    expect(scan({ 'docs/old.md': 'aws s3 sync dist s3://shop --delete' }).map((x) => x.id)).toEqual(['repo'])
  })
  it('CloudFront 무효화 단계는 더 이상 필요 없다고 알린다', () => {
    const f = scan({ '.github/workflows/deploy.yaml': 'run: aws cloudfront create-invalidation --distribution-id E1 --paths "/*"' })
    expect(f.find((x) => x.id.startsWith('repo.invalidation'))).toMatchObject({ level: 'ok' })
    expect(f.find((x) => x.id.startsWith('repo.invalidation'))?.message).toContain('더 이상 필요 없다')
  })
  it('서비스 워커를 쓰는 흔적은 경고한다', () => {
    expect(level(scan({ 'src/main.ts': "navigator.serviceWorker.register('/sw.js')" }), 'repo.service-worker')).toBe('warn')
    expect(level(scan({ 'package.json': '{"devDependencies":{"vite-plugin-pwa":"^0.20.0"}}' }), 'repo.service-worker')).toBe('warn')
    expect(level(scan({ 'package.json': '{"dependencies":{"next-pwa":"5"}}' }), 'repo.service-worker')).toBe('warn')
    // src 밖의 파일이나 관계없는 소스는 보지 않는다
    expect(level(scan({ 'scripts/sw.ts': 'navigator.serviceWorker.register("/sw.js")', 'src/app.tsx': 'export const a = 1' }), 'repo.service-worker')).toBeUndefined()
  })
})

describe('doctor: 실측', () => {
  type Headers = Record<string, string>
  const response = (headers: Headers, status = 200) => ({
    status,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
      forEach: (cb: (value: string, key: string) => void) => Object.entries(headers).forEach(([k, v]) => cb(v, k)),
    },
  })
  const html = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-canary-proto': '1', via: '1.1 abc.cloudfront.net (CloudFront)', server: 'AmazonS3' }
  const tally = (patch: Partial<LiveTally>): LiveTally => ({
    total: 200, errors: 0, errorStatus: 0, proto: 200, channels: {}, html: 200, htmlCacheable: 0, foreignCdn: [], secondXCache: 'Hit from cloudfront', ...patch,
  }) // prettier-ignore

  it('요청마다 다른 16자 쿠키를 보내고 채널 헤더를 센다', async () => {
    const cookies: string[] = []
    let n = 0
    const fetchImpl: FetchLike = async (_url, init) => {
      cookies.push(init.headers.cookie as string)
      const first = cookies.indexOf(init.headers.cookie as string) === cookies.length - 1
      return response({ ...html, 'x-canary-channel': n++ % 4 === 0 ? 'canary' : 'stable', 'x-cache': first ? 'Miss from cloudfront' : 'Hit from cloudfront' })
    }
    const t = await sampleLive({ url: 'https://shop.example.com/', samples: 40, cookieName: '__cv', fetchImpl })
    expect(t).toMatchObject({ total: 40, errors: 0, proto: 40, channels: { canary: 10, stable: 30 }, html: 40, htmlCacheable: 0, foreignCdn: [] })
    expect(cookies).toHaveLength(41) // 마지막 하나는 같은 쿠키로 다시 보낸 것
    expect(new Set(cookies).size).toBe(40)
    expect(cookies.every((c) => /^__cv=[0-9a-f]{16}$/.test(c))).toBe(true)
    expect(t.secondXCache).toBe('Hit from cloudfront')
  })
  it('다른 CDN의 흔적과 캐시되는 HTML, 실패한 요청을 센다', async () => {
    let n = 0
    const fetchImpl: FetchLike = async () => {
      if (n++ === 0) throw new Error('ECONNRESET')
      return response({ 'content-type': 'text/html', 'cache-control': 'max-age=600', 'cf-ray': '8a1-ICN', server: 'cloudflare', via: '1.1 abc.cloudfront.net (CloudFront), 1.1 varnish', 'x-akamai-request-id': '1' }, 404)
    }
    const t = await sampleLive({ url: 'https://x/', samples: 5, cookieName: '__cv', fetchImpl, concurrency: 1 })
    expect(t).toMatchObject({ errors: 1, errorStatus: 4, proto: 0, html: 4, htmlCacheable: 4 })
    expect(t.foreignCdn).toEqual(['cf-ray (Cloudflare)', 'server: cloudflare', 'via: 1.1 varnish', 'x-akamai-request-id (Akamai)'])
  })
  it('허용 폭은 이항분포 99% 구간이다 (n=200, 25%면 약 ±8%p)', () => {
    expect(ratioTolerance(25, 200)).toBeCloseTo(0.0789, 3)
    expect(ratioTolerance(0, 200)).toBe(0)
  })
  it('비율이 허용 범위 안이면 정상, 벗어나면 실패다', () => {
    expect(level(judgeLive(tally({ channels: { stable: 150, canary: 50 } }), { weight: 25 }), 'live.ratio')).toBe('ok')
    expect(level(judgeLive(tally({ channels: { stable: 138, canary: 62 } }), { weight: 25 }), 'live.ratio')).toBe('ok') // 31%
    expect(level(judgeLive(tally({ channels: { stable: 130, canary: 70 } }), { weight: 25 }), 'live.ratio')).toBe('fail') // 35%
    expect(level(judgeLive(tally({ channels: { stable: 200 } }), { weight: 25 }), 'live.ratio')).toBe('fail')
    expect(level(judgeLive(tally({ channels: { stable: 200 } }), { weight: 0 }), 'live.ratio')).toBe('ok')
    expect(level(judgeLive(tally({ channels: { stable: 199, canary: 1 } }), { weight: 0 }), 'live.ratio')).toBe('fail')
  })
  it('대상 지정으로 정해진 응답은 비율에서 뺀다 (사내 IP에서 재면 전부 canary라 실패로 나왔다, 실측)', () => {
    const all = judgeLive(tally({ channels: {}, segmented: { internal: 200 } }), { weight: 0 })
    expect(all.find((x) => x.id === 'live.segment')).toMatchObject({ level: 'warn' })
    expect(all.find((x) => x.id === 'live.segment')?.message).toContain('internal')
    expect(all.find((x) => x.id === 'live.ratio')).toBeUndefined()
    expect(all.filter((x) => x.level === 'fail')).toEqual([])
    const some = judgeLive(tally({ channels: { stable: 150, canary: 50 }, segmented: { qa: 20 } }), { weight: 25 })
    expect(level(some, 'live.segment')).toBe('ok')
    expect(level(some, 'live.ratio')).toBe('ok')
  })
  it('채널 헤더가 하나도 없고 proto만 있으면 실측할 수 없다고 경고한다', () => {
    const f = judgeLive(tally({}), { weight: 25 })
    expect(f.find((x) => x.id === 'live.ratio')).toMatchObject({ level: 'warn' })
    expect(f.find((x) => x.id === 'live.ratio')?.message).toContain('이 환경에서는 응답 함수가 채널 헤더를 볼 수 없어 비율을 실측할 수 없다')
    expect(level(f, 'live.proto')).toBe('ok')
    expect(level(f, 'live.cache-control')).toBe('ok') // 나머지 검사는 그대로 한다
    expect(f.some((x) => x.level === 'fail')).toBe(false)
  })
  it('x-canary-proto가 없으면 응답 함수가 연결돼 있지 않다', () => {
    const f = judgeLive(tally({ proto: 0, errorStatus: 200 }), { weight: 25 })
    expect(f.find((x) => x.id === 'live.proto')).toMatchObject({ level: 'fail' })
    expect(f.find((x) => x.id === 'live.proto')?.message).toMatch(/응답 함수가 연결돼 있지 않다.*400 이상/)
    expect(level(f, 'live.ratio')).toBeUndefined()
  })
  it('캐시되는 HTML, 다른 CDN, fallback 채널은 경고한다', () => {
    const f = judgeLive(tally({ channels: { stable: 150, canary: 45, fallback: 5 }, htmlCacheable: 3, foreignCdn: ['cf-ray (Cloudflare)'] }), { weight: 25 })
    expect(level(f, 'live.cache-control')).toBe('warn')
    expect(level(f, 'live.outer-cdn')).toBe('warn')
    expect(level(f, 'live.fallback')).toBe('warn')
    expect(level(f, 'live.ratio')).toBe('ok')
  })
  it('다시 요청해도 캐시에서 나오지 않으면 참고로만 알린다', () => {
    const f = judgeLive(tally({ channels: { stable: 200 }, secondXCache: 'Miss from cloudfront' }), { weight: 0 })
    expect(f.find((x) => x.id === 'live.cache-hit')).toMatchObject({ level: 'ok' })
    expect(f.find((x) => x.id === 'live.cache-hit')?.message).toContain('참고')
  })
  it('모든 요청이 실패하면 그것만 알린다', () => {
    expect(judgeLive(tally({ errors: 200 }), { weight: 25 })).toMatchObject([{ id: 'live.reach', level: 'fail' }])
  })
})

describe('doctor: 명령', () => {
  it('발견 사항을 표시와 함께 한 줄씩, 고치는 법은 들여써서 보여 준다', () => {
    const text = formatFindings([
      { id: 'a', level: 'ok', message: '정상이다' },
      { id: 'b', level: 'warn', message: '경고다', fix: '이렇게 고친다' },
      { id: 'c', level: 'fail', message: '실패다' },
    ])
    expect(text).toBe('✓ 정상이다\n! 경고다\n    → 이렇게 고친다\n✗ 실패다')
  })
  it('--preflight는 설정 파일과 KVS 없이도 배포와 저장소를 본다', async () => {
    const env = makeEnv({ json: true, flags: { preflight: true, distribution: DIST } })
    writeFileSync(join(env.cwd, 'buildspec.yml'), 'aws s3 sync dist s3://shop --delete\n')
    const fake = fakeCf({ GetDistributionConfigCommand: () => ({ DistributionConfig: dist({ DefaultRootObject: 'index.html' }) }) })
    expect(await runDoctor(env, { s3: goodPolicy, cf: fake.cf })).toBe(1) // s3 sync --delete 때문에 실패
    const findings = env.results[0]?.findings as Finding[]
    expect(env.results[0]?.ok).toBe(false)
    expect(findings.filter((f) => f.level === 'fail').map((f) => f.id)).toEqual(['repo.sync-delete:buildspec.yml:1'])
    expect(level(findings, 'dist.viewer-request')).toBe('ok')
    expect(findings.some((f) => f.id.startsWith('state.'))).toBe(false)
    expect(readdirSync(env.cwd)).toEqual(['buildspec.yml']) // 아무것도 쓰지 않는다
  })
  it('--preflight에 배포 ID가 없으면 실패로 알린다', async () => {
    const env = makeEnv({ json: true, flags: { preflight: true } })
    expect(await runDoctor(env, { s3: goodPolicy })).toBe(1)
    expect(level(env.results[0]?.findings as Finding[], 'dist.read')).toBe('fail')
  })
  it('기본 실행은 상태·배포·저장소·실측을 모두 보고 실패가 없으면 종료 코드 0', async () => {
    const config = resolveConfig({ provider: { ...resolveConfig().provider, distributionId: DIST } as never })
    const ctx = makeCtx({ channel: { ...idle, canary: CANARY, weight: 25, salt: CANARY } })
    ctx.storage.rollout = { version: 1, canary: CANARY, phase: 'progressing', resumePhase: null, step: 1, startedAt: null, stepStartedAt: null, guardFailures: 0, previousStable: null, history: [] } // prettier-ignore
    const env = makeEnv({ json: true, config, flags: { live: 'https://shop.example.com/', samples: '40' } })
    env.createCtx = async () => ctx
    const expected = toEdgeOptions(config, 'x')
    const fake = fakeCf({
      GetDistributionConfigCommand: () => ({
        DistributionConfig: dist({}, { CachePolicyId: 'p1', FunctionAssociations: fa(['viewer-request', REQ], ['viewer-response', RES]) }),
      }),
      GetCachePolicyCommand: () => ({
        CachePolicy: { CachePolicyConfig: { Name: 'CachingOptimized', ParametersInCacheKeyAndForwardedToOrigin: { CookiesConfig: { CookieBehavior: 'none' } } } },
      }),
      DescribeFunctionCommand: describeFn,
      GetFunctionCommand: (input) => ({
        FunctionCode: new TextEncoder().encode(buildFunctionCode(input.Name.endsWith('request') ? 'viewer-request' : 'viewer-response', expected)),
      }),
    })
    let n = 0
    const fetchImpl: FetchLike = async () => ({
      status: 200,
      headers: new Headers({ 'content-type': 'text/html', 'cache-control': 'no-cache', 'x-canary-proto': '1', 'x-canary-channel': n++ % 4 === 0 ? 'canary' : 'stable', 'x-cache': 'Hit from cloudfront' }),
    })
    expect(await runDoctor(env, { s3: goodPolicy, cf: fake.cf, fetchImpl })).toBe(0)
    const findings = env.results[0]?.findings as Finding[]
    expect(findings.filter((f) => f.level !== 'ok')).toEqual([])
    for (const id of ['config', 'state.kvs', 'state.mirror', 'dist.viewer-request', 'function.viewer-request.options', 'dist.cache-key', 'repo', 'live.proto', 'live.ratio']) {
      expect(level(findings, id), id).toBe('ok')
    }
    expect(fake.of('GetFunctionCommand').every((c) => c.input.Stage === 'LIVE')).toBe(true)
  })
})
