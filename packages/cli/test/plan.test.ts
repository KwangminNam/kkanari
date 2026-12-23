import { describe, expect, it } from 'vitest'
import { tick } from '../src/commands/tick.js'
import { canaryCommand } from '../src/core/actions.js'
import { validateConfig, type CanaryConfig } from '../src/core/config.js'
import { formatStatus, nextCommands } from '../src/format.js'
import { status } from '../src/commands/basic.js'
import { A, B, HOUR, MIN, T0_SEC, baseConfig, cli, makeCtx, makeDist, type TestCtx } from './helpers.js'

const ROLLOUT = {
  steps: [{ weight: 5, pause: '30m' }, { weight: 25, pause: '1h' }, { weight: 50 }],
  plans: {
    fast: [{ weight: 20, pause: '5m' }, { weight: 50 }],
    slow: [{ weight: 1, pause: '1d' }, { weight: 5, pause: '1d' }, { weight: 25, approval: true }],
  },
  lease: '24h',
} as const

const ctxWithPlans = (): TestCtx => makeCtx({ config: { rollout: ROLLOUT as never } })
const run = (ctx: TestCtx) => {
  const r = ctx.store.run
  if (r.kind !== 'run') throw new Error(`진행 상태가 없다: ${r.kind}`)
  return r.run
}
const errorsOf = (rollout: unknown) => {
  const res = validateConfig({ ...baseConfig, rollout } as CanaryConfig)
  return res.ok ? [] : res.errors.map((e) => `${e.path}: ${e.message}`)
}

describe('일정 고르기: 설정', () => {
  it('P-01 plans가 없는 설정은 그대로 동작한다', () => {
    expect(errorsOf({ steps: [{ weight: 5 }, { weight: 50 }] })).toEqual([])
    expect(errorsOf(undefined)).toEqual([])
  })
  it('P-02 이름 붙인 일정에도 기본 일정과 같은 규칙을 쓴다 (비율은 커져야 한다)', () => {
    const errs = errorsOf({ plans: { fast: [{ weight: 50 }, { weight: 20 }] } })
    expect(errs).toHaveLength(1)
    expect(errs[0]).toContain('rollout.plans.fast[1].weight')
    expect(errorsOf({ plans: { fast: [] } })[0]).toContain('rollout.plans.fast')
    expect(errorsOf({ plans: { fast: [{ weight: 5, segments: ['nobody'] }] } })[0]).toContain('segments에 정의되지 않은 대상')
  })
  it("P-03 'default'와 규칙에 맞지 않는 이름은 받지 않는다", () => {
    expect(errorsOf({ plans: { default: [{ weight: 5 }] } })[0]).toContain("'default'는 이름으로 쓸 수 없다")
    for (const name of ['Fast', 'a b', '-x', 'x'.repeat(25), 'fast!']) {
      expect(errorsOf({ plans: { [name]: [{ weight: 5 }] } }), name).toHaveLength(1)
    }
    expect(errorsOf({ plans: { 'hot-fix-2': [{ weight: 5 }] } })).toEqual([])
  })
  it('P-04 steps 없이 plans만 있어도 된다. --plan 없이 시작하면 시작 비율(5%)로 수동이다', async () => {
    const ctx = makeCtx({ config: { rollout: { plans: ROLLOUT.plans, lease: '24h' } as never } })
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd })).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ weight: 5 })
    expect(run(ctx)).toMatchObject({ plan: null, planName: null, step: null })
  })
})

