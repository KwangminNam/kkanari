import { describe, expect, it } from 'vitest'
import { cacheControlOf } from '../src/aws/s3.js'
import { tick } from '../src/commands/tick.js'
import { A, MIN, cli, fastRolledBack, justChanged, makeCtx, makeDist, type TestCtx } from './helpers.js'

/**
 * 빠른 롤백: KVS를 끈 뒤 그 릴리스의 첫 화면을 사내 배포의 것으로 덮어쓴다.
 * KVS가 엣지에 퍼지는 약 45초 동안에도, 옛 값을 가진 엣지가 사내 배포의 화면을 주게 한다 (docs/fast-rollback.md)
 */
/** 빠른 롤백을 켠 설치에서 카나리를 내보낸다 */
const FAST = { rollback: { fast: true } }
async function serving(weight = 100, opts: { config?: Record<string, unknown> } = {}, fast = true): Promise<TestCtx> {
  const ctx = makeCtx({ config: { ...(fast ? FAST : {}), ...(opts.config ?? {}) } as never })
  const { cwd } = makeDist(A)
  expect((await cli(ctx, `canary --id ${A} --weight ${weight} --skip-build`, { cwd })).code).toBe(0)
  return ctx
}
const page = async (ctx: TestCtx) => {
  const res = await ctx.fetch('https://shop.example.com/')
  return { body: res.body.toString('utf8'), release: res.headers['x-canary-release'] }
}
/** 아직 옛 KVS 값을 가진 엣지를 흉내 낸다: KVS를 롤백 전 값으로 되돌려 놓고 화면을 받는다 */
async function staleEdge(ctx: TestCtx, before: NonNullable<TestCtx['store']['channel']>) {
  const after = ctx.store.channel!
  ctx.store.put(before, null)
  const got = await page(ctx)
  ctx.store.put(after, null)
  return got
}

