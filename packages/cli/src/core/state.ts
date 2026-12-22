import { isReleaseId, isSegmentName, serializeState, type ChannelState } from '@kkanari/edge'
import { isValidWeight, type ResolvedConfig } from './config.js'

export type Phase = 'idle' | 'progressing' | 'awaiting-approval' | 'paused'

/**
 * 진행 상태. `<prefix>/_canary/state.json`에 둔다.
 * "지금 누구에게 무엇이 나가는가"는 여기 없다. 그것은 KVS(ChannelState)만 안다.
 */
export interface RolloutState {
  version: 1
  /** 이 진행 상태가 따라가는 canary. KVS의 canary와 다르면 낡은 기록이다 */
  canary: string | null
  phase: Phase
  /** paused에서 resume하면 돌아갈 상태 */
  resumePhase: 'progressing' | 'awaiting-approval' | null
  /** rollout.steps의 인덱스. -1은 첫 단계 승인 대기(0%), null은 수동 조작 중 */
  step: number | null
  startedAt: string | null
  stepStartedAt: string | null
  /** 지표 조회 연속 실패 횟수 */
  guardFailures: number
  /** canary가 "표본 부족"으로 판정되기 시작한 시각. 표본이 차면 지운다 */
  insufficientSince?: string | null
  /** 표본 부족이 오래 이어진다고 이미 알렸다 */
  insufficientAlerted?: boolean
  /** 직전 stable. `kkanari revert`가 돌아갈 곳 */
  previousStable: string | null
  history: HistoryEntry[]
}

export interface HistoryEntry {
  at: string
  action: string
  release: string
  weight: number
  actor: string
  reason?: string
}

export type Action =
  | { type: 'deploy'; release: string; weight?: number; replace?: boolean }
  | { type: 'set'; weight: number }
  | { type: 'approve' }
  | { type: 'promote'; release?: string }
  | { type: 'rollback'; reason: string; auto?: boolean }
  | { type: 'revert'; reason?: string }
  | { type: 'pause'; reason?: string; auto?: boolean }
  | { type: 'resume' }
  | { type: 'preview-add'; release: string }
  | { type: 'preview-remove'; release: string }
  /** 진행 중인 canary에 대상을 켜거나 끈다 (단계와 따로) */
  | { type: 'segment'; name: string; on: boolean }
  /** 대상을 특정 릴리스에 고정한다. 카나리와 상관없이 유지된다 */
  | { type: 'fix'; segment: string; release: string }
  | { type: 'unfix'; segment: string }
  // 아래는 tick 전용
  /** unguarded: 오류율을 보지 않고 시간만으로 올린다 (guard 없음) */
  | { type: 'advance'; toStep: number; unguarded?: boolean }
  | { type: 'request-approval'; nextStep: number }
  | { type: 'guard-status'; available: boolean; error?: string; insufficient?: { canarySamples: number; stableSamples: number } }

export type NotifyEvent =
  | { type: 'deployed'; release: string; weight: number; stable: string | null }
  | { type: 'weight-changed'; release: string; from: number; to: number; auto: boolean; unguarded?: boolean; segments?: string[] }
  | { type: 'segment-changed'; release: string; segment: string; on: boolean }
  /** release가 null이면 고정 해제 */
  | { type: 'fixed'; segment: string; release: string | null }
  | { type: 'awaiting-approval'; release: string; nextWeight: number }
  | { type: 'promoted'; release: string; previous: string | null; unguarded?: boolean }
  | { type: 'rolled-back'; release: string; reason: string; auto: boolean }
  | { type: 'reverted'; release: string; from: string }
  | { type: 'paused'; release: string; reason: string; auto: boolean }
  | { type: 'resumed'; release: string }
  | { type: 'guard-unavailable'; release: string; consecutive: number; error: string }
  /** canary 표본이 오래 모이지 않는다. 지표 연결이 틀렸을 수 있다 (stable에는 표본이 있을 때 특히) */
  | { type: 'guard-insufficient'; release: string; minutes: number; canarySamples: number; stableSamples: number }
  /** `kkanari notify --test` */
  | { type: 'test' }
  /** tick이 stable로 올린 뒤에도 저장소의 최신 커밋이 아직 배포되지 않았다 (deploy --if-busy=skip) */
  | { type: 'undeployed-commit'; commit: string; stable: string }

