import { describe, expect, it } from 'vitest'
import { newTickCache, tick, watch, watchCostPerDay } from '../src/commands/tick.js'
import { A, HOUR, MIN, cli, makeCtx, makeDist, type TestCtx } from './helpers.js'

/**
 * 요금. KVS API는 함수 밖에서 부르면 1,000번에 1달러다.
 * 자동 진행은 엣지의 상태 주소로 먼저 보고, 누가 쓴 것이 확인될 때만 KVS API로 읽는다.
 */

async function started(opts: { steps?: unknown[] | null; lease?: string | false } = {}): Promise<TestCtx> {
  const ctx = makeCtx({
    config: { rollout: { ...(opts.steps ? { steps: opts.steps as never } : {}), ...(opts.lease !== undefined ? { lease: opts.lease as never } : {}) } },
  })
  const { cwd } = makeDist(A)
  const r = await cli(ctx, `canary --id ${A} --skip-build${opts.steps ? '' : ' --weight 5'}`, { cwd })
  if (r.code !== 0) throw new Error(r.err)
  ctx.store.log.length = 0
  return ctx
}
const calls = (ctx: TestCtx) => ctx.store.log.length
const STEPS = [{ weight: 5, pause: '10m' }, { weight: 25, pause: '10m' }, { weight: 100 }]

/** 엣지가 이 본문을 주는 것처럼 한다 */
function edgeSays(ctx: TestCtx, body: unknown, times = Infinity): void {
  const real = ctx.site.fetch
  let n = 0
  ctx.fetch = async (url, h) =>
    url.endsWith('/_canary/now') && n++ < times ? { status: 200, headers: {}, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) } : real(url, h)
}

describe('카나리가 없을 때', () => {
  it('C-01 스케줄러는 KVS API를 한 번도 부르지 않는다', async () => {
    const ctx = makeCtx()
    const cache = newTickCache()
    for (let i = 0; i < 30; i++) {
      ctx.clock.advance(MIN)
      const r = await tick(ctx, { cache, trustEmpty: true })
      expect(r).toMatchObject({ did: 'nothing', source: 'edge' })
      expect(r.status).toMatchObject({ kvs: 'ok', canary: null })
    }
    expect(calls(ctx)).toBe(0)
  })
  it('C-02 kkanari tick 명령도 0번이다', async () => {
    const ctx = makeCtx()
    const r = await cli(ctx, 'tick')
    expect(r.code).toBe(0)
    expect(r.last).toBe('방문자: 모두 사내 배포를 본다 (앱 shop)')
    expect(calls(ctx)).toBe(0)
  })
})

describe('카나리가 나가는 동안', () => {
  it('C-10 처음 한 번만 읽고, 아무도 쓰지 않는 동안은 다시 읽지 않는다', async () => {
    const ctx = await started({ lease: false })
    const cache = newTickCache()
    for (let i = 0; i < 30; i++) {
      ctx.clock.advance(MIN)
      await tick(ctx, { cache, trustEmpty: true })
    }
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey'])
  })
  it('C-11 하루 동안: 유효 시간 연장과 매시 확인만 남는다 (매분 읽으면 2,880번이다)', async () => {
    const ctx = await started({ lease: '30m' })
    const cache = newTickCache()
    for (let i = 0; i < 24 * 60; i++) {
      ctx.clock.advance(MIN)
      await tick(ctx, { cache, trustEmpty: true })
    }
    expect(ctx.store.channel!.canary).toBe(A)
    // 연장 144번 × (Describe + GetKey 2 + UpdateKeys) = 576, 매시 확인이 조금 더
    expect(calls(ctx)).toBeGreaterThan(500)
    expect(calls(ctx)).toBeLessThanOrEqual(640)
  })
  it('C-12 사람이 그새 바꾸면 엣지의 번호가 올라가고, 그때 다시 읽는다', async () => {
    const ctx = await started({ lease: false })
    const cache = newTickCache()
    await tick(ctx, { cache })
    await cli(ctx, `set 40 ${A}`)
    ctx.store.log.length = 0
    const r = await tick(ctx, { cache })
    expect(r.source).toBe('kvs')
    expect(r.status!.weight).toBe(40)
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey'])
  })
  it('C-13 엣지가 아직 옛 값이어도(퍼지는 중) 내가 아는 값을 버리지 않는다', async () => {
    const ctx = await started({ steps: STEPS, lease: false })
    const cache = newTickCache()
    await tick(ctx, { cache })
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx, { cache })).did).toBe('advance')
    // 엣지는 한동안 올리기 전의 번호를 준다
    edgeSays(ctx, { c: A, w: 500, e: null, g: [], f: {}, h: ctx.site.options.id, r: ctx.store.channel!.rev - 1 })
    ctx.store.log.length = 0
    const r = await tick(ctx, { cache })
    expect(r.source).toBe('cache')
    expect(r.status!.weight).toBe(25)
    expect(calls(ctx)).toBe(0)
  })
  it('C-14 낡은 값으로 판단해도 쓰기 직전에 다시 읽어, 다르면 하지 않는다', async () => {
    const ctx = await started({ steps: STEPS, lease: false })
    const cache = newTickCache()
    await tick(ctx, { cache })
    const known = cache.view!.channel!.rev
    // 사람이 롤백했는데 엣지에는 아직 퍼지지 않았다
    await cli(ctx, `rollback ${A}`)
    edgeSays(ctx, { c: A, w: 500, e: null, g: [], f: {}, h: ctx.site.options.id, r: known })
    ctx.clock.advance(11 * MIN)
    const r = await tick(ctx, { cache })
    expect(r.did).toBe('changed')
    expect(ctx.store.channel!.canary).toBe(null)
    // 다음에는 새로 읽은 값을 쓴다
    expect((await tick(ctx, { cache })).status!.canary).toBe(null)
  })
  it('C-15 한 시간에 한 번은 엣지의 답과 상관없이 KVS API로 확인한다', async () => {
    const ctx = await started({ lease: false })
    const cache = newTickCache()
    await tick(ctx, { cache })
    ctx.clock.advance(59 * MIN)
    expect((await tick(ctx, { cache })).source).toBe('cache')
    ctx.clock.advance(2 * MIN)
    expect((await tick(ctx, { cache })).source).toBe('kvs')
  })
  it('C-16 자동 롤백은 엣지를 거쳐도 그대로 된다', async () => {
    const ctx = makeCtx({ config: { guard: { provider: { type: 'http', url: 'https://m.example.com' }, rules: [{ metric: 'errorRate', max: 0.2 }] } } })
    const { cwd } = makeDist(A)
    await cli(ctx, `canary --id ${A} --skip-build --weight 5`, { cwd })
    const cache = newTickCache()
    await tick(ctx, { cache, trustEmpty: true })
    ctx.stats.byRelease.set(A, { samples: 300, errored: 200 })
    ctx.stats.total = { samples: 9000, errored: 300 }
    ctx.clock.advance(MIN)
    const r = await tick(ctx, { cache, trustEmpty: true })
    expect(r).toMatchObject({ did: 'rollback', source: 'cache' })
    expect(ctx.store.channel!.canary).toBe(null)
  })
})

