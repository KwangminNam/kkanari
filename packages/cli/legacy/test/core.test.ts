import type { ChannelState } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import { parseDuration, validateConfig } from '../src/core/config.js'
import { binomialUpperTail, evaluate, type ReleaseStats } from '../src/core/guard.js'
import { decide, guardWindow } from '../src/core/planner.js'
import { applyAction, emptyRollout, reconcile, type Action, type RolloutState } from '../src/core/state.js'
import { CANARY, MIN, STABLE, baseConfig, resolveConfig } from './helpers.js'

const NOW = new Date('2026-12-20T01:00:00.000Z')
const config = resolveConfig()
const ctx = { config, now: NOW, actor: 'tester' }

const idle: ChannelState = { stable: STABLE, canary: null, weight: 0, salt: STABLE, previews: [], segments: [], fixed: {} }
const at = (weight: number): ChannelState => ({ stable: STABLE, canary: CANARY, weight, salt: CANARY, previews: [], segments: [], fixed: {} })
const progressing = (step: number | null, patch: Partial<RolloutState> = {}): RolloutState => ({
  ...emptyRollout(),
  canary: CANARY,
  phase: 'progressing',
  step,
  startedAt: NOW.toISOString(),
  stepStartedAt: NOW.toISOString(),
  ...patch,
})
const apply = (channel: ChannelState | null, rollout: RolloutState, action: Action, c = ctx) => {
  const out = applyAction(channel, rollout, action, c)
  if (!out.ok) throw new Error(`${out.code}: ${out.message}`)
  return out
}

describe('설정 검증', () => {
  it('기본값을 채운다', () => {
    const res = validateConfig({ ...baseConfig, rollout: undefined })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.config.routing).toMatchObject({ mode: 'spa', trailingSlash: false })
    expect(res.config.provider).toMatchObject({ prefix: 'releases', key: 'state', distributionId: null })
    expect(res.config.sticky).toMatchObject({ cookie: '__cv', maxAgeDays: 30 })
    expect(res.config.rollout).toEqual({ steps: [], initialWeight: 5 })
    expect(res.config.guard).toBeNull()
    expect(res.config.retention).toEqual({ keep: 10, minAgeDays: 7 })
  })
  it('기간 형식', () => {
    expect(parseDuration('30m')).toBe(30 * MIN)
    expect(parseDuration('1h')).toBe(60 * MIN)
    expect(parseDuration('1d')).toBe(1440 * MIN)
    expect(parseDuration('90s')).toBe(90_000)
    expect(parseDuration('abc')).toBeNull()
    expect(parseDuration(30)).toBeNull()
  })
  it('T-18 steps가 비었거나, 커지지 않거나, 100을 넘으면 거부하고 위치를 알려 준다', () => {
    const paths = (steps: unknown) => {
      const res = validateConfig({ ...baseConfig, rollout: { steps } })
      return res.ok ? [] : res.errors.map((e) => e.path)
    }
    expect(paths([])).toEqual(['rollout.steps'])
    expect(paths([{ weight: 25 }, { weight: 5 }])).toEqual(['rollout.steps[1].weight'])
    expect(paths([{ weight: 5 }, { weight: 5 }])).toEqual(['rollout.steps[1].weight'])
    expect(paths([{ weight: 101 }])).toEqual(['rollout.steps[0].weight'])
    expect(paths([{ weight: 0 }])).toEqual(['rollout.steps[0].weight'])
    expect(paths([{ weight: 5, pause: '5 minutes' }])).toEqual(['rollout.steps[0].pause'])
    expect(paths([{ weight: 0.5 }, { weight: 5 }, { weight: 100 }])).toEqual([])
  })
  it('Sec-09 자격증명 필드와 모르는 항목은 거부한다', () => {
    const res = validateConfig({
      ...baseConfig,
      provider: { ...baseConfig.provider, secretAccessKey: 'AKIA...', accessKeyId: 'x' },
      guard: { provider: { type: 'sentry', org: 'o', project: 'p', token: 'sntrys_xxx' }, rules: [{ metric: 'errorRate', max: 0.05 }] },
      typo: 1,
    })
    expect(res.ok).toBe(false)
    if (res.ok) return
    const byPath = Object.fromEntries(res.errors.map((e) => [e.path, e.message]))
    expect(byPath['provider.secretAccessKey']).toContain('자격증명')
    expect(byPath['guard.provider.token']).toContain('자격증명')
    expect(byPath['provider.accessKeyId']).toContain('알 수 없는')
    expect(byPath['typo']).toContain('알 수 없는')
  })
  it('필수 항목과 형식', () => {
    const res = validateConfig({ app: '', provider: { type: 'aws', region: 'r', bucket: 'b', kvsArn: 'nope', prefix: '/releases/' }, build: {} })
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.errors.map((e) => e.path).sort()).toEqual(
      ['app', 'build.command', 'build.outDir', 'provider.kvsArn', 'provider.prefix'].sort(),
    )
  })
  it('guard 규칙 기본값', () => {
    const c = resolveConfig({
      guard: { provider: { type: 'sentry', org: 'o', project: 'p' }, rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }] },
    })
    expect(c.guard).toMatchObject({ minSamples: 200, windowMs: null, confidence: 0.95, onFail: 'rollback' })
    expect(c.guard!.rules[0]).toMatchObject({ minErrorRate: 0.005 })
    expect(c.guard!.provider).toMatchObject({ tokenEnv: 'SENTRY_AUTH_TOKEN' })
  })
})

