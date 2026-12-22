/**
 * 대상 지정 배포 (링 배포): 사내 먼저 → 비율 → 승인, 특정 대상 고정 (G)
 */
import type { ChannelState } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import { FUNCTION_SIZE_LIMIT, buildFunctionCode, parseState, serializeState } from '@kkanari/edge'
import { canonical } from '../src/commands/doctor.js'
import { prune } from '../src/commands/releases.js'
import { runAction } from '../src/commands/run.js'
import { toEdgeOptions, validateConfig } from '../src/core/config.js'
import { decide } from '../src/core/planner.js'
import { KVS_VALUE_LIMIT, applyAction, emptyRollout, type Action, type RolloutState } from '../src/core/state.js'
import { CANARY, MIN, STABLE, baseConfig, makeCtx, resolveConfig } from './helpers.js'

const NOW = new Date('2026-12-20T01:00:00.000Z')
const segments = {
  internal: { ip: ['203.0.113.0/24'] },
  'app-old': { userAgent: 'MyApp/[0-5]\\.' },
}
const ring = {
  segments,
  rollout: {
    steps: [
      { segments: ['internal'], pause: '1d' as const },
      { weight: 5, pause: '30m' as const },
      { weight: 25, pause: '1h' as const },
      { weight: 100, approval: true },
    ],
  },
}
const config = resolveConfig(ring)
const ctx = { config, now: NOW, actor: 'tester' }

const idle: ChannelState = { stable: STABLE, canary: null, weight: 0, salt: STABLE, previews: [], segments: [], fixed: {} }
const progressing = (step: number | null, patch: Partial<RolloutState> = {}): RolloutState => ({
  ...emptyRollout(),
  canary: CANARY,
  phase: 'progressing',
  step,
  startedAt: NOW.toISOString(),
  stepStartedAt: NOW.toISOString(),
  ...patch,
})
const apply = (channel: ChannelState | null, rollout: RolloutState, action: Action) => {
  const out = applyAction(channel, rollout, action, ctx)
  if (!out.ok) throw new Error(`${out.code}: ${out.message}`)
  return out
}
const errorsOf = (patch: object) => {
  const res = validateConfig({ ...baseConfig, ...patch })
  return res.ok ? [] : res.errors.map((e) => e.path)
}

