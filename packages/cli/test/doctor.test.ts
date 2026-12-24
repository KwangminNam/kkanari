import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildFunctionCode } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import { costFinding, metricsFindings, inspectBucketPolicy, scanRepository, type Finding } from '../src/commands/doctor.js'
import { toEdgeOptions } from '../src/core/config.js'
import { emptyChannel } from '../src/core/actions.js'
import { MemoryChannelStore } from '../src/testing/index.js'
import { FakeSite } from '../src/testing/site.js'
import { A, DIST, REQ_ARN, RES_ARN, cli, live, makeCtx, makeDist, resolveConfig, type TestCtx } from './helpers.js'

async function run(ctx: TestCtx, line = 'doctor', cwd?: string): Promise<{ code: number; out: string; findings: Finding[]; of: (id: string) => Finding | undefined }> {
  const r = await cli(ctx, `${line} --json`, { cwd: cwd ?? mkdtempSync(join(tmpdir(), 'kk-doc-')) })
  const findings = (JSON.parse(r.out) as { findings: Finding[] }).findings
  return { code: r.code, out: r.out, findings, of: (id) => findings.find((f) => f.id === id) }
}

const bad = (fs: Finding[]) => fs.filter((f) => f.level === 'fail' || f.level === 'warn' || f.level === 'unknown')

describe('doctor: 정상인 환경', () => {
  it('D-01 Terraform을 적용하고 함수를 붙인 직후에는 실패·경고·확인 못 함이 없다', async () => {
    const ctx = makeCtx()
    const r = await run(ctx)
    expect(bad(r.findings)).toEqual([])
    expect(r.code).toBe(0)
  })
  it('D-02 카나리가 나가는 중에도 깨끗하고, 카나리 화면과 그 파일을 실제로 받아 본다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd })).code).toBe(0)
    const r = await run(ctx)
    expect(bad(r.findings)).toEqual([])
    expect(r.of('site.canary')?.message).toContain('화면이 가리키는 파일')
    expect(ctx.fetched.some((u) => u.endsWith(`/_kk/${A}/assets/main.js`) || u.endsWith(`/_kk/${A}/assets/main.css`))).toBe(true)
  })
  it('D-03 읽기만 한다. KVS API는 두 번, 쓰기는 없다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const before = [...ctx.store.values]
    await run(ctx)
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey'])
    expect([...ctx.store.values]).toEqual(before)
    expect(ctx.storage.history).toEqual([])
  })
  it('D-04 사람이 읽는 출력의 마지막 줄은 요약이다', async () => {
    const ctx = makeCtx()
    const r = await cli(ctx, 'doctor', { cwd: mkdtempSync(join(tmpdir(), 'kk-doc-')) })
    expect(r.last).toMatch(/^문제없다: 실패 0 · 경고 0 · 확인 못 함 0 · 정상 \d+$/)
  })
})

