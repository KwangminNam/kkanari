import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { startUi, type UiServer } from '../src/ui/server.js'
import { A, B, MIN, cli, live, makeCtx, makeDist, type TestCtx, fastRolledBack } from './helpers.js'

const TOKEN = 'test-token-0123456789'
/** 화면이 지금 보고 있는 것 (비율과 시작 표시) */
const saw = (ctx: TestCtx) => ({ from: ctx.store.channel!.weight, salt: ctx.store.channel!.salt })
/** 그 카나리를 시작할 때의 표시. 다른 카나리로 바뀐 뒤에는 화면이 기억하는 값을 흉내 낸다 */
const saltOf = (ctx: TestCtx, id: string) => (ctx.store.channel!.canary === id ? ctx.store.channel!.salt : 'old-salt')
let open: UiServer[] = []
afterEach(async () => {
  await Promise.all(open.map((u) => u.close()))
  open = []
})

async function ui(ctx: TestCtx): Promise<{ base: string; get: (path: string, token?: string | null) => Promise<{ status: number; body: any }>; post: (body: unknown, o?: { origin?: string; type?: string; token?: string }) => Promise<{ status: number; body: any }> }> {
  const server = await startUi(ctx, { port: 0, token: TOKEN })
  open.push(server)
  const base = server.url.split('/#')[0] as string
  const parse = async (res: Response) => ({ status: res.status, body: await res.json().catch(() => null) })
  return {
    base,
    get: async (path, token = TOKEN) => parse(await fetch(base + path, { headers: token ? { 'x-kkanari-token': token } : {} })),
    post: async (body, o = {}) =>
      parse(
        await fetch(`${base}/api/action`, {
          method: 'POST',
          headers: { 'x-kkanari-token': o.token ?? TOKEN, 'content-type': o.type ?? 'application/json', origin: o.origin ?? base },
          body: JSON.stringify(body),
        }),
      ),
  }
}

/** 일정이 있는 카나리를 시작해 둔다 */
async function started(steps?: unknown[]): Promise<TestCtx> {
  const ctx = makeCtx({ config: { rollout: { lease: '24h' as never, ...(steps ? { steps: steps as never } : {}) } } })
  const { cwd } = makeDist(A)
  const r = await cli(ctx, `canary --id ${A} --skip-build${steps ? '' : ' --weight 5'}`, { cwd })
  if (r.code !== 0) throw new Error(r.err)
  ctx.store.log.length = 0
  return ctx
}

describe('ui: 문을 좁게 연다', () => {
  it('U-01 화면 파일은 토큰 없이 주고(새로고침해도 열린다), API는 토큰이 없으면 401이다', async () => {
    const ctx = makeCtx()
    const u = await ui(ctx)
    const page = await fetch(u.base + '/')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<title>kkanari</title>')
    expect((await u.get('/api/now', null)).status).toBe(401)
    expect((await u.get('/api/now', 'wrong')).status).toBe(401)
    expect((await u.get('/api/now')).status).toBe(200)
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey'])
  })
  it('U-02 토큰은 주소의 # 뒤에 있다 (서버 기록과 Referer에 남지 않는다)', async () => {
    const server = await startUi(makeCtx(), { port: 0 })
    open.push(server)
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]{20,}$/)
  })
  it('U-03 Host가 다르면 거절한다 (DNS 리바인딩)', async () => {
    const u = await ui(makeCtx())
    const port = Number(new URL(u.base).port)
    const status = await new Promise<number>((done, fail) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/now', headers: { host: 'evil.example.com', 'x-kkanari-token': TOKEN } }, (res) => {
        res.resume()
        done(res.statusCode ?? 0)
      })
      req.on('error', fail)
      req.end()
    })
    expect(status).toBe(403)
  })
  it('U-04 바꾸는 요청은 Origin이 이 서버이고 JSON이어야 한다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    expect((await u.post({ type: 'rollback' }, { origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await u.post({ type: 'rollback' }, { type: 'text/plain' })).status).toBe(415)
    expect((await u.post({ type: 'rollback' }, { token: 'wrong' })).status).toBe(401)
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('U-05 화면에서 할 수 없는 조작과 어느 카나리인지 없는 조작은 거절한다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    expect((await u.post({ type: 'canary', release: B })).status).toBe(400)
    expect((await u.post({ type: 'set', weight: 50, from: 5 })).status).toBe(400)
    expect((await u.post({ type: 'set', expect: A, weight: 50 })).status).toBe(400)
    expect(ctx.store.channel!.weight).toBe(5)
    expect(ctx.store.log).not.toContain('UpdateKeys')
  })
  it('U-06 응답은 캐시하지 않고, 외부 스크립트를 받지 않는 CSP가 붙는다', async () => {
    const u = await ui(makeCtx())
    const res = await fetch(u.base + '/')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })
})