describe('설정 (G)', () => {
  it('대상 정의와 단계가 풀린다. 켜진 대상은 누적된다', () => {
    expect(config.segments).toEqual(segments)
    expect(config.rollout.steps.map((s) => [s.weight, s.segments])).toEqual([
      [0, ['internal']],
      [5, ['internal']],
      [25, ['internal']],
      [100, ['internal']],
    ])
  })
  it('잘못된 대상 정의를 위치와 함께 거절한다', () => {
    expect(errorsOf({ segments: { Internal: { ip: ['10.0.0.0/8'] } } })).toEqual(['segments.Internal'])
    expect(errorsOf({ segments: { a: { ip: ['10.0.0.0/33'] } } })).toEqual(['segments.a.ip[0]'])
    // 읽을 수 없는 정규식은 버려지므로 조건이 하나도 없다는 오류도 함께 난다
    expect(errorsOf({ segments: { a: { userAgent: '(' } } })).toEqual(['segments.a.userAgent', 'segments.a'])
    expect(errorsOf({ segments: { a: {} } })).toEqual(['segments.a'])
    expect(errorsOf({ segments: { a: { header: { name: 'x qa', value: '1' } } } })).toEqual(['segments.a.header.name'])
    expect(errorsOf({ segments: { a: { ip: ['10.0.0.0/8'], country: 'KR' } } })).toEqual(['segments.a.country'])
    const many = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`s${i}`, { ip: ['10.0.0.1'] }]))
    expect(errorsOf({ segments: many })).toEqual(['segments'])
  })
  it('IPv6 대역은 거절하고 대신 쓸 조건을 알려 준다 (조용히 무시하면 사내 대상이 빠진 것을 알 수 없다)', () => {
    for (const ip of ['2001:db8::/32', '::1', 'fe80::1/64', '::ffff:10.0.0.1']) {
      const res = validateConfig({ ...baseConfig, segments: { internal: { ip: ['10.0.0.0/8', ip] } } })
      expect(res.ok, ip).toBe(false)
      if (!res.ok) {
        expect(res.errors[0]).toMatchObject({ path: 'segments.internal.ip[1]' })
        expect(res.errors[0]!.message).toContain('IPv6')
        expect(res.errors[0]!.message).toContain('헤더나 쿠키')
      }
    }
    expect(validateConfig({ ...baseConfig, segments: { internal: { ip: ['10.0.0.0/8', '203.0.113.7'] } } }).ok).toBe(true)
  })
  it('개수 안이어도 엣지 함수 크기(10KB)를 넘으면 거절한다 (실측 준비 중 발견)', () => {
    const big = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [
        `seg-${i}`,
        { ip: [`10.${i}.0.0/16`, `10.${i + 10}.0.0/16`], userAgent: `Partner${i}App/[0-9]+\\.|${'x'.repeat(160)}`, header: { name: `x-team-${i}`, value: 'v'.repeat(200) }, cookie: { name: `team_${i}`, value: 'c'.repeat(200) } },
      ]),
    )
    const res = validateConfig({ ...baseConfig, segments: big })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.errors[0]).toMatchObject({ path: 'segments' })
    if (!res.ok) expect(res.errors[0]!.message).toContain('10240B')
  })
  it('검증을 통과한 설정은 어떤 조합이든 두 함수 모두 한도 안에 만들어진다 (무작위 300개)', () => {
    let seed = 7
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n)
    let accepted = 0
    for (let k = 0; k < 300; k++) {
      const segs: Record<string, object> = {}
      for (let i = 0; i < 1 + rand(6); i++) {
        const rule: Record<string, unknown> = {}
        if (rand(2)) rule.ip = Array.from({ length: 1 + rand(2) }, (_, j) => `10.${i}.${j}.0/${8 + rand(25)}`)
        if (rand(2) || !rule.ip) rule.userAgent = `App${i}/[0-${rand(10)}]\\.`.repeat(1 + rand(4))
        if (rand(3) === 0) rule.header = { name: `x-team-${i}`, value: 'on'.repeat(1 + rand(5)) }
        segs[`s${'x'.repeat(rand(20))}${i}`] = rule
      }
      const res = validateConfig({ ...baseConfig, segments: segs, routing: { mode: 'spa', pagePatterns: Array.from({ length: rand(5) }, (_, j) => `/p${j}/*`) } })
      if (!res.ok) continue
      accepted++
      for (const kind of ['viewer-request', 'viewer-response'] as const) {
        const code = buildFunctionCode(kind, toEdgeOptions(res.config, 'f'.repeat(32)))
        expect(Buffer.byteLength(code)).toBeLessThanOrEqual(FUNCTION_SIZE_LIMIT)
      }
    }
    // 대부분은 통과해야 의미 있는 시험이다
    expect(accepted).toBeGreaterThan(100)
  })
  it('KVS 값 크기 검사를 통과한 상태는 엣지가 그대로 읽는다', () => {
    const names = Array.from({ length: 6 }, (_, i) => `segment-name-that-is-lo${i}`)
    const c = resolveConfig({ segments: Object.fromEntries(names.map((n) => [n, { ip: ['10.0.0.1'] }])) })
    let ch: ChannelState = { ...idle }
    for (const [i, n] of names.entries()) {
      const out = applyAction(ch, emptyRollout(), { type: 'fix', segment: n, release: `fixed-release-number-that-is-lo${i}` }, { ...ctx, config: c })
      if (!out.ok) break
      ch = out.channel ?? ch
      // 쓸 수 있다고 한 값은 엣지가 같은 값으로 읽는다
      expect(parseState(serializeState(ch))).toEqual(ch)
    }
    expect(Object.keys(ch.fixed).length).toBeGreaterThan(3)
  })
  it('IP 대역은 모두 합쳐 12개까지다 (엣지 함수 실행량 한도, 실측)', () => {
    const seg = (n: number) => ({ a: { ip: Array.from({ length: n }, (_, i) => `10.0.${i}.0/24`) } })
    expect(errorsOf({ segments: seg(12) })).toEqual([])
    expect(errorsOf({ segments: seg(13) })).toEqual(['segments'])
  })
  it('경로 glob은 합쳐 50개까지다 (엣지 함수 실행량 한도)', () => {
    const globs = (n: number) => Array.from({ length: n }, (_, i) => `/p${i}/*`)
    expect(errorsOf({ routing: { mode: 'spa', pagePatterns: globs(48) } })).toEqual(['routing'])
    expect(errorsOf({ routing: { mode: 'spa', pagePatterns: globs(40) } })).toEqual([])
  })
  it('단계: 정의에 없는 대상, 이미 켠 대상, 대상 없는 0%를 거절한다', () => {
    const steps = (s: unknown[]) => errorsOf({ segments, rollout: { steps: s } })
    expect(steps([{ segments: ['ghost'] }])).toEqual(['rollout.steps[0].segments[0]'])
    expect(steps([{ segments: ['internal'] }, { segments: ['internal'], weight: 5 }])).toEqual(['rollout.steps[1].segments'])
    expect(steps([{ weight: 0 }])).toEqual(['rollout.steps[0].weight'])
    // 대상을 켜는 단계는 앞 단계와 비율이 같아도 된다. 작아지면 안 된다
    expect(steps([{ weight: 5 }, { segments: ['internal'] }, { weight: 25 }])).toEqual([])
    expect(steps([{ weight: 5 }, { segments: ['internal'], weight: 1 }])).toEqual(['rollout.steps[1].weight'])
  })
  it('대상이 없으면 엣지 옵션 모양이 예전과 같다 (doctor 비교, IaC 기본값)', () => {
    expect(toEdgeOptions(resolveConfig(), 's')).not.toHaveProperty('segments')
    expect(toEdgeOptions(config, 's').segments).toEqual(segments)
  })
  it('doctor는 키 순서와 상관없이 비교한다 (Terraform jsonencode는 키를 정렬한다)', () => {
    expect(canonical({ internal: { ip: ['a'] }, 'app-old': { userAgent: 'x' } })).toBe(
      canonical({ 'app-old': { userAgent: 'x' }, internal: { ip: ['a'] } }),
    )
    expect(canonical({ a: { ip: ['1', '2'] } })).not.toBe(canonical({ a: { ip: ['2', '1'] } }))
  })
})

