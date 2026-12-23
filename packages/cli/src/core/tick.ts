import type { ChannelState } from '@kkanari/edge'
import type { HistoryEntry, KvsView } from '../ports/index.js'
import { emptyChannel, liveCanary, seconds } from './actions.js'
import type { GuardSpec, Verdict } from './guard.js'
import type { PlanStep, RunState } from './run.js'

/**
 * 자동 진행이 한 번 돌 때 무엇을 할지 계산한다. 아무것도 읽거나 쓰지 않는다.
 * 스케줄러(Lambda), `kkanari tick`, `canary --watch`가 모두 이것을 쓴다.
 */

/** 유효 시간은 이만큼 지날 때마다 다시 늘린다. 매번 늘리면 KVS 쓰기가 분마다 생긴다 */
export const RENEW_EVERY_SEC = 600

/** 사람에게 알릴 일. 알림 채널로도 가고 `--watch`의 출력에도 쓴다 */
export type TickEvent =
  | { type: 'expired'; release: string }
  | { type: 'rolled-back'; release: string; reason: string }
  | { type: 'paused'; release: string; reason: string }
  | { type: 'advanced'; release: string; weight: number; segments: string[] }
  | { type: 'approval-needed'; release: string; weight: number }
  /** 진행 상태를 읽을 수 없다. 올리지도 연장하지도 않는다 */
  | { type: 'run-unreadable'; release: string; detail: string }
  /** 진행 상태가 이 프로그램보다 새 형식이다. 아무것도 하지 않는다 */
  | { type: 'upgrade-needed'; release: string; version: number }
  | { type: 'wrong-app'; app: string }
  | { type: 'metrics-unavailable'; release: string; error: string }
  | { type: 'insufficient'; release: string; side: 'canary' | 'rest'; samples: number; need: number }

export type TickPlan =
  /** 쓸 것이 없다 */
  | { kind: 'idle'; state: IdleState; events: TickEvent[] }
  | {
      kind: 'write'
      what: 'expire' | 'rollback' | 'pause' | 'advance' | 'await-approval' | 'renew'
      channel: ChannelState
      run: RunState | null
      /** 이력에 남길 것. 유효 시간만 늘릴 때는 남기지 않는다 */
      history: HistoryEntry | null
      events: TickEvent[]
    }

export type IdleState =
  /** KVS 값이 없거나 읽을 수 없다 */
  | 'unknown'
  | 'wrong-app'
  | 'no-canary'
  /** 진행 상태를 읽을 수 없거나 새 형식이다 */
  | 'blocked'
  | 'waiting'

/** 저장된 롤백 기준을 꺼낸다. 모양이 틀리면 null이 아니라 undefined (깨진 것이다) */
export function readGuard(raw: Record<string, unknown> | null): GuardSpec | null | undefined {
  if (raw === null) return null
  const g = raw as Partial<GuardSpec>
  const ok =
    Array.isArray(g.rules) &&
    g.rules.length > 0 &&
    g.rules.every(
      (r) =>
        r &&
        typeof r === 'object' &&
        r.metric === 'errorRate' &&
        ('compare' in r ? r.compare === 'rest' && typeof r.maxIncrease === 'number' && r.maxIncrease >= 0 : typeof (r as { max?: unknown }).max === 'number'),
    ) &&
    typeof g.minSamples === 'number' &&
    g.minSamples >= 1 &&
    (g.windowMs === null || (typeof g.windowMs === 'number' && g.windowMs > 0)) &&
    typeof g.confidence === 'number' &&
    g.confidence >= 0.5 &&
    g.confidence < 1 &&
    (g.onFail === 'rollback' || g.onFail === 'pause')
  return ok ? (g as GuardSpec) : undefined
}

/**
 * 자동 진행이 맡을 카나리. 없으면 null.
 * 나가고 있고(만료 전), 이 앱의 것이고, 진행 상태가 그 카나리의 것일 때만이다.
 * 호출자는 이것이 있을 때만 지표와 릴리스 파일을 읽는다.
 */
export function tickTarget(view: KvsView, app: string, now: Date): { release: string; run: RunState; guard: GuardSpec | null } | null {
  const ch = view.channel
  if (view.channelState !== 'ok' || !ch || ch.app !== app || !liveCanary(ch, now)) return null
  if (view.run.kind !== 'run' || view.run.run.canary !== ch.canary || view.run.run.salt !== ch.salt) return null
  const guard = readGuard(view.run.run.guard)
  if (guard === undefined) return null
  return { release: ch.canary as string, run: view.run.run, guard }
}

export interface TickInput {
  view: KvsView
  app: string
  now: Date
  /** 지표 판정. 기준이 없으면 disabled */
  verdict: Verdict
  /** 릴리스 파일이 **없다는 답**을 받았다. 권한 거부나 무응답은 false다 */
  releaseGone: boolean
  /** 기록에 남길 실행자 */
  actor: string
}