describe('상태 전이 applyAction', () => {
  it('D-10 첫 배포는 바로 stable', () => {
    const out = apply(null, emptyRollout(), { type: 'deploy', release: STABLE })
    expect(out.channel).toEqual(idle)
    expect(out.stableChangedTo).toBe(STABLE)
    expect(out.rollout.phase).toBe('idle')
    expect(out.events.map((e) => e.type)).toEqual(['promoted'])
  })
  it('D-01 배포는 첫 단계 비율로 시작하고 salt를 바꾼다', () => {
    const out = apply(idle, emptyRollout(), { type: 'deploy', release: CANARY })
    expect(out.channel).toEqual(at(5))
    expect(out.rollout).toMatchObject({ canary: CANARY, phase: 'progressing', step: 0 })
    expect(out.requiresReleases).toEqual([CANARY, STABLE])
    expect(out.stableChangedTo).toBeNull()
  })
  it('steps가 없으면 initialWeight로 시작하고 수동이다', () => {
    const c = { ...ctx, config: resolveConfig({ rollout: undefined }) }
    const out = apply(idle, emptyRollout(), { type: 'deploy', release: CANARY }, c)
    expect(out.channel?.weight).toBe(5)
    expect(out.rollout.step).toBeNull()
  })
  it('--weight를 직접 주면 수동 조작으로 본다', () => {
    const out = apply(idle, emptyRollout(), { type: 'deploy', release: CANARY, weight: 10 })
    expect(out.channel?.weight).toBe(10)
    expect(out.rollout.step).toBeNull()
  })
  it('첫 단계가 approval이면 0%로 올려 두고 승인을 기다린다', () => {
    const c = { ...ctx, config: resolveConfig({ rollout: { steps: [{ weight: 10, approval: true }, { weight: 100 }] } }) }
    const out = apply(idle, emptyRollout(), { type: 'deploy', release: CANARY }, c)
    expect(out.channel?.weight).toBe(0)
    expect(out.rollout).toMatchObject({ phase: 'awaiting-approval', step: -1 })
    expect(out.events.map((e) => e.type)).toEqual(['deployed', 'awaiting-approval'])
    const approved = apply(out.channel!, out.rollout, { type: 'approve' }, c)
    expect(approved.channel?.weight).toBe(10)
    expect(approved.rollout).toMatchObject({ phase: 'progressing', step: 0 })
  })
  it('D-06 진행 중에 다시 배포하면 충돌, D-07 --replace면 교체', () => {
    const again = applyAction(at(25), progressing(1), { type: 'deploy', release: 'e5f6a7b' }, ctx)
    expect(again).toMatchObject({ ok: false, code: 'conflict' })
    const out = apply(at(25), progressing(1), { type: 'deploy', release: 'e5f6a7b', replace: true })
    expect(out.channel).toMatchObject({ canary: 'e5f6a7b', weight: 5, salt: 'e5f6a7b' })
    expect(out.rollout).toMatchObject({ canary: 'e5f6a7b', step: 0 })
  })
  it('D-09 릴리스 ID 형식, 이미 stable인 릴리스', () => {
    expect(applyAction(idle, emptyRollout(), { type: 'deploy', release: 'Bad_ID' }, ctx)).toMatchObject({ ok: false, code: 'invalid' })
    expect(applyAction(idle, emptyRollout(), { type: 'deploy', release: STABLE }, ctx)).toMatchObject({ ok: false, code: 'invalid' })
  })
  it('O-01~04 set', () => {
    const up = apply(at(25), progressing(1), { type: 'set', weight: 40 })
    expect(up.channel?.weight).toBe(40)
    expect(up.rollout.step).toBeNull()
    expect(apply(at(40), progressing(null), { type: 'set', weight: 10 }).channel?.weight).toBe(10)
    const zero = apply(at(40), progressing(null), { type: 'set', weight: 0 })
    expect(zero.channel).toMatchObject({ canary: CANARY, weight: 0 })
    const full = apply(at(40), progressing(null), { type: 'set', weight: 100 })
    expect(full.channel).toMatchObject({ stable: STABLE, canary: CANARY, weight: 100 })
    expect(full.notes.join()).toContain('promote')
  })
  it('O-05 범위 밖 비율, O-06 canary 없이 set', () => {
    for (const weight of [101, -1, NaN, 12.345]) {
      expect(applyAction(at(5), progressing(0), { type: 'set', weight }, ctx)).toMatchObject({ ok: false, code: 'invalid' })
    }
    expect(applyAction(idle, emptyRollout(), { type: 'set', weight: 20 }, ctx)).toMatchObject({ ok: false, code: 'conflict' })
  })
  it('O-07 promote는 세 값을 한 번에 바꾸고 직전 stable을 기억한다', () => {
    const out = apply(at(25), progressing(1), { type: 'promote' })
    expect(out.channel).toEqual({ stable: CANARY, canary: null, weight: 0, salt: CANARY, previews: [], segments: [], fixed: {} })
    expect(out.rollout).toMatchObject({ phase: 'idle', canary: null, previousStable: STABLE })
    expect(out.stableChangedTo).toBe(CANARY)
    expect(out.requiresReleases).toEqual([CANARY])
  })
  it('O-08 promote <id>는 진행 중이던 canary를 중단한다', () => {
    const out = apply(at(25), progressing(1), { type: 'promote', release: '0ldre1ease' })
    expect(out.channel).toMatchObject({ stable: '0ldre1ease', canary: null, weight: 0 })
    expect(out.rollout.previousStable).toBe(STABLE)
  })
  it('물러나는 stable과 버려지는 canary를 기록한다 (prune의 근거)', () => {
    const retired = (out: ReturnType<typeof apply>) => out.rollout.history.filter((h) => h.action === 'retired').map((h) => [h.release, h.reason])
    // canary를 올리면 옛 stable만 물러난다
    expect(retired(apply(at(25), progressing(1), { type: 'promote' }))).toEqual([[STABLE, 'stable에서 물러남']])
    // rollback은 canary를 이미 자기 기록으로 남기므로 겹쳐 적지 않는다
    expect(retired(apply(at(25), progressing(1), { type: 'rollback', reason: 'x' }))).toEqual([])
    // 비율만 바꾸면 물러나는 것이 없다
    expect(retired(apply(at(25), progressing(1), { type: 'set', weight: 40 }))).toEqual([])
  })
  it('promote <다른 ID>는 진행 중이던 canary를 중단했다고 알리고 기록한다 (외부 검토 10번)', () => {
    const out = apply(at(25), progressing(1), { type: 'promote', release: '0ldre1ease' })
    expect(out.events).toEqual([
      { type: 'rolled-back', release: CANARY, reason: '다른 릴리스(0ldre1ease)를 promote하며 중단', auto: false },
      { type: 'promoted', release: '0ldre1ease', previous: STABLE },
    ])
    expect(out.rollout.history.map((h) => [h.action, h.release])).toEqual([
      ['retired', STABLE],
      ['retired', CANARY],
      ['promote', '0ldre1ease'],
    ])
  })
  it('deploy --replace도 버려지는 canary를 알리고 기록한다', () => {
    const out = apply(at(25), progressing(1), { type: 'deploy', release: 'e5f6a7b', replace: true })
    expect(out.events.map((e) => e.type)).toEqual(['rolled-back', 'deployed'])
    expect(out.rollout.history.filter((h) => h.action === 'retired').map((h) => h.release)).toEqual([CANARY])
  })
  it('O-10~12 rollback은 멱등이다', () => {
    const out = apply(at(25), progressing(1), { type: 'rollback', reason: '수동' })
    expect(out.channel).toEqual({ ...idle, salt: CANARY })
    expect(out.rollout.phase).toBe('idle')
    expect(out.rollout.history.at(-1)).toMatchObject({ action: 'rollback', release: CANARY, reason: '수동', actor: 'tester' })
    const again = apply(out.channel!, out.rollout, { type: 'rollback', reason: '수동' })
    expect(again).toMatchObject({ channel: null, noop: true, events: [] })
  })
  it('O-13 promote와 겹쳐 진 rollback은 revert를 안내한다 (실제 AWS에서 두 명령을 동시에 실행, 실측)', () => {
    const promoted = apply(at(100), progressing(null), { type: 'promote' })
    const late = apply(promoted.channel!, promoted.rollout, { type: 'rollback', reason: '긴급' })
    expect(late.noop).toBe(true)
    expect(late.notes.join(' ')).toContain('kkanari revert')
    expect(late.notes.join(' ')).toContain(STABLE)
  })
  it('revert: promote 뒤에 직전 stable로 되돌리고, 다시 하면 원래대로', () => {
    const promoted = apply(at(100), progressing(null), { type: 'promote' })
    const reverted = apply(promoted.channel!, promoted.rollout, { type: 'revert' })
    expect(reverted.channel).toMatchObject({ stable: STABLE, canary: null })
    expect(reverted.rollout.previousStable).toBe(CANARY)
    expect(reverted.events.map((e) => e.type)).toEqual(['reverted'])
    const back = apply(reverted.channel!, reverted.rollout, { type: 'revert' })
    expect(back.channel?.stable).toBe(CANARY)
    expect(applyAction(idle, emptyRollout(), { type: 'revert' }, ctx)).toMatchObject({ ok: false, code: 'conflict' })
  })
  it('T-04 approve, T-05 승인 대기가 아닐 때', () => {
    const waiting = progressing(1, { phase: 'awaiting-approval' })
    const out = apply(at(25), waiting, { type: 'approve' })
    // 마지막 단계가 100이므로 promote와 같다 (T-06)
    expect(out.channel).toMatchObject({ stable: CANARY, canary: null, weight: 0 })
    expect(out.events.map((e) => e.type)).toEqual(['promoted'])
    expect(applyAction(at(25), progressing(1), { type: 'approve' }, ctx)).toMatchObject({ ok: false, code: 'conflict' })
  })
  it('T-14 pause와 resume: 멈춘 단계부터 이어 가고 대기 시간은 다시 센다', () => {
    const paused = apply(at(5), progressing(0), { type: 'pause' })
    expect(paused.channel).toBeNull()
    expect(paused.rollout).toMatchObject({ phase: 'paused', resumePhase: 'progressing', step: 0 })
    const later = { ...ctx, now: new Date(NOW.getTime() + 120 * MIN) }
    const resumed = apply(at(5), paused.rollout, { type: 'resume' }, later)
    expect(resumed.rollout).toMatchObject({ phase: 'progressing', step: 0, stepStartedAt: later.now.toISOString() })
    // 승인 대기 중에 멈췄으면 승인 대기로 돌아간다
    const p2 = apply(at(25), progressing(1, { phase: 'awaiting-approval' }), { type: 'pause' })
    expect(apply(at(25), p2.rollout, { type: 'resume' }).rollout.phase).toBe('awaiting-approval')
  })
  it('미리 보기 추가·삭제와 개수 제한', () => {
    const added = apply(idle, emptyRollout(), { type: 'preview-add', release: 'pr-1' })
    expect(added.channel?.previews).toEqual(['pr-1'])
    expect(added.requiresReleases).toEqual(['pr-1'])
    const full = { ...idle, previews: Array.from({ length: 10 }, (_, i) => `pr-${i}`) }
    expect(applyAction(full, emptyRollout(), { type: 'preview-add', release: 'pr-x' }, ctx)).toMatchObject({ ok: false, code: 'conflict' })
    expect(apply(added.channel!, added.rollout, { type: 'preview-remove', release: 'pr-1' }).channel?.previews).toEqual([])
    // 미리 보던 릴리스를 배포하면 목록에서 빠진다
    expect(apply(added.channel!, added.rollout, { type: 'deploy', release: 'pr-1' }).channel?.previews).toEqual([])
  })
  it('O-13 기록은 100개까지만 남긴다', () => {
    let rollout = progressing(null)
    let channel = at(5)
    for (let i = 0; i < 130; i++) {
      const out = apply(channel, rollout, { type: 'set', weight: i % 2 ? 10 : 20 })
      channel = out.channel!
      rollout = out.rollout
    }
    expect(rollout.history).toHaveLength(100)
  })
})