describe('ui: 본 것과 같은 일만 한다', () => {
  it('U-10 set은 보고 있던 비율과 지금이 다르면 하지 않는다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    // 창을 연 사이 터미널에서 바꿨다
    await cli(ctx, `set 20 ${A}`)
    const r = await u.post({ type: 'set', expect: A, from: 5, weight: 50, salt: saltOf(ctx, A) })
    expect(r.status).toBe(409)
    expect(r.body.message).toContain('지금은 20%')
    expect(ctx.store.channel!.weight).toBe(20)
  })
  it('U-11 다른 카나리로 바뀌었으면 하지 않는다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    const { cwd } = makeDist(B)
    await cli(ctx, `canary --id ${B} --skip-build --replace --weight 5`, { cwd })
    const r = await u.post({ type: 'set', expect: A, from: 5, weight: 50, salt: saltOf(ctx, A) })
    expect(r.status).toBe(409)
    expect(ctx.store.channel).toMatchObject({ canary: B, weight: 5 })
  })
  it('U-12 approve는 화면에 적힌 목표와 다음 단계가 다르면 하지 않는다', async () => {
    const ctx = await started([{ weight: 5, pause: '1m' }, { weight: 25, approval: true, pause: '1m' }, { weight: 50, approval: true }])
    const u = await ui(ctx)
    expect((await u.post({ type: 'approve', expect: A, to: 50, ...saw(ctx) })).status).toBe(409)
    expect(ctx.store.channel!.weight).toBe(5)
    const ok = await u.post({ type: 'approve', expect: A, to: 25, ...saw(ctx) })
    expect(ok.status).toBe(200)
    expect(ctx.store.channel!.weight).toBe(25)
    // 같은 버튼을 두 번 눌러도 한 단계만 올라간다
    expect((await u.post({ type: 'approve', expect: A, to: 25, ...saw(ctx) })).status).toBe(409)
    expect(ctx.store.channel!.weight).toBe(25)
  })
  it('U-13 롤백은 무엇을 보고 있었는지 몰라도 되고, 사유와 화면에서 했다는 것이 기록에 남는다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    const r = await u.post({ type: 'rollback', reason: '결제 오류' })
    expect(r.status).toBe(200)
    expect(r.body.visitors).toBe(fastRolledBack('방문자: 모두 사내 배포를 본다 (앱 shop)', A))
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'rollback', reason: '결제 오류', actor: 'tester (ui)' })
  })
  it('U-14 조작한 뒤의 첫 읽기는 KVS API로 다시 읽는다 (엣지는 한동안 옛 값이다)', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    await u.get('/api/now')
    await u.post({ type: 'set', expect: A, from: 5, weight: 30, salt: saltOf(ctx, A) })
    const now = await u.get('/api/now')
    expect(now.body).toMatchObject({ source: 'kvs', status: { weight: 30 } })
  })
  it('U-16 낡은 화면의 재개·멈춤·끝내기·승인: 보던 비율이 달라졌으면 하지 않는다', async () => {
    const ctx = await started([{ weight: 5, pause: '10m' }, { weight: 50, approval: true }, { weight: 100 }])
    const u = await ui(ctx)
    const seen = (await u.get('/api/now')).body.status
    await u.post({ type: 'pause', expect: A, from: seen.weight, salt: seen.salt })
    // 화면이 "5% 멈춤"을 보는 사이, 터미널에서 문제가 있어 2%로 줄였다
    await cli(ctx, `set 2 ${A}`)
    for (const type of ['resume', 'pause', 'finish'] as const) {
      const r = await u.post({ type, expect: A, from: 5, salt: seen.salt })
      expect(r.status, type).toBe(409)
      expect(r.body.message, type).toContain('지금은 2%')
    }
    expect((await u.post({ type: 'approve', expect: A, to: 50, from: 5, salt: seen.salt })).status).toBe(409)
    expect(ctx.store.channel!.weight).toBe(2)
    expect(ctx.store.run.kind === 'run' && ctx.store.run.run.phase).toBe('paused')
  })
  it('U-17 같은 릴리스를 껐다가 다시 시작했으면, 그 전에 연 화면의 조작은 하지 않는다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    const seen = (await u.get('/api/now')).body.status
    // 예전 방식으로 올린 릴리스다. 롤백이 첫 화면을 덮어쓰지 않아 다시 쓸 수 있다
    ctx.storage.cachedForever.add(A)
    await cli(ctx, `rollback ${A}`)
    ctx.clock.advance(MIN)
    await cli(ctx, `canary --release ${A} --weight 5`)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 5 })
    for (const body of [{ type: 'set', weight: 50 }, { type: 'pause' }, { type: 'finish' }]) {
      const r = await u.post({ ...body, expect: A, from: 5, salt: seen.salt })
      expect(r.status, body.type).toBe(409)
      expect(r.body.message, body.type).toContain('다시 시작')
    }
    expect(ctx.store.channel!.weight).toBe(5)
  })
  it('U-18 보던 비율과 시작 표시가 없는 요청은 받지 않는다 (롤백만 예외)', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    expect((await u.post({ type: 'pause', expect: A })).status).toBe(400)
    expect((await u.post({ type: 'rollback' })).status).toBe(200)
  })
  it('U-15 pause, resume, finish가 된다', async () => {
    const ctx = await started([{ weight: 5, pause: '10m' }, { weight: 100 }])
    const u = await ui(ctx)
    expect((await u.post({ type: 'pause', expect: A, ...saw(ctx) })).status).toBe(200)
    expect((await u.get('/api/now')).body.status.phase).toBe('paused')
    expect((await u.post({ type: 'resume', expect: A, ...saw(ctx) })).status).toBe(200)
    // 사내 배포가 없었으면 finish는 거절된다
    expect((await u.post({ type: 'finish', expect: A, ...saw(ctx) })).status).toBe(409)
    ctx.storage.deployRoot()
    expect((await u.post({ type: 'finish', expect: A, ...saw(ctx) })).status).toBe(200)
    expect(ctx.store.channel!.canary).toBe(null)
  })
})