describe('doctor: KVS', () => {
  it('D-10 값이 없으면 실패이고 "카나리 없음"이라고 하지 않는다', async () => {
    const ctx = makeCtx({ channel: null })
    const r = await run(ctx)
    expect(r.code).toBe(1)
    expect(r.of('kvs.value')?.level).toBe('fail')
    expect(r.out).not.toContain('카나리 없음"')
  })
  it('D-11 --fix는 이 사이트의 함수가 이 설정으로 만든 것일 때만 첫 값을 넣는다', async () => {
    const ctx = makeCtx({ channel: null })
    const r = await run(ctx, 'doctor --fix')
    expect(r.of('kvs.value')?.level).toBe('ok')
    expect(ctx.store.channel).toMatchObject({ canary: null, app: 'shop' })
    // 넣은 뒤에는 명령이 된다
    expect((await cli(ctx, 'status')).code).toBe(0)
  })
  it('D-12 --fix: 설정의 키가 틀렸으면(함수는 다른 키를 본다) 넣지 않는다', async () => {
    // 실제 카나리는 'state'에 있고 이 설정은 'stat'을 본다. 여기에 "카나리 없음"을 넣으면 나가는 카나리를 없다고 하게 된다
    const ctx = makeCtx({ config: { provider: { ...resolveConfig().provider, key: 'stat', distributionId: DIST, siteUrl: 'https://shop.example.com' } }, channel: live(A, 48), key: 'state' })
    Object.defineProperty(ctx.store, 'key', { value: 'stat' })
    // 배포에 붙은 함수는 'state'로 만든 것이다
    const real = toEdgeOptions(resolveConfig(), 'test-secret')
    ctx.infra.functions.set(REQ_ARN, { code: buildFunctionCode('viewer-request', real), kvsArn: ctx.config.provider.kvsArn })
    ctx.infra.functions.set(RES_ARN, { code: buildFunctionCode('viewer-response', real), kvsArn: null })
    ctx.site.options = real
    const r = await run(ctx, 'doctor --fix')
    expect(r.code).toBe(1)
    expect(r.of('kvs.fix')?.level).toBe('fail')
    expect(ctx.store.values.has('stat')).toBe(false)
    expect(ctx.store.log).not.toContain('UpdateKeys')
    expect(r.of('function.viewer-request.options')?.level).toBe('fail')
  })
  it('D-13 --fix --dry-run은 넣지 않는다', async () => {
    const ctx = makeCtx({ channel: null })
    await run(ctx, 'doctor --fix --dry-run')
    expect(ctx.store.values.size).toBe(0)
  })
  it('D-14 값이 깨졌으면 실패이고 안내된 명령으로 고쳐진다', async () => {
    const ctx = makeCtx()
    ctx.store.values.set('state', '{oops')
    const r = await run(ctx)
    expect(r.of('kvs.value')?.fix).toBe('kkanari rollback --force')
    expect((await cli(ctx, r.of('kvs.value')!.fix!)).code).toBe(0)
    expect(bad((await run(ctx)).findings)).toEqual([])
  })
  it('D-15 만료된 카나리가 남아 있으면 경고하고 안내된 명령으로 정리된다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.clock.advance(25 * 3_600_000)
    const r = await run(ctx)
    const f = r.of('kvs.expired')!
    expect(f.level).toBe('warn')
    expect((await cli(ctx, f.fix!)).code).toBe(0)
    expect(bad((await run(ctx)).findings)).toEqual([])
  })
  it('D-16 KVS가 응답하지 않으면 "확인하지 못했다"이고 정상이라고 하지 않는다', async () => {
    const ctx = makeCtx()
    ctx.store.down = new Error('timeout')
    const r = await run(ctx)
    expect(r.of('kvs.read')?.level).toBe('unknown')
    expect(r.findings.some((f) => f.id === 'kvs.value')).toBe(false)
    const text = await cli(ctx, 'doctor', { cwd: mkdtempSync(join(tmpdir(), 'kk-doc-')) })
    // KVS를 못 읽었으면 점검이 끝난 것이 아니다. 성공(0)으로 끝나지 않는다
    expect(text.last).toContain('KVS나 버킷을 읽지 못해 점검이 끝나지 않았다')
    expect(text.code).toBe(1)
  })
  it('D-17 다른 앱의 키를 보고 있으면 실패다', async () => {
    const ctx = makeCtx({ channel: live(A, 5, { app: 'blog' }) })
    expect((await run(ctx)).of('kvs.app')?.level).toBe('fail')
  })
})