describe('reconcile (F-11, O-15)', () => {
  it('일치하면 그대로', () => {
    expect(reconcile(at(5), progressing(0), NOW).drift).toBeNull()
    expect(reconcile(idle, emptyRollout(), NOW).drift).toBeNull()
    expect(reconcile(null, null, NOW)).toEqual({ rollout: emptyRollout(), drift: null })
  })
  it('KVS에는 canary가 없는데 진행 상태는 진행 중 → idle로 맞춘다', () => {
    const r = reconcile(idle, progressing(1, { previousStable: 'old' }), NOW)
    expect(r.drift).not.toBeNull()
    expect(r.rollout).toMatchObject({ phase: 'idle', canary: null, step: null, previousStable: 'old' })
  })
  it('KVS에는 canary가 있는데 진행 상태가 모른다 → 수동 조작 중으로 본다', () => {
    const r = reconcile(at(25), emptyRollout(), NOW)
    expect(r.drift).not.toBeNull()
    expect(r.rollout).toMatchObject({ phase: 'progressing', canary: CANARY, step: null })
  })
})

describe('지표 판정 evaluate', () => {
  const guard = resolveConfig({
    guard: { provider: { type: 'sentry', org: 'o', project: 'p' }, rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }] },
  }).guard!
  const s = (samples: number, errored: number, issueIds: string[] = []): ReleaseStats => ({ samples, errored, issueIds })

  it('guard가 없으면 disabled', () => {
    expect(evaluate(null, s(1, 0), s(1, 0)).status).toBe('disabled')
  })
  it('이항분포 꼬리 확률', () => {
    expect(binomialUpperTail(0, 100, 0.01)).toBe(1)
    expect(binomialUpperTail(1, 30, 0.005)).toBeCloseTo(1 - 0.995 ** 30, 10)
    expect(binomialUpperTail(6, 200, 0.005)).toBeLessThan(0.001)
    expect(binomialUpperTail(2, 200, 0.005)).toBeGreaterThan(0.2)
    expect(binomialUpperTail(5, 10, 0.5)).toBeCloseTo(0.623046875, 9)
    expect(binomialUpperTail(11, 10, 0.5)).toBe(0)
    // n이 아주 커도 넘치지 않는다
    expect(binomialUpperTail(60_000, 1_000_000, 0.05)).toBeLessThan(1e-6)
    expect(binomialUpperTail(49_000, 1_000_000, 0.05)).toBeGreaterThan(0.99)
  })
  it('T-07 표본이 부족하면 보류', () => {
    expect(evaluate(guard, s(150, 0), s(5000, 10))).toMatchObject({ status: 'insufficient', samples: 150, need: 200 })
  })
  it('T-08 오류율이 기준을 확실히 넘으면 실패', () => {
    const v = evaluate(guard, s(1000, 31), s(20000, 40))
    expect(v.status).toBe('fail')
    if (v.status === 'fail') expect(v.detail).toContain('3.10%')
  })
  it('비슷한 오류율은 통과', () => {
    expect(evaluate(guard, s(4812, 10), s(90000, 180)).status).toBe('pass')
  })
  it('표본이 적어도 오류가 명백하면 minSamples 전에 실패 (빠른 실패)', () => {
    expect(evaluate(guard, s(50, 30), s(5000, 10)).status).toBe('fail')
  })
  it('표본 몇 개의 우연으로는 실패하지 않는다', () => {
    // 1/30 = 3.3%지만 오류율이 0.5%여도 14% 확률로 생기는 일이다
    expect(evaluate(guard, s(30, 1), s(5000, 10)).status).toBe('insufficient')
    expect(evaluate(guard, s(200, 2), s(5000, 10)).status).toBe('pass')
    // 표본 20개 미만이면 아예 판정하지 않는다
    expect(evaluate(guard, s(10, 10), s(5000, 10)).status).toBe('insufficient')
  })
  it('T-10 stable 오류율이 0이어도 작은 차이로 실패하지 않는다', () => {
    expect(evaluate(guard, s(5000, 5), s(90000, 0)).status).toBe('pass') // 0.1% < 하한 0.5%
    expect(evaluate(guard, s(5000, 150), s(90000, 0)).status).toBe('fail') // 3%
    expect(evaluate(guard, s(5000, 150), s(0, 0)).status).toBe('fail') // stable 표본 없음
  })
  it('T-11 stable과 canary가 함께 오르면 상대 비교는 통과', () => {
    expect(evaluate(guard, s(2000, 400), s(40000, 8000)).status).toBe('pass')
  })
  it('T-12 지표 조회 실패는 unavailable', () => {
    expect(evaluate(guard, new Error('시간 초과'), s(1, 0))).toEqual({ status: 'unavailable', error: '시간 초과' })
    expect(evaluate(guard, s(1, 0), new Error('500')).status).toBe('unavailable')
    expect(evaluate(guard, { samples: NaN, errored: 0, issueIds: [] }, s(1, 0)).status).toBe('unavailable')
    expect(evaluate(guard, s(10, 20), s(1, 0)).status).toBe('unavailable')
  })
  it('절댓값 상한 규칙', () => {
    const g = { ...guard, rules: [{ metric: 'errorRate', max: 0.05 } as const] }
    expect(evaluate(g, s(1000, 100), s(1000, 100)).status).toBe('fail')
    expect(evaluate(g, s(1000, 40), s(1000, 0)).status).toBe('pass')
  })
  it('오류 종류 목록이 잘렸으면 newIssues로 판정하지 않는다 (외부 검토 8번)', () => {
    const g = { ...guard, rules: [{ metric: 'newIssues', max: 0 } as const] }
    expect(evaluate(g, s(500, 5, ['A', 'Z']), { ...s(9000, 50, ['A']), issuesTruncated: true }).status).toBe('pass')
    expect(evaluate(g, { ...s(500, 5, ['A', 'Z']), issuesTruncated: true }, s(9000, 50, ['A'])).status).toBe('pass')
    expect(evaluate(g, s(500, 5, ['A', 'Z']), s(9000, 50, ['A'])).status).toBe('fail')
  })
  it('guard 설정 기본값: 기준 구간 7일, 표본 부족 알림 1시간', () => {
    expect(guard).toMatchObject({ issueBaselineMs: 7 * 86_400_000, insufficientAlertMs: 3_600_000 })
  })
  it('새 오류 종류 규칙', () => {
    const g = { ...guard, rules: [{ metric: 'newIssues', max: 1 } as const] }
    expect(evaluate(g, s(500, 5, ['A', 'B']), s(9000, 50, ['A'])).status).toBe('pass')
    const v = evaluate(g, s(500, 5, ['A', 'B', 'C']), s(9000, 50, ['A']))
    expect(v.status).toBe('fail')
    if (v.status === 'fail') expect(v.detail).toContain('B, C')
  })
})