export type Outcome =
  | {
      ok: true
      /** 바뀐 뒤의 KVS 값. 바뀌지 않으면 null (KVS를 쓰지 않는다) */
      channel: ChannelState | null
      rollout: RolloutState
      events: NotifyEvent[]
      /** KVS를 쓰기 전에 존재를 확인해야 할 릴리스 */
      requiresReleases: string[]
      /** stable이 바뀌었으면 그 릴리스. stable 미러를 다시 맞춰야 한다 */
      stableChangedTo: string | null
      /** 사용자에게 보여 줄 참고 사항 */
      notes: string[]
      /** 아무것도 바꾸지 않았다 (멱등 호출) */
      noop: boolean
    }
  | { ok: false; code: 'conflict' | 'invalid'; message: string }

export interface ActionContext {
  config: ResolvedConfig
  now: Date
  actor: string
}

export const MAX_PREVIEWS = 10
/** CloudFront KeyValueStore 값 한도 */
export const KVS_VALUE_LIMIT = 1024
const HISTORY_LIMIT = 100
/** 지표 조회가 이 횟수만큼 연속 실패하면 알린다 */
export const GUARD_FAILURE_ALERT = 3

export function emptyRollout(): RolloutState {
  return {
    version: 1,
    canary: null,
    phase: 'idle',
    resumePhase: null,
    step: null,
    startedAt: null,
    stepStartedAt: null,
    guardFailures: 0,
    previousStable: null,
    history: [],
  }
}

/**
 * KVS가 진실의 원본이다. 진행 상태가 KVS와 어긋나 있으면(명령이 KVS만 쓰고 죽었거나,
 * 누가 KVS를 직접 고쳤으면) KVS에 맞춰 고친 진행 상태를 돌려준다.
 */
export function reconcile(
  channel: ChannelState | null,
  rollout: RolloutState | null,
  now: Date,
): { rollout: RolloutState; drift: string | null } {
  const base = rollout ?? emptyRollout()
  const actual = channel?.canary ?? null
  if (base.canary === actual) {
    if (actual === null && base.phase !== 'idle') {
      return { rollout: { ...idleFields(base) }, drift: '진행 상태가 idle이 아니었지만 canary가 없다' }
    }
    return { rollout: base, drift: null }
  }
  if (actual === null) {
    return {
      rollout: idleFields(base),
      drift: `진행 상태는 canary ${base.canary}를 가리키지만 KVS에는 canary가 없다`,
    }
  }
  // KVS에 진행 상태가 모르는 canary가 있다. 단계를 알 수 없으니 수동 조작 중으로 본다
  const at = now.toISOString()
  return {
    rollout: {
      ...base,
      canary: actual,
      phase: 'progressing',
      resumePhase: null,
      step: null,
      startedAt: at,
      stepStartedAt: at,
      guardFailures: 0,
      insufficientSince: null,
      insufficientAlerted: false,
    },
    drift: `KVS의 canary ${actual}가 진행 상태(${base.canary ?? '없음'})와 다르다`,
  }
}

function idleFields(r: RolloutState): RolloutState {
  return {
    ...r,
    insufficientSince: null,
    insufficientAlerted: false,
    canary: null,
    phase: 'idle',
    resumePhase: null,
    step: null,
    startedAt: null,
    stepStartedAt: null,
    guardFailures: 0,
  }
}

