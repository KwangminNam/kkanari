import { describe, expect, it } from 'vitest'
import { A, B, MIN, cli, live, makeCtx, makeDist, type TestCtx } from './helpers.js'

/** 언제, 왜 바뀌었는지가 이력에 남는다 (알파 심사 A7, A10) */

const DAY = 24 * 60 * MIN
async function start(ctx: TestCtx, id: string, rest = ''): Promise<void> {
  const { cwd } = makeDist(id)
  const r = await cli(ctx, `canary --id ${id} --skip-build ${rest}`, { cwd })
  if (r.code !== 0) throw new Error(r.err)
}
const rows = (ctx: TestCtx) => ctx.storage.history.map((h) => `${h.action} ${h.release} ${h.from ?? '-'}>${h.weight}`)

describe('A10 이력에 빠지는 것이 없다', () => {
  it('H-01 만료된 뒤 새로 시작하면 만료가 만료된 시각으로 남는다', async () => {
    const ctx = makeCtx({ config: { rollout: { lease: '30m' } } })
    await start(ctx, A, '--weight 5')
    const expiresAt = new Date(ctx.store.channel!.expires! * 1000).toISOString()
    ctx.clock.advance(45 * MIN)
    await start(ctx, B, '--weight 5')
    expect(rows(ctx)).toEqual([`canary ${A} ->5`, `expire ${A} 5>0`, `canary ${B} ->5`])
    expect(ctx.storage.history[1]!.at).toBe(expiresAt)
  })
  it('H-02 만료된 것을 rollback으로 정리해도 만료가 남는다', async () => {
    const ctx = makeCtx({ config: { rollout: { lease: '30m' } } })
    await start(ctx, A, '--weight 5')
    ctx.clock.advance(45 * MIN)
    await cli(ctx, 'rollback')
    expect(rows(ctx)).toContain(`expire ${A} 5>0`)
  })
  it('H-03 교체는 버려진 릴리스와 그 비율을 적는다', async () => {
    const ctx = makeCtx()
    await start(ctx, A, '--weight 10')
    await start(ctx, B, '--weight 5 --replace')
    expect(rows(ctx)).toEqual([`canary ${A} ->10`, `replaced ${A} 10>0`, `canary ${B} ->5`])
    expect(ctx.storage.history[2]!.reason).toContain(`${A} 10%를 교체`)
    const h = await cli(ctx, 'history')
    expect(h.out).toContain('교체됨')
    expect(h.out).toContain('10% → 0%')
  })
  it('H-04 비율을 바꾸면 전 → 후로 남고, canary와 set에 사유를 적을 수 있다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, ['canary', '--id', A, '--skip-build', '--weight', '5', '--reason', '결제 개편'], { cwd })).code).toBe(0)
    expect((await cli(ctx, ['set', '25', A, '--reason', '오류율 정상'])).code).toBe(0)
    await cli(ctx, `rollback ${A}`)
    expect(rows(ctx)).toEqual([`canary ${A} ->5`, `set ${A} 5>25`, `rollback ${A} 25>0`])
    expect(ctx.storage.history.map((h) => h.reason)).toEqual(['결제 개편', '오류율 정상', '수동 롤백'])
    expect((await cli(ctx, 'history')).out).toContain('5% → 25%')
  })
  it('H-05 자동 진행이 정리한 만료도 만료된 시각으로 남는다', async () => {
    const ctx = makeCtx({ config: { rollout: { lease: '30m' } } })
    await start(ctx, A, '--weight 5')
    const expiresAt = new Date(ctx.store.channel!.expires! * 1000).toISOString()
    ctx.clock.advance(45 * MIN)
    await cli(ctx, 'tick')
    const e = ctx.storage.history.find((h) => h.action === 'expire')!
    expect(e).toMatchObject({ release: A, from: 5, weight: 0, at: expiresAt })
  })
})

describe('A7 같은 릴리스를 다시 시작하지 않는다', () => {
  it('H-10 canary --replace를 두 번 쳐도 비율이 처음으로 돌아가지 않는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const line = `canary --id ${A} --skip-build --weight 10 --replace`
    expect((await cli(ctx, line, { cwd })).code).toBe(0)
    await cli(ctx, `set 40 ${A}`)
    const salt = ctx.store.channel!.salt
    const r = await cli(ctx, line, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain(`kkanari set <비율> ${A}`)
    expect(r.last).toContain(`방문자: 아직 40%가 카나리 ${A}`)
    expect(ctx.store.channel).toMatchObject({ weight: 40, salt })
  })
  it('H-11 canary --release <나가는 것> --replace도 같다', async () => {
    const ctx = makeCtx({ channel: live(A, 40) })
    ctx.storage.metas.set(A, { id: A, app: 'shop', createdAt: new Date().toISOString(), actor: 't', files: 1, bytes: 1, digest: 'x' })
    const r = await cli(ctx, `canary --release ${A} --weight 10 --replace`)
    expect(r.code).toBe(3)
    expect(ctx.store.channel!.weight).toBe(40)
  })
})

describe('prune은 방금까지 방문자가 보던 릴리스를 지우지 않는다', () => {
  const RETENTION = { retention: { keep: 1, minAgeDays: 1 }, rollout: { lease: false as const } }
  it('H-20 며칠 나가던 카나리를 교체한 직후 prune --yes: 교체된 릴리스가 남는다', async () => {
    const ctx = makeCtx({ config: RETENTION })
    await start(ctx, 'old1', '--weight 100')
    ctx.clock.advance(3 * DAY)
    await start(ctx, 'new2', '--weight 5 --replace')
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(0)
    expect(ctx.storage.deleted).toEqual([])
    expect(ctx.storage.metas.has('old1')).toBe(true)
  })
  it('H-21 며칠 전에 만료된 것은 만료된 시각을 기준으로 본다 (그 뒤로 minAgeDays가 지났으면 지운다)', async () => {
    const ctx = makeCtx({ config: { retention: { keep: 1, minAgeDays: 1 }, rollout: { lease: '30m' } } })
    await start(ctx, 'old1', '--weight 100')
    ctx.clock.advance(3 * DAY)
    await start(ctx, 'new2', '--weight 5')
    expect((await cli(ctx, 'prune --yes')).code).toBe(0)
    expect(ctx.storage.deleted).toEqual(['old1'])
  })
  it('H-22 방금 만료된 것은 남는다', async () => {
    const ctx = makeCtx({ config: { retention: { keep: 1, minAgeDays: 1 }, rollout: { lease: '3d' } } })
    await start(ctx, 'old1', '--weight 100')
    ctx.clock.advance(3 * DAY + 5 * MIN)
    await start(ctx, 'new2', '--weight 5')
    expect((await cli(ctx, 'prune --yes')).code).toBe(0)
    expect(ctx.storage.deleted).toEqual([])
  })
})