describe('tick 판단 decide (T)', () => {
  const guarded = resolveConfig({
    guard: { provider: { type: 'sentry', org: 'o', project: 'p' }, rules: [{ metric: 'errorRate', max: 0.05 }] },
  })
  const pass = { status: 'pass', canary: { samples: 500, errored: 1, issueIds: [] }, stable: { samples: 9000, errored: 10, issueIds: [] } } as const
  const fail = { ...pass, status: 'fail', rule: { metric: 'errorRate', max: 0.05 }, detail: '오류율 초과' } as const
  const after = (min: number) => new Date(NOW.getTime() + min * MIN)

  it('T-01 대기 시간이 안 지났으면 아무것도 하지 않는다', () => {
    expect(decide(at(5), progressing(0), { status: 'disabled' }, config, after(29)).action).toBeNull()
  })
  it('T-02 대기 시간이 지나면 다음 단계', () => {
    // guard가 없으면 올리되, 오류율을 보지 않았다는 표시를 붙인다
    expect(decide(at(5), progressing(0), { status: 'disabled' }, config, after(30)).action).toEqual({ type: 'advance', toStep: 1, unguarded: true })
    expect(decide(at(5), progressing(0), pass, guarded, after(31)).action).toEqual({ type: 'advance', toStep: 1 })
  })
  it('T-03 다음 단계가 approval이면 승인을 요청한다', () => {
    expect(decide(at(25), progressing(1), { status: 'disabled' }, config, after(60)).action).toEqual({ type: 'request-approval', nextStep: 2 })
    // 이미 기다리는 중이면 다시 요청하지 않는다
    expect(decide(at(25), progressing(1, { phase: 'awaiting-approval' }), { status: 'disabled' }, config, after(600)).action).toBeNull()
  })
  it('T-07 표본이 부족하면 대기 시간이 지나도 올리지 않는다', () => {
    const v = { status: 'insufficient', samples: 10, need: 200, canary: pass.canary, stable: pass.stable } as const
    expect(decide(at(5), progressing(0), v, guarded, after(600)).action).toBeNull()
  })
  it('T-08 규칙 위반이면 롤백, T-09 onFail: pause면 멈춤', () => {
    expect(decide(at(5), progressing(0), fail, guarded, after(1)).action).toMatchObject({ type: 'rollback', auto: true })
    const pausing = { ...guarded, guard: { ...guarded.guard!, onFail: 'pause' as const } }
    expect(decide(at(5), progressing(0), fail, pausing, after(1)).action).toMatchObject({ type: 'pause', auto: true })
    expect(decide(at(5), progressing(0, { phase: 'paused' }), fail, pausing, after(2)).action).toBeNull()
  })
  it('T-12 지표를 못 읽으면 올리지도 내리지도 않는다', () => {
    expect(decide(at(5), progressing(0), { status: 'unavailable', error: 'x' }, guarded, after(600)).action).toBeNull()
  })
  it('T-13 멈춰 있어도, 승인 대기여도, 수동 조작 중이어도 규칙 위반이면 롤백', () => {
    for (const rollout of [progressing(0, { phase: 'paused' }), progressing(1, { phase: 'awaiting-approval' }), progressing(null)]) {
      expect(decide(at(5), rollout, fail, guarded, after(1)).action).toMatchObject({ type: 'rollback' })
      expect(decide(at(5), rollout, pass, guarded, after(600)).action).toBeNull()
    }
  })
  it('T-15 수동 set 뒤에는 자동 진행하지 않는다', () => {
    expect(decide(at(40), progressing(null), { status: 'disabled' }, config, after(600)).action).toBeNull()
  })
  it('T-16 많이 늦게 실행돼도 한 단계만', () => {
    expect(decide(at(5), progressing(0), { status: 'disabled' }, config, after(24 * 60)).action).toEqual({ type: 'advance', toStep: 1, unguarded: true })
  })
  it('T-19 canary가 없으면 아무것도 하지 않는다', () => {
    expect(decide(idle, emptyRollout(), fail, guarded, after(1)).action).toBeNull()
    expect(decide(null, emptyRollout(), fail, guarded, after(1)).action).toBeNull()
  })
  it('마지막 단계가 100이 아니면 거기서 기다린다', () => {
    const c = resolveConfig({ rollout: { steps: [{ weight: 5, pause: '1m' }, { weight: 50, pause: '1m' }] } })
    expect(decide(at(50), progressing(1), { status: 'disabled' }, c, after(600)).action).toBeNull()
  })
  it('지표 구간은 카나리 시작 이후로 제한된다', () => {
    const r = progressing(0)
    expect(guardWindow(r, guarded, after(45))).toEqual({ since: NOW, until: after(45) })
    const windowed = { ...guarded, guard: { ...guarded.guard!, windowMs: 10 * MIN } }
    expect(guardWindow(r, windowed, after(45)).since).toEqual(after(35))
    expect(guardWindow(r, windowed, after(5)).since).toEqual(NOW)
  })
})