describe('일정 고르기: 시작', () => {
  it('P-10 --plan fast는 fast의 단계를 KVS에 적고 그 첫 단계로 시작한다', async () => {
    const ctx = ctxWithPlans()
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --plan fast`, { cwd })
    expect(r.code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 20 })
    expect(run(ctx)).toMatchObject({ planName: 'fast', step: 0 })
    expect(run(ctx).plan?.map((s) => [s.weight, s.pauseSec])).toEqual([[20, 300], [50, 0]])
  })
  it('P-11 --plan 없이는 기본 일정이다 (지금과 같다)', async () => {
    const ctx = ctxWithPlans()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd })).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ weight: 5 })
    expect(run(ctx)).toMatchObject({ planName: 'default' })
    expect(run(ctx).plan?.map((s) => s.weight)).toEqual([5, 25, 50])
  })
  it('P-12 없는 이름이면 빌드도 업로드도 하지 않고 2로 끝난다. 쓸 수 있는 이름을 보여 준다', async () => {
    const ctx = ctxWithPlans()
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --plan fsat`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain("일정 'fsat'이 설정에 없다")
    expect(r.err).toContain('fast, slow')
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.store.channel!.canary).toBeNull()
    expect(ctx.store.calls).toBe(0)
  })
  it('P-13 이름 붙인 일정이 하나도 없으면 그렇다고 말한다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --plan fast`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('rollout.plans에 이름 붙인 일정이 하나도 없다')
  })
  it('P-14 --plan과 --weight를 함께 쓰면 2로 끝난다', async () => {
    const ctx = ctxWithPlans()
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --plan fast --weight 10`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('--plan과 --weight는 함께 쓸 수 없다')
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.store.calls).toBe(0)
  })
  it('P-15 빈 값(--plan=)과 --plan default는 2로 끝난다', async () => {
    const ctx = ctxWithPlans()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, ['canary', '--id', A, '--skip-build', '--plan='], { cwd })).code).toBe(2)
    const r = await cli(ctx, `canary --id ${A} --skip-build --plan default`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('--plan 없이 시작한다')
    expect(ctx.store.channel!.canary).toBeNull()
  })
  it('P-16 첫 단계에 승인이 있는 일정은 0%로 올려 두고 기다린다', async () => {
    const ctx = makeCtx({ config: { rollout: { plans: { gated: [{ weight: 10, approval: true }, { weight: 50 }] }, lease: '24h' } as never } })
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build --plan gated`, { cwd })).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ weight: 0 })
    expect(run(ctx)).toMatchObject({ planName: 'gated', phase: 'awaiting-approval', step: -1 })
  })
  it('P-17 --plan fast --replace는 진행 중인 카나리를 새 릴리스와 새 일정으로 바꾼다', async () => {
    const ctx = ctxWithPlans()
    expect((await cli(ctx, `canary --id ${A} --skip-build --plan slow`, { cwd: makeDist(A).cwd })).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 1 })
    // --replace 없이는 진행 중인 카나리의 일정이 바뀌지 않는다
    const refused = await cli(ctx, `canary --id ${B} --skip-build --plan fast`, { cwd: makeDist(B).cwd })
    expect(refused.code).toBe(3)
    expect(run(ctx)).toMatchObject({ canary: A, planName: 'slow' })
    expect((await cli(ctx, `canary --id ${B} --skip-build --plan fast --replace --yes`, { cwd: makeDist(B).cwd })).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: B, weight: 20 })
    expect(run(ctx)).toMatchObject({ canary: B, planName: 'fast' })
  })
  it('P-18 --watch는 고른 일정의 대기 시간으로 지켜볼 수 있는지 본다 (기본 일정이 아니라)', async () => {
    const ctx = ctxWithPlans()
    const { cwd } = makeDist(A)
    // slow는 대기 시간이 2일이다. 기본 일정(1시간 30분)이라면 2시간 안에 들어간다
    const r = await cli(ctx, `canary --id ${A} --skip-build --plan slow --watch --timeout 2h`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('2880분')
    expect(ctx.store.channel!.canary).toBeNull()
  })
})

