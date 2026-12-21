import type { ChannelState } from '@kkanari/edge'
import type { ResolvedConfig } from '../core/config.js'
import type { Verdict } from '../core/guard.js'
import type { Phase, RolloutState } from '../core/state.js'
import type { ChannelStore, Clock, Logger, MetricProvider, Notifier, ReleaseStorage } from '../ports/index.js'

export interface Ctx {
  config: ResolvedConfig
  store: ChannelStore
  storage: ReleaseStorage
  /** guard 설정이 없으면 null */
  metrics: MetricProvider | null
  notifier: Notifier
  clock: Clock
  actor: string
  log: Logger
  dryRun: boolean
}

/**
 * 종료 코드
 * 1 일반 오류 · 2 설정·입력 오류 · 3 상태 충돌 · 4 동시 수정 충돌 · 5 guard 실패로 롤백됨
 */
export type ExitCode = 1 | 2 | 3 | 4 | 5

export type CommandResult<T> =
  | { ok: true; data: T; notes: string[] }
  | { ok: false; exitCode: ExitCode; message: string }

export interface Status {
  app: string
  stable: string | null
  canary: string | null
  weight: number
  previews: string[]
  /** 켜진 대상 (canary가 있을 때만 의미가 있다) */
  segments: string[]
  /** 대상 → 고정된 릴리스 */
  fixed: Record<string, string>
  /** 다음 단계에서 새로 켜질 대상 */
  nextSegments: string[]
  phase: Phase
  step: number | null
  totalSteps: number
  /** 다음 단계의 비율. 없으면 null */
  nextWeight: number | null
  startedAt: string | null
  stepStartedAt: string | null
  previousStable: string | null
  /** stable 미러가 담고 있는 릴리스. stable과 다르면 KVS 장애 때 옛 버전이 나간다 */
  mirror: string | null
  guard: Verdict
  /** KVS와 진행 상태가 어긋나 있으면 그 내용 */
  drift: string | null
}

export function buildStatus(
  config: ResolvedConfig,
  channel: ChannelState | null,
  rollout: RolloutState,
  extra: { mirror: string | null; guard: Verdict; drift: string | null },
): Status {
  const steps = config.rollout.steps
  const next = rollout.step !== null ? steps[rollout.step + 1] : undefined
  return {
    app: config.app,
    stable: channel?.stable ?? null,
    canary: channel?.canary ?? null,
    weight: channel?.weight ?? 0,
    previews: channel?.previews ?? [],
    segments: channel?.canary ? (channel.segments ?? []) : [],
    fixed: channel?.fixed ?? {},
    nextSegments: channel?.canary && next ? next.segments.filter((s) => !(channel.segments ?? []).includes(s)) : [],
    phase: rollout.phase,
    step: rollout.step,
    totalSteps: steps.length,
    nextWeight: channel?.canary && next ? next.weight : null,
    startedAt: rollout.startedAt,
    stepStartedAt: rollout.stepStartedAt,
    previousStable: rollout.previousStable,
    ...extra,
  }
}