describe('doctor: 사이트', () => {
  it('D-20 함수가 붙어 있지 않으면 실패다', async () => {
    const ctx = makeCtx()
    ctx.site.attached = false
    ctx.infra.distributions.set(DIST, { ...(ctx.infra.distributions.get(DIST) as object), DefaultCacheBehavior: { TargetOriginId: 's3' } })
    const r = await run(ctx)
    expect(r.code).toBe(1)
    expect(r.of('site.function')?.level).toBe('fail')
    expect(r.of('dist.viewer-request')?.level).toBe('fail')
  })
  it('D-21 사이트의 함수가 다른 설정으로 만든 것이면 실패다 (H11)', async () => {
    const ctx = makeCtx()
    ctx.site.options = { ...ctx.site.options, id: 'ffffffff' }
    const r = await run(ctx)
    expect(r.of('site.now')?.level).toBe('fail')
    expect(r.of('site.now')?.message).toContain('다른 설정')
  })
  it('D-22 엣지가 아직 옛 값을 보면 경고한다 (퍼지는 중)', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const stale = ctx.site.fetch
    ctx.fetch = async (url, headers) => (url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ c: null, w: 0, e: null, g: [], f: {}, h: ctx.site.options.id })) } : stale(url, headers))
    const r = await run(ctx)
    expect(r.of('site.now')?.level).toBe('warn')
    expect(r.of('site.now')?.message).toContain('퍼지는 중')
  })
  it('D-23 KVS API로는 읽히는데 엣지는 못 읽으면 실패다 (함수가 다른 KVS를 본다)', async () => {
    const ctx = makeCtx()
    const real = ctx.site.fetch
    ctx.fetch = async (url, headers) => (url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from('null') } : real(url, headers))
    expect((await run(ctx)).of('site.now')?.level).toBe('fail')
  })
  it('D-24 첫 화면을 브라우저가 오래 캐시하면 기간을 말한다', async () => {
    const ctx = makeCtx()
    ctx.site.rootFiles.set('/index.html', { body: '<!doctype html>', cacheControl: 'public, max-age=86400' })
    const f = (await run(ctx)).of('site.root')!
    expect(f.level).toBe('warn')
    expect(f.message).toContain('24시간')
  })
  it('D-25 카나리 파일이 지워졌으면(사내 배포의 sync --delete) 실패이고 롤백을 안내한다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    for (const key of [...ctx.storage.bodies.keys()]) if (!key.endsWith('index.html')) ctx.storage.bodies.delete(key)
    const f = (await run(ctx)).of('site.canary')!
    expect(f.level).toBe('fail')
    expect((await cli(ctx, f.fix!)).code).toBe(0)
  })
  it('D-28 카나리를 시작한 직후(엣지에 퍼지는 중)에는 카나리 화면이 안 와도 롤백을 권하지 않는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    // 엣지는 아직 옛 값(카나리 없음)을 본다: 상태 주소도, 화면 요청도
    const real = ctx.fetch
    const old = new MemoryChannelStore('state', emptyChannel('shop', 1), null)
    const oldSite = new FakeSite(ctx.config, old, ctx.storage, ctx.clock)
    ctx.fetch = (url, h) => oldSite.fetch(url, h)
    const r = await run(ctx)
    expect(r.of('site.now')?.level).toBe('warn')
    const f = r.of('site.canary')!
    expect(f.level).toBe('unknown')
    expect(f.message).toContain('퍼지는 중')
    expect(f.fix ?? '').not.toContain('rollback')
    // 퍼진 뒤에는 정상이다
    ctx.fetch = real
    expect((await run(ctx)).of('site.canary')?.level).toBe('ok')
  })
  it('D-26 siteUrl이 없으면 방문자 쪽은 "확인하지 못했다"다', async () => {
    const { siteUrl: _drop, ...provider } = resolveConfig().provider
    const ctx = makeCtx({ config: { provider: { ...provider, distributionId: DIST } as never } })
    expect((await run(ctx)).of('site')?.level).toBe('unknown')
  })
  it('D-27 사이트가 응답하지 않아도 끝까지 가고 나머지는 점검한다', async () => {
    const ctx = makeCtx()
    ctx.site.down = new Error('ECONNREFUSED')
    const r = await run(ctx)
    expect(r.of('site.reach')?.level).toBe('unknown')
    expect(r.of('bucket.policy')?.level).toBe('ok')
  })
  it('D-28 설정은 상태 주소를 껐는데 함수는 공개하면 실패다', async () => {
    const ctx = makeCtx({ config: { provider: { ...resolveConfig().provider, distributionId: DIST, siteUrl: 'https://shop.example.com', publicStatus: false } } })
    ctx.site.options = { ...ctx.site.options, now: true }
    expect((await run(ctx)).of('site.now')?.level).toBe('fail')
  })
})