describe('일정 고르기: 진행', () => {
  it('P-20 tick은 고른 일정의 단계와 대기 시간을 따른다', async () => {
    const ctx = ctxWithPlans()
    expect((await cli(ctx, `canary --id ${A} --skip-build --plan fast`, { cwd: makeDist(A).cwd })).code).toBe(0)
    ctx.clock.advance(4 * MIN)
    expect((await tick(ctx)).did).toBe('nothing')
    ctx.clock.advance(2 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
    // 기본 일정이었다면 30분 뒤 25%다
    expect(ctx.store.channel).toMatchObject({ weight: 50 })
  })
  it('P-21 진행 중에 설정에서 그 일정을 고치거나 지워도 시작할 때의 단계를 따른다', async () => {
    const ctx = ctxWithPlans()
    expect((await cli(ctx, `canary --id ${A} --skip-build --plan fast`, { cwd: makeDist(A).cwd })).code).toBe(0)
    Object.assign(ctx, { config: makeCtx({ config: { rollout: { steps: [{ weight: 90 }], lease: '24h' } as never } }).config })
    ctx.clock.advance(6 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
    expect(ctx.store.channel).toMatchObject({ weight: 50 })
  })
})

describe('일정 고르기: 보여 주기와 안내 (R5)', () => {
  it('P-30 status에 일정 이름이 나온다. 기본 일정은 이름을 붙이지 않는다', async () => {
    const ctx = ctxWithPlans()
    expect((await cli(ctx, `canary --id ${A} --skip-build --plan slow`, { cwd: makeDist(A).cwd })).code).toBe(0)
    const named = await cli(ctx, 'status')
    expect(named.out).toContain('slow: 1% → 5% → 25%')
    const json = JSON.parse((await cli(ctx, 'status --json')).out)
    expect(json.planName).toBe('slow')

    const base = ctxWithPlans()
    expect((await cli(base, `canary --id ${A} --skip-build`, { cwd: makeDist(A).cwd })).code).toBe(0)
    const out = (await cli(base, 'status')).out
    expect(out).toContain('(5% → 25% → 50%)')
    expect(out).not.toContain('default')
  })
  it('P-31 유효 시간이 지난 뒤 안내된 명령을 그대로 치면 같은 일정으로 처음부터 시작한다 (1%이지 5%가 아니다)', async () => {
    const ctx = ctxWithPlans()
    expect((await cli(ctx, `canary --id ${A} --skip-build --plan slow`, { cwd: makeDist(A).cwd })).code).toBe(0)
    ctx.clock.advance(25 * HOUR)
    const s = await status(ctx)
    if (!s.ok) throw new Error(s.message)
    expect(s.data.live).toBe(false)
    const cmd = nextCommands(s.data)[0]!.command
    expect(cmd).toBe(`kkanari canary --release ${A} --plan slow`)
    expect(formatStatus(s.data, T0_SEC + 25 * 3600)).toContain(cmd)
    expect((await cli(ctx, cmd)).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 1 })
    expect(run(ctx)).toMatchObject({ planName: 'slow', step: 0 })
  })
  it('P-32 기본 일정으로 시작했으면 안내에 --weight를 붙이지 않는다 (붙이면 일정 없이 수동이 된다)', async () => {
    const ctx = ctxWithPlans()
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd: makeDist(A).cwd })).code).toBe(0)
    ctx.clock.advance(25 * HOUR)
    const s = await status(ctx)
    if (!s.ok) throw new Error(s.message)
    const cmd = nextCommands(s.data)[0]!.command
    expect(cmd).toBe(`kkanari canary --release ${A}`)
    expect((await cli(ctx, cmd)).code).toBe(0)
    expect(run(ctx)).toMatchObject({ planName: 'default', step: 0 })
  })
  it('P-33 --weight로 시작했으면 안내에 그 비율을 붙인다', async () => {
    const ctx = ctxWithPlans()
    expect((await cli(ctx, `canary --id ${A} --skip-build --weight 2`, { cwd: makeDist(A).cwd })).code).toBe(0)
    ctx.clock.advance(25 * HOUR)
    const s = await status(ctx)
    if (!s.ok) throw new Error(s.message)
    expect(nextCommands(s.data)[0]!.command).toBe(`kkanari canary --release ${A} --weight 2`)
  })
  it('P-34 사이트 주소로 받지 못해 멈췄을 때 이어 갈 명령에 --plan이 그대로 붙는다', async () => {
    const ctx = ctxWithPlans()
    const real = ctx.fetch
    ctx.fetch = async () => ({ status: 403, headers: {}, body: Buffer.from('') })
    const r = await cli(ctx, `canary --id ${A} --skip-build --plan slow`, { cwd: makeDist(A).cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain(`kkanari canary --release ${A} --plan slow`)
    ctx.fetch = real
    expect((await cli(ctx, /kkanari canary --release \S+ --plan \S+/.exec(r.err)![0])).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ weight: 1 })
  })
  it('P-35 안내 명령은 비율과 일정을 함께 붙이지 않는다', () => {
    expect(canaryCommand({ release: A, plan: 'slow', weight: 3 })).toBe(`kkanari canary --release ${A} --weight 3`)
    expect(canaryCommand({ release: A, plan: 'default' })).toBe(`kkanari canary --release ${A}`)
    expect(canaryCommand({})).toBe('kkanari canary')
  })
})