describe('확실하지 않으면 KVS API로 읽는다', () => {
  it.each([
    ['다른 설정으로 만든 함수 (h가 다르다)', (ctx: TestCtx) => void (ctx.site.options = { ...ctx.site.options, id: 'ffffffff' })],
    ['사이트가 응답하지 않는다', (ctx: TestCtx) => void (ctx.site.down = new Error('ECONNREFUSED'))],
    ['함수가 붙어 있지 않다 (HTML이 온다)', (ctx: TestCtx) => void (ctx.site.attached = false)],
    ['엣지가 KVS를 못 읽는다 (null)', (ctx: TestCtx) => edgeSays(ctx, 'null')],
    ['쓰기 번호가 없는 옛 함수', (ctx: TestCtx) => edgeSays(ctx, { c: null, w: 0, e: null, g: [], f: {}, h: ctx.site.options.id })],
    ['JSON이 아니다', (ctx: TestCtx) => edgeSays(ctx, '<html>')],
  ])('C-20 %s', async (_name, breakIt) => {
    const ctx = await started({ lease: false })
    breakIt(ctx)
    const r = await tick(ctx, { cache: newTickCache(), trustEmpty: true })
    expect(r.source).toBe('kvs')
    expect(r.status!.canary).toBe(A)
  })
  it('C-20b 사이트 주소가 다른 사이트를 가리켜 "카나리 없음"이 와도, 내 KVS의 카나리를 놓치지 않는다', async () => {
    // 가장 위험한 경우다. 이것을 믿으면 나가고 있는 카나리의 자동 롤백과 연장이 멈춘다
    const ctx = await started({ lease: false })
    edgeSays(ctx, { c: null, w: 0, e: null, g: [], f: {}, h: 'ffffffff', r: 7 })
    const r = await tick(ctx, { cache: newTickCache(), trustEmpty: true })
    expect(r.source).toBe('kvs')
    expect(r.status!.canary).toBe(A)
  })
  it('C-21 상태 주소를 껐으면 사이트에 요청하지 않고 늘 KVS API로 읽는다', async () => {
    const ctx = makeCtx({
      config: { provider: { type: 'aws', region: 'ap-northeast-2', bucket: 'shop-site', kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd', siteUrl: 'https://shop.example.com', publicStatus: false } },
    })
    const r = await tick(ctx, { cache: newTickCache(), trustEmpty: true })
    expect(r.source).toBe('kvs')
    expect(ctx.fetched).toEqual([])
  })
  it('C-22 엣지가 "카나리 없음"이라고 해도 아는 값이 없는 watch는 믿지 않는다 (방금 시작해 퍼지는 중일 수 있다)', async () => {
    const ctx = await started({ steps: [{ weight: 5, pause: '3m' }, { weight: 100 }] })
    edgeSays(ctx, { c: null, w: 0, e: null, g: [], f: {}, h: ctx.site.options.id, r: 1 }, 2)
    const r = await watch(ctx, { release: A, intervalMs: MIN, timeoutMs: HOUR })
    expect(r).toMatchObject({ outcome: 'last-step', exitCode: 0 })
  })
})

/**
 * 가짜 시계로 하루(1,440분)를 돌려 KVS API 호출 수를 센다. 실패한 호출도 센다.
 * 실제 SDK는 실패한 호출을 한 번 더 시도하므로(maxAttempts 2) 장애 때는 이 수의 두 배까지다.
 */
describe('하루를 통째로 (1분마다 1,440번)', () => {
  const USD = 0.001
  async function day(ctx: TestCtx, opts: { cold?: boolean; each?: () => void } = {}): Promise<{ calls: number; most: number; did: Record<string, number> }> {
    let cache = newTickCache()
    const did: Record<string, number> = {}
    let most = 0
    ctx.store.attempts = 0
    for (let i = 0; i < 24 * 60; i++) {
      ctx.clock.advance(MIN)
      opts.each?.()
      // Lambda가 매번 새로 뜨면 기억한 값이 없다
      if (opts.cold) cache = newTickCache()
      const before = ctx.store.attempts
      const r = await tick(ctx, { cache, trustEmpty: true })
      did[r.did] = (did[r.did] ?? 0) + 1
      most = Math.max(most, ctx.store.attempts - before)
    }
    return { calls: ctx.store.attempts, most, did }
  }

  it('D-01 카나리 없는 날: 0번', async () => {
    expect((await day(makeCtx())).calls).toBe(0)
    // Lambda가 매번 새로 떠도 같다
    expect((await day(makeCtx(), { cold: true })).calls).toBe(0)
  })
  it('D-02 카나리 없는 날, 엣지로 볼 수 없을 때: 분마다 1번 (한 달 약 43달러)', async () => {
    const ctx = makeCtx()
    ctx.site.down = new Error('ECONNREFUSED')
    const r = await day(ctx)
    expect(r.calls).toBe(1440)
    expect(r.calls * 30 * USD).toBeCloseTo(43.2)
  })
  it('D-03 카나리가 나가는 날: 1달러 미만', async () => {
    const r = await day(await started({ lease: '30m' }))
    expect(r.did).toEqual({ nothing: 1296, renew: 144 })
    expect(r.calls * USD).toBeLessThan(1)
    expect(r.most).toBeLessThanOrEqual(6)
  })
  it('D-04 카나리가 나가는 날, 엣지로 볼 수 없거나 Lambda가 매번 새로 뜰 때: 3.5달러 안쪽', async () => {
    const blind = await started({ lease: '30m' })
    blind.site.down = new Error('ECONNREFUSED')
    expect((await day(blind)).calls * USD).toBeLessThanOrEqual(3.5)
    expect((await day(await started({ lease: '30m' }), { cold: true })).calls * USD).toBeLessThanOrEqual(3.5)
  })
  it('D-05 KVS가 하루 종일 응답하지 않아도 분마다 1번을 넘지 않는다 (다시 시도하며 불어나지 않는다)', async () => {
    for (const cold of [false, true]) {
      const ctx = await started({ lease: '30m' })
      ctx.store.down = new Error('ServiceUnavailable')
      const r = await day(ctx, { cold })
      expect(r.did).toEqual({ unknown: 1440 })
      expect(r.most).toBe(1)
    }
  })
  it('D-06 쓸 때마다 다른 쓰기와 겹쳐도 한 번에 6번을 넘지 않는다', async () => {
    const ctx = await started({ lease: '30m' })
    const r = await day(ctx, { each: () => void (ctx.store.beforeWrite = () => ctx.store.put(ctx.store.channel!, null)) })
    expect(r.did.changed).toBeGreaterThan(1000)
    expect(r.most).toBeLessThanOrEqual(6)
  })
})

describe('예상 요금을 미리 말한다', () => {
  it('C-30 엣지를 쓰면 하루 1달러 미만, 못 쓰면 간격에 비례한다', () => {
    const viaEdge = makeCtx({ config: { rollout: { lease: '30m' } } }).config
    expect(watchCostPerDay(viaEdge, MIN).usd).toBeLessThan(1)
    const blind = { ...viaEdge, provider: { ...viaEdge.provider, siteUrl: null } }
    expect(watchCostPerDay(blind, MIN).usd).toBeGreaterThan(3)
    expect(watchCostPerDay(blind, 5 * MIN).usd).toBeLessThan(1.3)
    expect(watchCostPerDay(blind, MIN).why).toContain('siteUrl')
  })
  it('C-31 watch는 시작할 때 하루 예상 요금을 한 줄로 말한다', async () => {
    const ctx = makeCtx({ config: { rollout: { steps: [{ weight: 5, pause: '1m' }, { weight: 100 }] } } })
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --watch`, { cwd })
    expect(r.err).toMatch(/KVS API 요금: 하루 약 0\.\d\d달러/)
  })
})