describe('빠른 롤백 (선택 기능, rollback.fast): 롤백이 카나리의 첫 화면을 사내 배포의 것으로 덮어쓴다', () => {
  it('FR-01 롤백 뒤에는 옛 값을 가진 엣지도 사내 배포의 화면을 준다', async () => {
    const ctx = await serving()
    const before = ctx.store.channel!
    expect((await page(ctx)).body).toContain(`/_kk/${A}/assets/main.js`)

    const r = await cli(ctx, `rollback ${A}`)
    expect(r.code).toBe(0)
    expect(r.last).toBe(fastRolledBack('방문자: 모두 사내 배포를 본다 (앱 shop)', A))
    expect([...ctx.storage.restored]).toEqual([A])

    const stale = await staleEdge(ctx, before)
    // 엣지는 여전히 그 릴리스로 보낸다. 내용은 사내 배포다
    expect(stale.release).toBe(A)
    expect(stale.body).toContain('<title>root</title>')
    expect(stale.body).not.toContain(`/_kk/${A}/`)
    // 열어 둔 카나리 화면이 나중에 받는 파일은 그대로 있다 (첫 화면만 바꾼다)
    expect((await ctx.fetch(`https://shop.example.com/_kk/${A}/assets/main.js`)).status).toBe(200)
  })

  it('FR-02 KVS를 먼저 끈다. KVS 쓰기가 실패하면 첫 화면을 건드리지 않는다', async () => {
    const ctx = await serving()
    ctx.store.down = new Error('timeout')
    const r = await cli(ctx, `rollback ${A}`)
    expect(r.code).not.toBe(0)
    expect(ctx.storage.restored.size).toBe(0)
  })

  it('FR-03 덮어쓰지 못해도 롤백은 성공이다. 못 했다고 말하고, 마지막 줄은 퍼지는 중이다', async () => {
    const ctx = await serving()
    ctx.storage.failRestore = Object.assign(new Error('Access Denied'), { name: 'AccessDenied' })
    const r = await cli(ctx, `rollback ${A}`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('첫 화면을 사내 배포의 것으로 덮어쓰지 못했다 (복사가 거절됐다: 권한이 없다. Terraform 모듈에 fast_rollback = true')
    expect(r.out).toContain('롤백은 됐고')
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    expect(ctx.store.channel!.canary).toBe(null)
  })

  it('FR-04 켜기 전에 올린 릴리스(CDN이 첫 화면을 오래 캐시한다)는 덮어쓰지 않는다. 소용이 없고 릴리스만 못 쓰게 된다', async () => {
    const ctx = await serving()
    ctx.storage.cachedForever.add(A)
    const r = await cli(ctx, `rollback ${A}`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('빠른 롤백을 켜기 전에 올린 것이라')
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    expect(ctx.storage.restored.size).toBe(0)
  })

  it('FR-05 아무것도 끄지 않은 롤백(카나리 없음, 틀린 ID, --dry-run)과 이미 만료된 카나리는 덮어쓰지 않는다', async () => {
    const ctx = await serving(5)
    await cli(ctx, 'rollback zzz9999')
    await cli(ctx, `rollback ${A} --dry-run`)
    expect(ctx.storage.restored.size).toBe(0)

    const expired = await serving(5, { config: { rollout: { lease: '5m' } } })
    expired.clock.advance(6 * MIN)
    expect((await cli(expired, `rollback ${A}`)).code).toBe(0)
    expect(expired.storage.restored.size).toBe(0)
  })

  it('FR-06 자동 롤백(스케줄러, watch)은 덮어쓰지 않는다. 그 역할에는 릴리스에 쓰는 권한을 주지 않는다', async () => {
    const ctx = await serving(5, { config: { guard: { provider: { type: 'http', url: 'https://metrics.example.com' }, rules: [{ metric: 'errorRate', max: 0.2 }] } } })
    ctx.stats.byRelease.set(A, { samples: 100, errored: 90 })
    ctx.stats.total = { samples: 1000, errored: 91 }
    ctx.clock.advance(2 * MIN)
    const t = await tick(ctx)
    expect(t.did).toBe('rollback')
    expect(ctx.storage.restored.size).toBe(0)
  })

  it('FR-07 화면(ui)에서 누른 롤백도 사람이 한 것이라 덮어쓴다 (같은 명령을 탄다)', async () => {
    const ctx = await serving()
    const r = await cli(ctx, `rollback ${A} --json`)
    const j = JSON.parse(r.out)
    expect(j.restored).toBe(A)
    expect(j.visitors).toContain('첫 화면을 사내 배포의 것으로 덮었다')
  })

  it('FR-08 --wait로 다 퍼진 것을 확인하면 마지막 줄은 평소와 같다', async () => {
    const ctx = await serving()
    const r = await cli(ctx, `rollback ${A} --wait`)
    expect(r.last).toBe('방문자: 모두 사내 배포를 본다 (앱 shop)')
  })

  it('FR-09 첫 화면은 덮였는데 KVS에 카나리가 남아 있으면 doctor가 알린다', async () => {
    const ctx = await serving()
    await ctx.storage.restoreEntry(A)
    const r = await cli(ctx, 'doctor')
    expect(r.code).not.toBe(0)
    expect(r.out + r.err).toContain('첫 화면이 사내 배포의 것으로 덮여 있다')
    expect(r.out + r.err).toContain(`kkanari rollback ${A}`)
  })

  it('FR-10 켠 설치는 첫 화면을 CDN에 오래 두지 않게 올린다. 나머지 파일은 1년 그대로다. 끈 설치는 지금과 같다', () => {
    expect(cacheControlOf('index.html', true)).toBe('no-cache')
    expect(cacheControlOf('assets/main-abc123.js', true)).toBe('public, max-age=31536000, immutable')
    expect(cacheControlOf('index.html')).toBe('public, max-age=0, s-maxage=31536000')
  })

  it('FR-11 기본은 꺼짐이다: 롤백은 지금처럼 되고, 첫 화면을 건드리지 않으며, 꺼져 있다고 말한다', async () => {
    const ctx = await serving(100, {}, false)
    const r = await cli(ctx, `rollback ${A}`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('빠른 롤백은 꺼져 있다')
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    expect(ctx.storage.restored.size).toBe(0)
    // 릴리스가 그대로라 다시 내보낼 수 있다
    expect((await cli(ctx, `canary --release ${A} --weight 1`)).code).toBe(0)
  })

  it('FR-12 켠 설치에서 롤백한 릴리스는 다시 내보낼 수 없다. 첫 화면이 사내 배포의 것으로 바뀌었다', async () => {
    const ctx = await serving()
    expect((await cli(ctx, `rollback ${A}`)).code).toBe(0)
    for (const cmd of [`canary --release ${A} --weight 1`, `canary --preview --release ${A}`, `preview add ${A}`]) {
      const again = await cli(ctx, cmd, { cwd: '/nonexistent' })
      expect(again.code, cmd).toBe(3)
      expect(again.err, cmd).toContain('첫 화면(index.html)이 올릴 때와 다르다')
      expect(again.err, cmd).toContain('새로 올린다')
    }
    expect(ctx.store.channel).toMatchObject({ canary: null, previews: [] })
  })

  it("FR-13 설정: 기본값은 꺼짐이고, 고정 주소 파일을 나누는 방식(files)에서는 켤 수 없다", () => {
    expect(makeCtx().config.rollback.fast).toBe(false)
    expect(makeCtx({ config: FAST }).config.rollback.fast).toBe(true)
    expect(() => makeCtx({ config: { ...FAST, routing: { mode: 'files', files: ['/v1/sdk.js'] } } })).toThrow(/rollback\.fast/)
    expect(() => makeCtx({ config: { rollback: { fast: 'yes' } } as never })).toThrow(/rollback\.fast/)
  })

  it('FR-14 켠 설치의 doctor는 권한을 확인하지 못했다고 말한다 (써 보지 않고는 알 수 없다)', async () => {
    const ctx = makeCtx({ config: FAST })
    const r = await cli(ctx, 'doctor')
    expect(r.out + r.err).toContain('빠른 롤백이 켜져 있다(rollback.fast)')
    expect(r.out + r.err).toContain('fast_rollback = true')
    expect((await cli(makeCtx(), 'doctor')).out).not.toContain('빠른 롤백')
  })
})