describe('상태 전이 (G)', () => {
  it('G-20 첫 단계가 대상만 켜면 비율 0 + 대상', () => {
    const out = apply(idle, emptyRollout(), { type: 'deploy', release: CANARY })
    expect(out.channel).toMatchObject({ canary: CANARY, weight: 0, segments: ['internal'] })
    expect(out.rollout).toMatchObject({ step: 0, phase: 'progressing' })
  })
  it('G-21 다음 단계로 가도 켜진 대상이 남는다', () => {
    const ch = { ...idle, canary: CANARY, salt: CANARY, segments: ['internal'] }
    const out = apply(ch, progressing(0), { type: 'advance', toStep: 1 })
    expect(out.channel).toMatchObject({ weight: 5, segments: ['internal'] })
  })
  it('G-22 대상을 켜는 단계는 알림과 기록에 대상 이름을 남긴다', () => {
    const c = resolveConfig({ segments, rollout: { steps: [{ weight: 5 }, { segments: ['internal'] }, { weight: 50 }] } })
    const ch = { ...idle, canary: CANARY, salt: CANARY, weight: 5 }
    const out = applyAction(ch, progressing(0), { type: 'advance', toStep: 1 }, { ...ctx, config: c })
    if (!out.ok) throw new Error(out.message)
    expect(out.channel).toMatchObject({ weight: 5, segments: ['internal'] })
    expect(out.events[0]).toMatchObject({ type: 'weight-changed', from: 5, to: 5, segments: ['internal'] })
    expect(out.rollout.history.at(-1)).toMatchObject({ reason: '대상 internal 켬' })
  })
  it('G-23 rollback·promote·revert는 켜진 대상을 끄고, 고정은 남긴다', () => {
    const ch: ChannelState = { ...idle, canary: CANARY, salt: CANARY, weight: 5, segments: ['internal'], fixed: { 'app-old': 'old1' } }
    expect(apply(ch, progressing(1), { type: 'rollback', reason: 'x' }).channel).toMatchObject({ segments: [], fixed: { 'app-old': 'old1' } })
    expect(apply(ch, progressing(1), { type: 'promote' }).channel).toMatchObject({ stable: CANARY, segments: [], fixed: { 'app-old': 'old1' } })
    const reverted = apply(ch, progressing(1, { previousStable: 'prev1' }), { type: 'revert' })
    expect(reverted.channel).toMatchObject({ stable: 'prev1', segments: [], fixed: { 'app-old': 'old1' } })
  })
  it('G-24 segment on/off: 정의된 대상만, canary가 있을 때만. 자동 진행은 멈춘다', () => {
    const ch = { ...idle, canary: CANARY, salt: CANARY, weight: 5 }
    const on = apply(ch, progressing(1), { type: 'segment', name: 'app-old', on: true })
    expect(on.channel?.segments).toEqual(['app-old'])
    expect(on.rollout.step).toBeNull()
    expect(on.events).toEqual([{ type: 'segment-changed', release: CANARY, segment: 'app-old', on: true }])
    expect(apply({ ...ch, segments: ['app-old'] }, progressing(1), { type: 'segment', name: 'app-old', on: true }).noop).toBe(true)
    expect(applyAction(ch, progressing(1), { type: 'segment', name: 'ghost', on: true }, ctx)).toMatchObject({ ok: false, code: 'invalid' })
    expect(applyAction(idle, emptyRollout(), { type: 'segment', name: 'internal', on: true }, ctx)).toMatchObject({ ok: false, code: 'conflict' })
  })
  it('G-25 fix/unfix: 릴리스가 있어야 하고, 카나리와 따로 유지된다', () => {
    const out = apply(idle, emptyRollout(), { type: 'fix', segment: 'app-old', release: 'old1' })
    expect(out.channel?.fixed).toEqual({ 'app-old': 'old1' })
    expect(out.requiresReleases).toEqual(['old1'])
    expect(out.events).toEqual([{ type: 'fixed', segment: 'app-old', release: 'old1' }])
    const deployed = apply(out.channel, emptyRollout(), { type: 'deploy', release: CANARY })
    expect(deployed.channel?.fixed).toEqual({ 'app-old': 'old1' })
    const un = apply(out.channel, emptyRollout(), { type: 'unfix', segment: 'app-old' })
    expect(un.channel?.fixed).toEqual({})
    expect(apply(idle, emptyRollout(), { type: 'unfix', segment: 'app-old' }).noop).toBe(true)
    expect(applyAction(idle, emptyRollout(), { type: 'fix', segment: 'app-old', release: 'canary' }, ctx)).toMatchObject({ ok: false })
  })
  it('G-26 KVS 값이 1KB를 넘을 변경은 거절한다', () => {
    const names = Array.from({ length: 6 }, (_, i) => `segment-name-that-is-lo${i}`) // 24자
    const c = resolveConfig({ segments: Object.fromEntries(names.map((n) => [n, { ip: ['10.0.0.1'] }])) })
    const previews = Array.from({ length: 10 }, (_, i) => `preview-release-number-that-is-${i}`) // 32자
    const fixed = Object.fromEntries(names.slice(0, 5).map((n, i) => [n, `fixed-release-number-that-is-lo${i}`]))
    const big = { ...idle, stable: 's'.repeat(32), canary: 'c'.repeat(32), salt: 'c'.repeat(32), weight: 5, segments: names, previews, fixed }
    const out = applyAction(big, emptyRollout(), { type: 'fix', segment: names[5]!, release: 'y'.repeat(32) }, { ...ctx, config: c })
    expect(out).toMatchObject({ ok: false, code: 'invalid' })
    if (!out.ok) expect(out.message).toContain(`${KVS_VALUE_LIMIT}B`)
  })
})

