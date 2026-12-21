import type { ChannelState } from '@kkanari/edge'
import type { ResolvedConfig } from './config.js'
import type { Verdict } from './guard.js'
import type { Action, RolloutState } from './state.js'

export interface Decision {
  /** 할 일이 없으면 null */
  action: Action | null
  reason: string
}

/**
 * tick 한 번에 무엇을 할지 정한다. 한 번에 한 단계만 움직인다.
 * 돌려준 Action은 사람이 친 명령과 똑같이 applyAction을 거친다.
 */
export function decide(
  channel: ChannelState | null,
  rollout: RolloutState,
  verdict: Verdict,
  config: ResolvedConfig,
  now: Date,
): Decision {
  if (!channel?.canary || rollout.phase === 'idle') return { action: null, reason: 'canary가 없다' }

  // 지표는 멈춰 있을 때도, 승인을 기다릴 때도, 수동 조작 중에도 본다
  if (verdict.status === 'fail') {
    if (config.guard?.onFail === 'pause') {
      if (rollout.phase === 'paused') return { action: null, reason: `규칙 위반이 이어지고 있다 (이미 멈춤): ${verdict.detail}` }
      return { action: { type: 'pause', reason: verdict.detail, auto: true }, reason: verdict.detail }
    }
    return { action: { type: 'rollback', reason: verdict.detail, auto: true }, reason: verdict.detail }
  }
  if (verdict.status === 'unavailable') {
    return { action: null, reason: `지표를 읽지 못해 판단을 보류한다: ${verdict.error}` }
  }
  if (verdict.status === 'skipped') return { action: null, reason: '지표를 읽지 않아 판단을 보류한다' }

  if (rollout.phase === 'paused') return { action: null, reason: '멈춰 있다 (resume으로 재개)' }
  if (rollout.phase === 'awaiting-approval') return { action: null, reason: '승인을 기다린다 (approve)' }
  if (rollout.step === null) return { action: null, reason: '수동 조작 중이라 자동 진행하지 않는다' }

  const steps = config.rollout.steps
  const current = steps[rollout.step]
  if (!current) return { action: null, reason: '현재 단계가 설정에 없다 (rollout.steps가 바뀌었나?)' }
  const nextIndex = rollout.step + 1
  const next = steps[nextIndex]
  if (!next) return { action: null, reason: '마지막 단계다. promote 또는 rollback을 기다린다' }

  const startedAt = rollout.stepStartedAt ? Date.parse(rollout.stepStartedAt) : now.getTime()
  const remaining = startedAt + current.pauseMs - now.getTime()
  if (remaining > 0) return { action: null, reason: `이 단계의 대기 시간이 ${Math.ceil(remaining / 60_000)}분 남았다` }

  // 비율 0에 대상만 켠 단계(사내 먼저 등)는 표본이 적은 게 정상이다. 시간과 승인으로 넘긴다.
  // 규칙 위반(fail)은 위에서 이미 걸렀다
  const segmentOnly = current.weight === 0 && current.segments.length > 0
  if (verdict.status === 'insufficient' && !segmentOnly) {
    return { action: null, reason: `표본이 부족해 올리지 않는다 (${verdict.samples}/${verdict.need})` }
  }

  if (next.approval) {
    return { action: { type: 'request-approval', nextStep: nextIndex }, reason: `다음 단계(${next.weight}%)는 승인이 필요하다` }
  }
  if (verdict.status === 'insufficient') {
    return {
      action: { type: 'advance', toStep: nextIndex },
      reason: `다음 단계 ${next.weight}%로 올린다. 대상만 켠 단계라 표본 부족(${verdict.samples}/${verdict.need})은 보지 않았다`,
    }
  }
  if (verdict.status === 'disabled') {
    return {
      action: { type: 'advance', toStep: nextIndex, unguarded: true },
      reason: `다음 단계 ${next.weight}%로 올린다. guard가 없어 오류율은 보지 않았다`,
    }
  }
  return { action: { type: 'advance', toStep: nextIndex }, reason: `다음 단계 ${next.weight}%로 올린다` }
}

/** 지표를 볼 구간. 카나리가 시작되기 전의 값은 섞지 않는다 */
export function guardWindow(rollout: RolloutState, config: ResolvedConfig, now: Date): { since: Date; until: Date } {
  const started = rollout.startedAt ? Date.parse(rollout.startedAt) : now.getTime()
  const windowMs = config.guard?.windowMs ?? null
  const since = windowMs === null ? started : Math.max(started, now.getTime() - windowMs)
  return { since: new Date(since), until: now }
}