export function planTick(input: TickInput): TickPlan {
  const { view, app, now, verdict } = input
  const nowSec = seconds(now)
  const at = now.toISOString()
  const idle = (state: IdleState, events: TickEvent[] = []): TickPlan => ({ kind: 'idle', state, events })

  if (view.channelState !== 'ok' || !view.channel) return idle('unknown')
  const ch = view.channel
  // 앱이 맞는지는 KVS의 값으로만 판단한다. 다르면 아무것도 바꾸지 않는다
  if (ch.app !== app) return idle('wrong-app', [{ type: 'wrong-app', app: ch.app }])
  if (!ch.canary) return idle('no-canary')
  const release = ch.canary
  const rev = ch.rev + 1
  const entry = (action: string, weight: number, reason?: string, when = at): HistoryEntry => ({ at: when, action, release, weight, ...(weight !== ch.weight ? { from: ch.weight } : {}), actor: input.actor, ...(reason ? { reason } : {}) })

  /** 카나리를 끈 값. 그 릴리스에 묶인 대상 고정도 푼다 */
  const ended = (): ChannelState => {
    const fixed: Record<string, string> = {}
    for (const [name, id] of Object.entries(ch.fixed)) if (id !== release) fixed[name] = id
    return { ...emptyChannel(ch.app, rev, ch), fixed }
  }
  const rollback = (reason: string): TickPlan => ({
    kind: 'write',
    what: 'rollback',
    channel: ended(),
    run: null,
    history: entry('auto-rollback', 0, reason),
    events: [{ type: 'rolled-back', release, reason }],
  })

  // 만료된 카나리는 이미 방문자에게 나가지 않는다. 값만 정리하고 한 번 알린다. 다시 켜지 않는다
  if (!liveCanary(ch, now)) {
    return { kind: 'write', what: 'expire', channel: ended(), run: null, history: entry('expire', 0, '유효 시간이 지남', ch.expires !== null ? new Date(ch.expires * 1000).toISOString() : at), events: [{ type: 'expired', release }] }
  }

  // 진행 상태가 새 형식이면 이 프로그램이 낡은 것이다. 올리지도, 연장하지도, 롤백하지도 않는다
  if (view.run.kind === 'newer') return idle('blocked', [{ type: 'upgrade-needed', release, version: view.run.version }])
  const run = view.run.kind === 'run' && view.run.run.canary === release && view.run.run.salt === ch.salt ? view.run.run : null
  const guard = run ? readGuard(run.guard) : undefined
  if (!run || guard === undefined) {
    // 유효 시간이 있으면 손대지 않는다. 연장하지 않으므로 유효 시간 안에 저절로 꺼진다.
    // 유효 시간을 껐으면 롤백 기준도 없고 저절로 꺼지지도 않으니 롤백한다
    if (ch.expires === null) return rollback('진행 상태를 읽을 수 없고 유효 시간도 꺼져 있다')
    return idle('blocked', [{ type: 'run-unreadable', release, detail: `올리지도 연장하지도 않는다. ${Math.max(1, Math.ceil((ch.expires - nowSec) / 60))}분 안에 저절로 꺼진다` }])
  }

  if (input.releaseGone) return rollback('릴리스 파일이 버킷에 없다')

  const events: TickEvent[] = []
  if (verdict.status === 'fail') {
    if (guard && guard.onFail === 'pause') {
      if (run.phase === 'paused') return idle('waiting')
      return {
        kind: 'write',
        what: 'pause',
        channel: { ...ch, rev },
        run: { ...run, phase: 'paused', resumePhase: run.phase },
        history: entry('auto-pause', ch.weight, verdict.detail),
        events: [{ type: 'paused', release, reason: verdict.detail }],
      }
    }
    return rollback(verdict.detail)
  }
  if (verdict.status === 'unavailable') events.push({ type: 'metrics-unavailable', release, error: verdict.error })
  if (verdict.status === 'insufficient') events.push({ type: 'insufficient', release, side: verdict.side, samples: verdict.samples, need: verdict.need })

  // 유효 시간 연장. 지표를 읽지 못해도 연장한다(지표 도구의 장애로 카나리가 꺼지지 않게)
  const lease = run.leaseSec
  const renew = lease !== null && ch.expires !== null && ch.expires - nowSec <= lease - Math.min(RENEW_EVERY_SEC, Math.floor(lease / 3))
  const expires = renew ? nowSec + (lease as number) : ch.expires

  // 단계 올리기. 지표가 좋다고 확인됐을 때만(기준이 없으면 시간만 본다), 한 번에 한 단계만
  const plan = run.plan
  const healthy = verdict.status === 'pass' || verdict.status === 'disabled'
  if (run.phase === 'progressing' && plan && run.step !== null && healthy) {
    const current: PlanStep | undefined = run.step >= 0 ? plan[run.step] : undefined
    const next = plan[run.step + 1]
    // 기록의 시각이 미래면(서버 시각이 어긋남) 기다린다
    const waited = nowSec - run.stepAt
    const due = waited >= 0 && waited >= (current ? current.pauseSec : 0)
    if (next && due) {
      if (next.approval) {
        return {
          kind: 'write',
          what: 'await-approval',
          channel: { ...ch, expires, rev },
          run: { ...run, phase: 'awaiting-approval' },
          history: entry('await-approval', ch.weight, `다음 단계 ${next.weight}%`),
          events: [...events, { type: 'approval-needed', release, weight: next.weight }],
        }
      }
      return {
        kind: 'write',
        what: 'advance',
        channel: { ...ch, weight: next.weight, segments: next.segments, expires, rev },
        run: { ...run, step: run.step + 1, stepAt: nowSec },
        history: entry('advance', next.weight),
        events: [...events, { type: 'advanced', release, weight: next.weight, segments: next.segments }],
      }
    }
  }

  if (renew) return { kind: 'write', what: 'renew', channel: { ...ch, expires, rev }, run, history: null, events }
  return idle('waiting', events)
}