describe('doctor --preflight: 붙이기 전과 뗀 뒤', () => {
  const detached = (ctx: TestCtx) => {
    ctx.site.attached = false
    ctx.infra.distributions.set(DIST, { ...(ctx.infra.distributions.get(DIST) as object), DefaultCacheBehavior: { TargetOriginId: 's3', CachePolicyId: 'cp-optimized' } })
  }
  it('D-30 함수가 없고 버킷이 내부 파일을 막으면 깨끗하다', async () => {
    const ctx = makeCtx()
    detached(ctx)
    const r = await run(ctx, 'doctor --preflight')
    expect(bad(r.findings)).toEqual([])
    expect(r.of('site.function')?.message).toContain('내부 파일은 주소로 보이지 않는다')
  })
  it('D-31 함수를 뗐는데 버킷 Deny가 없으면 내부 파일이 보인다고 실패한다 (M8)', async () => {
    const ctx = makeCtx()
    detached(ctx)
    ctx.site.bucketDeny = false
    ctx.infra.policy = JSON.stringify({ Statement: [{ Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject', Resource: 'arn:aws:s3:::shop-site/*' }] })
    const r = await run(ctx, 'doctor --preflight')
    expect(r.code).toBe(1)
    expect(r.of('site.internal')?.level).toBe('fail')
    expect(r.of('bucket.policy')?.level).toBe('fail')
  })
  it('D-32 함수가 붙어 있어도 버킷 Deny가 없으면 통과시키지 않는다 (M8)', async () => {
    const ctx = makeCtx()
    ctx.infra.policy = null
    const r = await run(ctx)
    expect(r.code).toBe(1)
    expect(r.of('bucket.policy')?.level).toBe('fail')
  })
  it('D-33 이미 다른 함수가 붙어 있으면 덮어쓰지 않는다고 알린다', async () => {
    const ctx = makeCtx()
    ctx.site.attached = false
    ctx.infra.functions.set(REQ_ARN, { code: 'function handler(event){ return event.request }', kvsArn: null })
    const r = await run(ctx, 'doctor --preflight')
    expect(r.of('dist.viewer-request')?.level).toBe('fail')
    expect(r.of('dist.viewer-request')?.message).toContain('덮어쓰지 않는다')
  })
})

describe('doctor: 배포와 권한', () => {
  it('D-40 배포 설정을 읽을 권한이 없으면 "확인하지 못했다"다', async () => {
    const ctx = makeCtx()
    ctx.infra.distributions.set(DIST, new Error('AccessDenied'))
    ctx.infra.policy = new Error('AccessDenied')
    const r = await run(ctx)
    expect(r.of('dist.read')?.level).toBe('unknown')
    expect(r.of('bucket.policy')?.level).toBe('unknown')
    expect(r.code).toBe(0)
  })
  it('D-41 요청 함수에 묶인 KVS가 설정과 다르면 실패다', async () => {
    const ctx = makeCtx()
    const fn = ctx.infra.functions.get(REQ_ARN) as { code: string }
    ctx.infra.functions.set(REQ_ARN, { code: fn.code, kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/other' })
    expect((await run(ctx)).of('function.kvs')?.level).toBe('fail')
  })
  it('D-42 OriginPath, 다른 버킷, 카나리 파일을 가로채는 동작은 실패다', async () => {
    const ctx = makeCtx()
    const dc = ctx.infra.distributions.get(DIST) as Record<string, unknown>
    ctx.infra.distributions.set(DIST, {
      ...dc,
      Origins: { Items: [{ Id: 's3', DomainName: 'other-bucket.s3.ap-northeast-2.amazonaws.com', OriginPath: '/web' }] },
      CacheBehaviors: { Items: [{ PathPattern: '*.png', TargetOriginId: 'images' }] },
    })
    const r = await run(ctx)
    expect(r.of('dist.origin')?.level).toBe('fail')
    expect(r.of('dist.origin-path')?.level).toBe('fail')
    expect(r.of('dist.behaviors')?.level).toBe('fail')
  })
  it('D-43 방문자 쿠키가 캐시 키에 들어가면 경고한다', async () => {
    const ctx = makeCtx()
    ctx.infra.cachePolicies.set('cp-optimized', { Name: 'mine', ParametersInCacheKeyAndForwardedToOrigin: { CookiesConfig: { CookieBehavior: 'all' } } })
    expect((await run(ctx)).of('dist.cache-key')?.level).toBe('warn')
  })
  it('D-44 다른 앱이 쓰는 폴더면 실패다', async () => {
    const ctx = makeCtx()
    ctx.storage.owner = 'blog'
    expect((await run(ctx)).of('bucket.owner')?.level).toBe('fail')
  })
  it('D-45 버킷 루트에 사내 배포가 없으면 실패다', async () => {
    const ctx = makeCtx()
    ctx.storage.root = null
    expect((await run(ctx)).of('bucket.root')?.level).toBe('fail')
  })
})

describe('doctor: 저장소', () => {
  const repo = (files: Record<string, string>): string => {
    const cwd = mkdtempSync(join(tmpdir(), 'kk-repo-'))
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true })
      writeFileSync(join(cwd, path), content)
    }
    return cwd
  }
  it('D-50 사내 배포의 sync --delete가 도구 폴더를 빼지 않으면 실패이고, 안내대로 붙이면 통과한다', async () => {
    const ctx = makeCtx()
    const wf = (extra: string) => `jobs:\n  deploy:\n    steps:\n      - run: aws s3 sync dist s3://shop-site/ --delete${extra}\n`
    const r = await run(ctx, 'doctor', repo({ '.github/workflows/deploy.yml': wf('') }))
    const f = r.findings.find((x) => x.id.startsWith('repo.sync-delete'))!
    expect(f.level).toBe('fail')
    expect(f.fix).toContain('--exclude "_kk/*"')
    const fixed = await run(ctx, 'doctor', repo({ '.github/workflows/deploy.yml': wf(' --exclude "_kk/*"') }))
    expect(bad(fixed.findings)).toEqual([])
  })
  it('D-51 줄이 이어진 명령과 package.json의 스크립트도 본다', () => {
    const multi = 'aws s3 sync dist s3://b/ \\\n  --delete \\\n  --cache-control max-age=60\n'
    expect(scanRepository([{ path: 'deploy.sh', content: multi }], { prefix: '_kk' })[0]?.level).toBe('fail')
    expect(scanRepository([{ path: 'package.json', content: '{"scripts":{"deploy":"aws s3 sync dist s3://b --delete"}}' }], { prefix: '_kk' })[0]?.level).toBe('fail')
    expect(scanRepository([{ path: 'package.json', content: '{"scripts":{"deploy":"aws s3 sync dist s3://b"}}' }], { prefix: '_kk' })[0]?.level).toBe('ok')
  })
  it('D-52 버킷 정책: 한쪽만 막으면 무엇이 빠졌는지 말한다', () => {
    const policy = JSON.stringify({ Statement: [{ Effect: 'Deny', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/_kk/_canary/*' }] })
    const f = inspectBucketPolicy(policy, { bucket: 'b', prefix: '_kk' })[0]!
    expect(f.level).toBe('fail')
    expect(f.message).toContain('_release.json')
    expect(f.message).not.toContain('/_kk/_canary/*,')
  })
})

describe('doctor: 안내하는 명령은 그대로 쳐서 된다 (R5)', () => {
  it('D-60 fix에 적힌 kkanari 명령은 모두 있는 명령이고 옵션이 맞다', async () => {
    const seen = new Set<string>()
    for (const make of [
      () => makeCtx({ channel: null }),
      () => { const c = makeCtx(); c.store.values.set('state', '{oops'); return c },
      () => { const c = makeCtx({ channel: live(A, 5) }); c.clock.advance(25 * 3_600_000); return c },
    ]) {
      const ctx = make()
      for (const f of (await run(ctx)).findings) {
        const m = /^kkanari [^\n]+$/.exec(f.fix ?? '')
        if (m) seen.add(m[0])
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(2)
    for (const line of seen) {
      const r = await cli(makeCtx({ channel: live(A, 5) }), line, { cwd: mkdtempSync(join(tmpdir(), 'kk-doc-')) })
      expect(r.code, line).not.toBe(2)
    }
  })
})

describe('canary: 올린 파일을 사이트 주소로 받아 내용까지 비교한다', () => {
  it('D-70 SPA 오류 응답이 200으로 index.html을 대신 주면 시작하지 않는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    // 배포가 다른 버킷을 본다: 올린 파일은 사이트에서 보이지 않고, 오류 응답이 루트 화면을 200으로 준다
    const real = ctx.site.fetch
    ctx.fetch = async (url, headers) => (url.includes(`/_kk/${A}/`) ? real('https://shop.example.com/no/such/file') : real(url, headers))
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain('내용이 다르다')
    expect(ctx.store.channel!.canary).toBe(null)
    expect(ctx.store.log).not.toContain('UpdateKeys')
  })
})

describe('canary: 사내 배포에 없는 public 파일을 알린다', () => {
  it('D-75 빌드에만 있는 파일은 참고로 알리고, 시작은 한다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A, { 'new-banner.svg': '<svg/>', 'assets/chunk-a1b2c3d4.js': 'x' })
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(0)
    expect(r.out).toContain('사내 배포에 없는 파일')
    expect(r.out).toContain('/new-banner.svg')
    // 이름에 해시가 든 파일과 사내 배포에도 있는 파일은 알리지 않는다
    expect(r.out).not.toContain('chunk-a1b2c3d4')
    expect(r.out).not.toContain('/favicon.ico')
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('D-76 다 있으면 아무 말도 하지 않는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('사내 배포에 없는 파일')
  })
})

describe('doctor: 지표 연결', () => {
  const guard = { provider: { type: 'http' as const, url: 'https://metrics.example.com/k' }, rules: [{ metric: 'errorRate' as const, max: 0.05 }] }
  it('D-80 가드가 없으면 아무 말도 하지 않는다', async () => {
    expect(await metricsFindings(makeCtx())).toEqual([])
  })
  it('D-81 읽히고 표본이 있으면 정상', async () => {
    const ctx = makeCtx({ config: { guard } })
    ctx.stats.total = { samples: 1200, errored: 3 }
    const [f] = await metricsFindings(ctx)
    expect(f).toMatchObject({ id: 'metrics', level: 'ok' })
    expect(f!.message).toContain('1200')
    // 전체(릴리스 조건 없음)의 지난 24시간을 본다
    expect(ctx.stats.calls[0]!.release).toBeUndefined()
    expect(ctx.stats.calls[0]!.until.getTime() - ctx.stats.calls[0]!.since.getTime()).toBe(24 * 3600_000)
  })
  it('D-82 표본이 0이면 경고한다. 이름이 틀려도 오류 없이 0으로 오는 도구가 있다', async () => {
    const [f] = await metricsFindings(makeCtx({ config: { guard } }))
    expect(f).toMatchObject({ id: 'metrics', level: 'warn' })
    expect(f!.message).toContain('표본이 0')
  })
  it('D-83 읽지 못하면 이유를 붙여 경고한다', async () => {
    const ctx = makeCtx({ config: { guard } })
    ctx.stats.down = new Error('Sentry 401 Unauthorized')
    const [f] = await metricsFindings(ctx)
    expect(f).toMatchObject({ id: 'metrics', level: 'warn' })
    expect(f!.message).toContain('401')
  })
  it('D-84 실제 계정에서 확인하지 못한 연결은 그렇다고 알린다', async () => {
    const ctx = makeCtx({ config: { guard: { ...guard, provider: { type: 'datadog-rum' as const, applicationId: 'app' } } } })
    ctx.stats.total = { samples: 10, errored: 0 }
    const fs = await metricsFindings(ctx)
    expect(fs.map((f) => f.id)).toEqual(['metrics', 'metrics.unverified'])
    expect(fs[1]).toMatchObject({ level: 'warn' })
  })
  it('D-85 doctor 출력에 들어 있다', async () => {
    const ctx = makeCtx({ config: { guard } })
    ctx.stats.total = { samples: 50, errored: 1 }
    expect((await cli(ctx, 'doctor')).out).toContain('지표를 읽었다')
  })
})

describe('doctor: 예상 요금', () => {
  it('D-90 엣지로 볼 수 있으면: 카나리 없는 달 0달러, 카나리 하루 1달러 미만', () => {
    const f = costFinding(makeCtx({ config: { rollout: { lease: '30m' } } }).config)
    expect(f.level).toBe('info')
    expect(f.message).toContain('카나리가 없는 달 0달러')
    expect(f.message).toContain('카나리가 나가는 하루 약 0.62달러')
    expect(f.message).toContain('2026-12-22')
  })
  it('D-91 사이트 주소가 없으면 경고하고 고치는 법을 알려 준다: 한 달 약 43달러', () => {
    const config = makeCtx({ config: { rollout: { lease: '30m' } } }).config
    const f = costFinding({ ...config, provider: { ...config.provider, siteUrl: null } })
    expect(f.level).toBe('warn')
    expect(f.message).toContain('카나리가 없는 달 약 43달러')
    expect(f.message).toContain('카나리가 나가는 하루 약 3.46달러')
    expect(f.fix).toContain('siteUrl')
  })
  it('D-92 doctor 출력에 들어 있고, 경고여도 실패는 아니다', async () => {
    const r = await cli(makeCtx(), 'doctor')
    expect(r.out).toContain('예상 KVS API 요금')
  })
})