describe('ui: 읽지 못하면 지난 값을 지금 값처럼 주지 않는다', () => {
  it('U-20 KVS와 사이트가 모두 응답하지 않으면 503이다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    expect((await u.get('/api/now')).status).toBe(200)
    ctx.store.down = new Error('timeout')
    ctx.site.down = new Error('timeout')
    const r = await u.get('/api/now')
    expect(r.status).toBe(503)
    expect(r.body.message).toContain('읽지 못했다')
  })
  it('U-21 KVS 값이 없으면 "카나리 없음"이 아니라 확인하지 못했다고 한다', async () => {
    const u = await ui(makeCtx({ channel: null }))
    const r = await u.get('/api/now')
    expect(r.body.status.kvs).toBe('missing')
    expect(r.body.visitors).toContain('확인하지 못했다')
    expect(r.body.next).toEqual([])
  })
  it('U-22 이력을 읽지 못해도 화면은 열리고, 못 읽었다고 말한다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    ctx.storage.down = new Error('AccessDenied')
    expect((await u.get('/api/now')).status).toBe(200)
    const d = await u.get('/api/detail')
    expect(d.status).toBe(200)
    expect(d.body.historyError).toContain('AccessDenied')
  })
})

describe('ui: 켜 둬도 요금이 쌓이지 않는다', () => {
  it('U-30 한 시간 동안 5초마다 물어도 KVS API는 처음 2번과 매시 확인뿐이다', async () => {
    const ctx = makeCtx({ channel: live(A, 5, { expires: null }) })
    const u = await ui(ctx)
    for (let i = 0; i < 720; i++) {
      ctx.clock.advance(5000)
      const r = await u.get('/api/now')
      expect(r.status).toBe(200)
    }
    expect(ctx.store.log.length).toBeLessThanOrEqual(4)
    const last = await u.get('/api/now')
    expect(last.body.kvsCalls).toBe(ctx.store.log.length)
    expect(last.body.kvsUsd).toBeLessThan(0.01)
  })
  it('U-31 엣지가 "그 뒤로 바뀌지 않았다"고 하면 확인한 시각이 새로워진다', async () => {
    const ctx = makeCtx({ channel: live(A, 5, { expires: null }) })
    const u = await ui(ctx)
    const first = (await u.get('/api/now')).body
    ctx.clock.advance(5000)
    const second = (await u.get('/api/now')).body
    expect(second.source).toBe('cache')
    expect(second.readAt).toBe(first.readAt + 5000)
  })
  it('U-32 다른 곳에서 바꾸면 엣지의 번호가 올라가 다음 물음에 새 값이 온다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    await u.get('/api/now')
    await cli(ctx, `set 35 ${A}`)
    ctx.clock.advance(5000)
    expect((await u.get('/api/now')).body).toMatchObject({ source: 'kvs', status: { weight: 35 } })
  })
  it('U-33 상태 주소를 쓸 수 없으면 60초에 한 번만 읽고, 그 이유와 간격을 화면에 알린다', async () => {
    const ctx = makeCtx({ config: { provider: { type: 'aws', region: 'ap-northeast-2', bucket: 'shop-site', kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd', siteUrl: 'https://shop.example.com', publicStatus: false } } })
    const u = await ui(ctx)
    const first = (await u.get('/api/now')).body
    expect(first.pollMs).toBe(60_000)
    expect(first.costNote).toContain('60초에 한 번')
    for (let i = 0; i < 11; i++) {
      ctx.clock.advance(5000)
      await u.get('/api/now')
    }
    expect(ctx.store.log.length).toBe(2)
    ctx.clock.advance(6000)
    await u.get('/api/now')
    expect(ctx.store.log.length).toBe(4)
    expect(ctx.fetched).toEqual([])
  })
  it('U-34 "지금 다시 읽기"는 KVS API로 읽는다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    await u.get('/api/now')
    expect((await u.get('/api/now?fresh=1')).body.source).toBe('kvs')
    expect(ctx.store.log.length).toBe(4)
  })
  it('U-36 비율이 그대로인 채 지표만 나빠지면: 간격이 지난 뒤의 오류율은 새 값이고, 읽은 시각이 따로 온다', async () => {
    const ctx = makeCtx({ config: { rollout: { lease: '24h' as never }, guard: { provider: { type: 'http', url: 'https://m.example.com' }, rules: [{ metric: 'errorRate', max: 0.2 }] } } })
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build --weight 5`, { cwd })).code).toBe(0)
    ctx.stats.byRelease.set(A, { samples: 300, errored: 3 })
    ctx.stats.total = { samples: 9000, errored: 90 }
    const u = await ui(ctx)
    await u.get('/api/now')
    const first = (await u.get('/api/detail')).body
    expect(first.verdict.status).toBe('pass')
    expect(first.metricsEveryMs).toBeGreaterThan(0)
    // 지표만 나빠진다. 비율은 5% 그대로다
    ctx.stats.byRelease.set(A, { samples: 300, errored: 200 })
    ctx.stats.total = { samples: 9000, errored: 290 }
    ctx.clock.advance(20_000)
    const soon = (await u.get('/api/detail')).body
    expect(soon.verdict.status).toBe('pass')
    expect(soon.metricsAt).toBe(first.metricsAt)
    ctx.clock.advance(first.metricsEveryMs)
    const later = (await u.get('/api/detail')).body
    expect(later.verdict.status).toBe('fail')
    expect(later.metricsAt).toBeGreaterThan(first.metricsAt)
    expect(ctx.store.channel!.weight).toBe(5)
  })
  it('U-35 이력과 지표를 읽는 것은 KVS API를 부르지 않는다', async () => {
    const ctx = await started()
    const u = await ui(ctx)
    await u.get('/api/now')
    const before = ctx.store.log.length
    for (let i = 0; i < 5; i++) await u.get('/api/detail')
    expect(ctx.store.log.length).toBe(before)
    void MIN
  })
})

describe('ui: 화면 파일', () => {
  const html = readFileSync(fileURLToPath(new URL('../ui/index.html', import.meta.url)), 'utf8')
  it('U-40 외부에서 아무것도 받지 않는다', () => {
    expect(html).not.toMatch(/<script[^>]+src=/)
    expect(html).not.toMatch(/<link[^>]+href=/)
    expect(html).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)[a-z0-9.-]+\.[a-z]{2,}/i)
  })
  it('U-41 토큰을 주소창에서 지우고 sessionStorage에 둔다', () => {
    expect(html).toContain("sessionStorage.setItem('kkanari-token'")
    expect(html).toContain("history.replaceState(null, '', '/')")
  })
  it('U-43 오류율은 비율이 그대로여도 서버의 간격마다 다시 읽는다 (낡은 오류율을 보고 비율을 올리지 않게)', () => {
    const src = /function detailDue\([^)]*\) \{[^}]*\}/.exec(html)![0]
    const detailDue = new Function(`${src}; return detailDue`)() as (now: number, lastAt: number, everyMs: number, watching: boolean) => boolean
    expect(detailDue(100_000, 30_000, 60_000, true)).toBe(true)
    expect(detailDue(100_000, 70_000, 60_000, true)).toBe(false)
    // 롤백 기준이 없거나 카나리가 없으면 읽을 오류율이 없다
    expect(detailDue(100_000, 0, 60_000, false)).toBe(false)
    // 읽는 길(load)에서 실제로 쓴다. 가려졌거나 멈춘 화면은 load를 부르지 않으므로 함께 멈춘다
    expect(html).toMatch(/else if \(detailDue\(Date\.now\(\), detailAt, [^)]*\)\) loadDetail\(\)/)
    expect(html).toContain('전에 읽음')
  })
  it('U-44 "사내 배포로 보기" 링크는 ?__canary=stable이다 (off는 고정만 풀어 다시 카나리로 뽑힐 수 있다)', () => {
    expect(html).toContain('/?__canary=stable`')
    expect(html).not.toContain('/?__canary=off')
  })
  it('U-42 가려진 탭과 오래 만지지 않은 화면은 읽지 않는다', () => {
    expect(html).toContain('document.hidden')
    expect(html).toContain('10 * 60000')
  })
})