/** 명령 하나가 무엇을 바꿀지 계산한다. 아무것도 쓰지 않는다 */
export function applyAction(
  channel: ChannelState | null,
  rollout: RolloutState,
  action: Action,
  ctx: ActionContext,
): Outcome {
  const at = ctx.now.toISOString()
  const steps = ctx.config.rollout.steps
  const invalid = (message: string): Outcome => ({ ok: false, code: 'invalid', message })
  const conflict = (message: string): Outcome => ({ ok: false, code: 'conflict', message })

  const done = (
    next: ChannelState | null,
    nextRollout: RolloutState,
    opts: {
      events?: NotifyEvent[]
      requires?: string[]
      notes?: string[]
      history?: { release: string; weight: number; reason?: string } | null
      noop?: boolean
    } = {},
  ): Outcome => {
    const changed = next !== null && (channel === null || !sameChannel(channel, next))
    if (changed) {
      const size = Buffer.byteLength(serializeState(next!))
      if (size > KVS_VALUE_LIMIT) {
        return invalid(`KVS 값이 ${size}B로 한도 ${KVS_VALUE_LIMIT}B를 넘는다. 미리 보기(preview rm)나 대상 고정(unfix)을 정리한다`)
      }
    }
    let r = nextRollout
    // 방금까지 트래픽을 받다가 이제 안 받는 릴리스를 남긴다. prune이 최근 N일 안에 쓰인 릴리스를 지키는 근거다.
    // 열린 탭은 며칠 동안 그 릴리스의 조각을 요청한다 (rollback은 canary를 이미 기록한다)
    if (changed && channel) {
      const serving = new Set([next!.stable, next!.canary].filter((v): v is string => v !== null))
      const retired: HistoryEntry[] = []
      if (!serving.has(channel.stable)) {
        retired.push({ at, action: 'retired', release: channel.stable, weight: 0, actor: ctx.actor, reason: 'stable에서 물러남' })
      }
      if (channel.canary && !serving.has(channel.canary) && action.type !== 'rollback') {
        retired.push({ at, action: 'retired', release: channel.canary, weight: 0, actor: ctx.actor, reason: 'canary가 중단됨' })
      }
      if (retired.length) r = { ...r, history: [...r.history, ...retired].slice(-HISTORY_LIMIT) }
    }
    if (opts.history) {
      const entry: HistoryEntry = {
        at,
        action: action.type,
        release: opts.history.release,
        weight: opts.history.weight,
        actor: ctx.actor,
        ...(opts.history.reason ? { reason: opts.history.reason } : {}),
      }
      r = { ...r, history: [...r.history, entry].slice(-HISTORY_LIMIT) }
    }
    return {
      ok: true,
      channel: changed ? next : null,
      rollout: r,
      events: opts.events ?? [],
      requiresReleases: changed ? (opts.requires ?? []) : [],
      stableChangedTo: changed && next!.stable !== channel?.stable ? next!.stable : null,
      notes: opts.notes ?? [],
      noop: opts.noop ?? false,
    }
  }

  /** canary를 stable로 올린 결과 */
  const promoted = (release: string, reason?: string, unguarded = false): Outcome => {
    const previous = channel?.stable ?? null
    const next: ChannelState = {
      stable: release,
      canary: null,
      weight: 0,
      salt: channel?.salt ?? release,
      previews: (channel?.previews ?? []).filter((p) => p !== release),
      segments: [],
      fixed: channel?.fixed ?? {},
    }
    // 진행 중이던 다른 canary를 버리면 rollback처럼 알린다 (promote <id>)
    const dropped = channel?.canary && channel.canary !== release ? channel.canary : null
    return done(
      next,
      { ...idleFields(rollout), previousStable: previous === release ? rollout.previousStable : previous },
      {
        events: [
          ...(dropped ? [{ type: 'rolled-back' as const, release: dropped, reason: `다른 릴리스(${release})를 promote하며 중단`, auto: false }] : []),
          { type: 'promoted', release, previous, ...(unguarded ? { unguarded } : {}) },
        ],
        requires: [release],
        history: { release, weight: 100, ...(reason ? { reason } : {}) },
      },
    )
  }

  switch (action.type) {
    case 'deploy': {
      if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다 ([a-z0-9-], 32자 이내)`)
      if (action.weight !== undefined && !isValidWeight(action.weight)) return invalid('weight는 0~100 사이여야 한다')

      // 첫 배포: 비교할 stable이 없으니 바로 stable이 된다
      if (!channel) {
        const out = promoted(action.release)
        if (out.ok && action.weight !== undefined && action.weight < 100) {
          out.notes.push('stable이 아직 없어 첫 릴리스를 바로 stable로 지정했다')
        }
        return out
      }
      if (action.release === channel.stable) return invalid(`${action.release}는 이미 stable이다`)
      if (channel.canary && channel.canary !== action.release && !action.replace) {
        return conflict(`canary ${channel.canary}가 진행 중이다. 끝내거나(--replace로 교체) 롤백한 뒤 배포한다`)
      }
      if (channel.canary === action.release && !action.replace) {
        return conflict(`${action.release}는 이미 canary로 나가고 있다`)
      }

      const first = steps[0]
      const usingSteps = action.weight === undefined && first !== undefined
      const weight = action.weight ?? (first ? (first.approval ? 0 : first.weight) : ctx.config.rollout.initialWeight)
      if (weight >= 100) return promoted(action.release)

      const waiting = usingSteps && first!.approval
      const next: ChannelState = {
        stable: channel.stable,
        canary: action.release,
        weight,
        salt: action.release,
        previews: channel.previews.filter((p) => p !== action.release),
        segments: usingSteps && !waiting ? [...first!.segments] : [],
        fixed: channel.fixed ?? {},
      }
      const events: NotifyEvent[] = []
      // --replace로 진행 중이던 canary를 버리면 알린다
      if (channel.canary && channel.canary !== action.release) {
        events.push({ type: 'rolled-back', release: channel.canary, reason: `새 릴리스(${action.release})로 교체하며 중단`, auto: false })
      }
      events.push({ type: 'deployed', release: action.release, weight, stable: channel.stable })
      if (waiting) events.push({ type: 'awaiting-approval', release: action.release, nextWeight: first!.weight })
      return done(
        next,
        {
          ...rollout,
          canary: action.release,
          phase: waiting ? 'awaiting-approval' : 'progressing',
          resumePhase: null,
          step: usingSteps ? (waiting ? -1 : 0) : null,
          startedAt: at,
          stepStartedAt: at,
          guardFailures: 0,
          insufficientSince: null,
          insufficientAlerted: false,
        },
        { events, requires: [action.release, channel.stable], history: { release: action.release, weight } },
      )
    }

    case 'set': {
      if (!isValidWeight(action.weight)) return invalid('weight는 0~100 사이여야 한다 (소수 둘째 자리까지)')
      if (!channel?.canary) return conflict('canary가 없다. 먼저 deploy한다')
      const notes: string[] = []
      if (action.weight === 100) notes.push('모두 canary를 보지만 stable은 그대로다. 확정하려면 promote한다')
      if (rollout.step !== null && steps.length) notes.push('자동 진행을 멈췄다. 이후 단계는 수동으로 조절한다')
      return done(
        { ...channel, weight: action.weight },
        { ...rollout, phase: 'progressing', resumePhase: null, step: null, stepStartedAt: at },
        {
          events:
            action.weight === channel.weight
              ? []
              : [{ type: 'weight-changed', release: channel.canary, from: channel.weight, to: action.weight, auto: false }],
          requires: [channel.canary, channel.stable],
          notes,
          history: { release: channel.canary, weight: action.weight },
        },
      )
    }

    case 'advance': {
      if (!channel?.canary) return conflict('canary가 없다')
      const step = steps[action.toStep]
      if (!step) return invalid(`단계 ${action.toStep}가 없다`)
      if (step.weight >= 100) return promoted(channel.canary, '마지막 단계 도달', action.unguarded === true)
      return done(
        { ...channel, weight: step.weight, segments: [...step.segments] },
        { ...rollout, phase: 'progressing', resumePhase: null, step: action.toStep, stepStartedAt: at },
        {
          events: [
            {
              type: 'weight-changed',
              release: channel.canary,
              from: channel.weight,
              to: step.weight,
              auto: true,
              ...(action.unguarded ? { unguarded: true } : {}),
              ...addedSegments(channel, step.segments),
            },
          ],
          requires: [channel.canary, channel.stable],
          history: { release: channel.canary, weight: step.weight, ...segmentReason(channel, step.segments) },
        },
      )
    }

    case 'request-approval': {
      if (!channel?.canary) return conflict('canary가 없다')
      const step = steps[action.nextStep]
      if (!step) return invalid(`단계 ${action.nextStep}가 없다`)
      if (rollout.phase === 'awaiting-approval') return done(null, rollout, { noop: true })
      return done(
        null,
        { ...rollout, phase: 'awaiting-approval' },
        { events: [{ type: 'awaiting-approval', release: channel.canary, nextWeight: step.weight }] },
      )
    }

    case 'approve': {
      if (!channel?.canary || rollout.phase !== 'awaiting-approval' || rollout.step === null) {
        return conflict('승인을 기다리는 단계가 없다')
      }
      const toStep = rollout.step + 1
      const step = steps[toStep]
      if (!step) return conflict('다음 단계가 설정에 없다 (rollout.steps가 바뀌었나?)')
      if (step.weight >= 100) return promoted(channel.canary, '승인')
      return done(
        { ...channel, weight: step.weight, segments: [...step.segments] },
        { ...rollout, phase: 'progressing', step: toStep, stepStartedAt: at },
        {
          events: [
            { type: 'weight-changed', release: channel.canary, from: channel.weight, to: step.weight, auto: false, ...addedSegments(channel, step.segments) },
          ],
          requires: [channel.canary, channel.stable],
          history: { release: channel.canary, weight: step.weight, ...segmentReason(channel, step.segments) },
        },
      )
    }

    case 'promote': {
      if (action.release !== undefined) {
        if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다`)
        if (channel && action.release === channel.stable && !channel.canary) {
          return done(null, rollout, { noop: true, notes: [`${action.release}는 이미 stable이다`] })
        }
        return promoted(action.release)
      }
      if (!channel?.canary) return conflict('올릴 canary가 없다')
      return promoted(channel.canary)
    }

    case 'rollback': {
      if (!channel?.canary) {
        // 롤백하려는 사이에 다른 사람·자동 진행이 promote했을 수 있다. 그때 필요한 명령을 알려 준다
        const notes = ['canary가 없다. 바꾼 것이 없다']
        if (channel && rollout.previousStable) {
          notes.push(`지금 stable은 ${channel.stable}이다. 방금 전환된 것을 되돌리려면 \`kkanari revert\` (직전 stable ${rollout.previousStable})`)
        }
        return done(null, rollout, { noop: true, notes })
      }
      return done(
        { ...channel, canary: null, weight: 0, segments: [] },
        idleFields(rollout),
        {
          events: [{ type: 'rolled-back', release: channel.canary, reason: action.reason, auto: action.auto === true }],
          requires: [channel.stable],
          history: { release: channel.canary, weight: 0, reason: action.reason },
        },
      )
    }

    case 'revert': {
      if (!channel) return conflict('stable이 아직 없다')
      const target = rollout.previousStable
      if (!target) return conflict('되돌아갈 직전 stable 기록이 없다. `kkanari promote <id>`로 직접 지정한다')
      if (target === channel.stable) return done(null, rollout, { noop: true })
      const from = channel.stable
      const events: NotifyEvent[] = []
      if (channel.canary) {
        events.push({ type: 'rolled-back', release: channel.canary, reason: 'stable을 되돌리며 함께 중단', auto: false })
      }
      events.push({ type: 'reverted', release: target, from })
      return done(
        { ...channel, stable: target, canary: null, weight: 0, segments: [], previews: channel.previews.filter((p) => p !== target) },
        { ...idleFields(rollout), previousStable: from },
        { events, requires: [target], history: { release: target, weight: 100, ...(action.reason ? { reason: action.reason } : {}) } },
      )
    }

    case 'pause': {
      if (!channel?.canary) return conflict('멈출 canary가 없다')
      if (rollout.phase === 'paused') return done(null, rollout, { noop: true })
      const reason = action.reason ?? '수동'
      return done(
        null,
        { ...rollout, phase: 'paused', resumePhase: rollout.phase === 'awaiting-approval' ? 'awaiting-approval' : 'progressing' },
        {
          events: [{ type: 'paused', release: channel.canary, reason, auto: action.auto === true }],
          history: { release: channel.canary, weight: channel.weight, reason },
        },
      )
    }

    case 'resume': {
      if (!channel?.canary || rollout.phase !== 'paused') return conflict('멈춰 있는 canary가 없다')
      return done(
        null,
        // 멈춘 동안 흐른 시간은 대기 시간으로 치지 않는다
        { ...rollout, phase: rollout.resumePhase ?? 'progressing', resumePhase: null, stepStartedAt: at },
        {
          events: [{ type: 'resumed', release: channel.canary }],
          history: { release: channel.canary, weight: channel.weight },
        },
      )
    }

    case 'preview-add': {
      if (!channel) return conflict('stable이 아직 없다. 먼저 deploy한다')
      if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다`)
      if (action.release === channel.stable || action.release === channel.canary || channel.previews.includes(action.release)) {
        return done(null, rollout, { noop: true, notes: ['이미 미리 볼 수 있는 릴리스다'] })
      }
      if (channel.previews.length >= MAX_PREVIEWS) {
        return conflict(`미리 보기는 ${MAX_PREVIEWS}개까지다. \`kkanari preview rm <id>\`로 정리한다`)
      }
      return done(
        { ...channel, previews: [...channel.previews, action.release] },
        rollout,
        { requires: [action.release], history: { release: action.release, weight: 0 } },
      )
    }

    case 'preview-remove': {
      if (!channel?.previews.includes(action.release)) return done(null, rollout, { noop: true })
      return done(
        { ...channel, previews: channel.previews.filter((p) => p !== action.release) },
        rollout,
        { history: { release: action.release, weight: 0 } },
      )
    }

    case 'segment': {
      if (!isSegmentName(action.name) || !(action.name in ctx.config.segments)) {
        return invalid(`설정의 segments에 없는 대상이다: ${action.name}`)
      }
      if (!channel?.canary) return conflict('canary가 없다. 대상은 진행 중인 canary에만 켠다')
      const has = (channel.segments ?? []).includes(action.name)
      if (has === action.on) return done(null, rollout, { noop: true, notes: [`${action.name}는 이미 ${action.on ? '켜져' : '꺼져'} 있다`] })
      const segments = action.on ? [...(channel.segments ?? []), action.name] : (channel.segments ?? []).filter((s) => s !== action.name)
      const notes: string[] = []
      if (rollout.step !== null && ctx.config.rollout.steps.length) notes.push('자동 진행을 멈췄다. 이후 단계는 수동으로 조절한다')
      return done(
        { ...channel, segments },
        { ...rollout, step: null },
        {
          events: [{ type: 'segment-changed', release: channel.canary, segment: action.name, on: action.on }],
          requires: [channel.canary, channel.stable],
          notes,
          history: { release: channel.canary, weight: channel.weight, reason: `대상 ${action.name} ${action.on ? '켬' : '끔'}` },
        },
      )
    }

    case 'fix': {
      if (!isSegmentName(action.segment) || !(action.segment in ctx.config.segments)) {
        return invalid(`설정의 segments에 없는 대상이다: ${action.segment}`)
      }
      if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다`)
      if (!channel) return conflict('stable이 아직 없다. 먼저 deploy한다')
      if ((channel.fixed ?? {})[action.segment] === action.release) return done(null, rollout, { noop: true })
      return done(
        { ...channel, fixed: { ...(channel.fixed ?? {}), [action.segment]: action.release } },
        rollout,
        {
          events: [{ type: 'fixed', segment: action.segment, release: action.release }],
          requires: [action.release],
          history: { release: action.release, weight: 0, reason: `대상 ${action.segment} 고정` },
        },
      )
    }

    case 'unfix': {
      if (!channel || !(action.segment in (channel.fixed ?? {}))) return done(null, rollout, { noop: true, notes: [`${action.segment}는 고정돼 있지 않다`] })
      const release = channel.fixed[action.segment]!
      const fixed = { ...channel.fixed }
      delete fixed[action.segment]
      return done(
        { ...channel, fixed },
        rollout,
        {
          events: [{ type: 'fixed', segment: action.segment, release: null }],
          history: { release, weight: 0, reason: `대상 ${action.segment} 고정 해제` },
        },
      )
    }

    case 'guard-status': {
      if (action.available) {
        const failures = rollout.guardFailures
        if (action.insufficient) {
          // 표본 부족이 이어지면 한 번 알린다. 잘못 연결돼도 오류가 아니라 0이 오므로 이것이 유일한 신호다
          const since = rollout.insufficientSince ?? at
          const minutes = Math.floor((ctx.now.getTime() - Date.parse(since)) / 60_000)
          const due = !rollout.insufficientAlerted && ctx.now.getTime() - Date.parse(since) >= (ctx.config.guard?.insufficientAlertMs ?? 3_600_000)
          const next = { ...rollout, guardFailures: 0, insufficientSince: since, insufficientAlerted: rollout.insufficientAlerted === true || due }
          if (!due && rollout.insufficientSince && failures === 0) return done(null, rollout, { noop: true })
          return done(null, next, {
            events:
              due && channel?.canary
                ? [{ type: 'guard-insufficient', release: channel.canary, minutes, canarySamples: action.insufficient.canarySamples, stableSamples: action.insufficient.stableSamples }]
                : [],
          })
        }
        if (failures === 0 && !rollout.insufficientSince) return done(null, rollout, { noop: true })
        return done(null, { ...rollout, guardFailures: 0, insufficientSince: null, insufficientAlerted: false })
      }
      const count = rollout.guardFailures + 1
      return done(
        null,
        { ...rollout, guardFailures: count },
        {
          events:
            count === GUARD_FAILURE_ALERT && channel?.canary
              ? [{ type: 'guard-unavailable', release: channel.canary, consecutive: count, error: action.error ?? '' }]
              : [],
        },
      )
    }
  }
}

function sameChannel(a: ChannelState, b: ChannelState): boolean {
  return (
    a.stable === b.stable &&
    a.canary === b.canary &&
    a.weight === b.weight &&
    a.salt === b.salt &&
    a.previews.length === b.previews.length &&
    a.previews.every((p, i) => p === b.previews[i]) &&
    JSON.stringify(a.segments ?? []) === JSON.stringify(b.segments ?? []) &&
    JSON.stringify(a.fixed ?? {}) === JSON.stringify(b.fixed ?? {})
  )
}

/** 이번 단계에서 새로 켠 대상 (알림용) */
function addedSegments(channel: ChannelState, next: string[]): { segments?: string[] } {
  const added = next.filter((s) => !(channel.segments ?? []).includes(s))
  return added.length ? { segments: added } : {}
}

function segmentReason(channel: ChannelState, next: string[]): { reason?: string } {
  const added = next.filter((s) => !(channel.segments ?? []).includes(s))
  return added.length ? { reason: `대상 ${added.join(', ')} 켬` } : {}
}