describe('자동 진행 (G)', () => {
  const guarded = resolveConfig({
    ...ring,
    guard: { provider: { type: 'sentry', org: 'o', project: 'p' }, rules: [{ metric: 'errorRate', max: 0.05 }] },
  })
  const ch = { ...idle, canary: CANARY, salt: CANARY, segments: ['internal'] }
  const insufficient = {
    status: 'insufficient',
    samples: 30,
    need: 200,
    canary: { samples: 30, errored: 0, issueIds: [] },
    stable: { samples: 9000, errored: 10, issueIds: [] },
  } as const
  const after = (min: number) => new Date(NOW.getTime() + min * MIN)

  it('G-30 대상만 켠 단계는 표본이 적어도 시간이 지나면 넘어간다', () => {
    expect(decide(ch, progressing(0), insufficient, guarded, after(60)).action).toBeNull()
    expect(decide(ch, progressing(0), insufficient, guarded, after(24 * 60)).action).toEqual({ type: 'advance', toStep: 1 })
  })
  it('G-31 비율이 있는 단계에서는 지금처럼 표본 부족이면 멈춘다', () => {
    expect(decide({ ...ch, weight: 5 }, progressing(1), insufficient, guarded, after(600)).action).toBeNull()
  })
  it('G-32 대상만 켠 단계에서도 규칙 위반이면 롤백한다', () => {
    const fail = {
      status: 'fail',
      canary: { samples: 300, errored: 60, issueIds: [] },
      stable: { samples: 9000, errored: 10, issueIds: [] },
      rule: { metric: 'errorRate', max: 0.05 },
      detail: '오류율 초과',
    } as const
    expect(decide(ch, progressing(0), fail, guarded, after(1)).action).toMatchObject({ type: 'rollback', auto: true })
  })
})

describe('명령 (G)', () => {
  it('G-40 fix는 릴리스가 저장소에 있어야 한다', async () => {
    const t = makeCtx({ config: ring })
    const missing = await runAction(t, { type: 'fix', segment: 'app-old', release: 'nope' })
    expect(missing.ok).toBe(false)
    const ok = await runAction(t, { type: 'fix', segment: 'app-old', release: CANARY })
    expect(ok.ok).toBe(true)
    expect(t.store.state?.fixed).toEqual({ 'app-old': CANARY })
  })
  it('G-41 prune은 고정된 릴리스를 지우지 않는다', async () => {
    const t = makeCtx({
      config: { ...ring, retention: { keep: 1, minAgeDays: 0 } },
      channel: { ...idle, fixed: { 'app-old': 'old-app' } },
      releases: [],
    })
    const ago = (d: number) => new Date(t.clock.now().getTime() - d * 86_400_000).toISOString()
    t.storage.seed(STABLE, ago(1)).seed('old-app', ago(200)).seed('old-x', ago(300))
    const res = await prune(t)
    if (!res.ok) throw new Error(res.message)
    expect(res.data.removed).toEqual(['old-x'])
    expect(res.data.kept.find((k) => k.id === 'old-app')?.why).toBe('대상 app-old 고정')
  })
})
