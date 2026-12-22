import type { ChannelState } from '@kkanari/edge'
import { evaluate, type GuardSpec, type Verdict } from '../core/guard.js'
import type { RunState } from '../core/run.js'
import { planTick, tickTarget, type TickEvent, type TickPlan } from '../core/tick.js'
import { ConflictError, type KvsView } from '../ports/index.js'
import type { Ctx, Status } from './context.js'
import { buildStatus } from './run.js'

export interface TickResult {
  /**
   * 이번에 한 일.
   * unknown: KVS를 읽지 못했다. changed: 쓰려는 사이에 상태가 바뀌어 하지 않았다(다음에 다시 본다).
   * rollback-failed: 롤백해야 하는데 쓰지 못했다. **반드시 알려야 한다**
   */
  did: 'nothing' | 'unknown' | 'changed' | 'rollback-failed' | Extract<TickPlan, { kind: 'write' }>['what']
  events: TickEvent[]
  /** 끝난 뒤의 상태. KVS를 읽지 못했으면 null */
  status: Status | null
  verdict: Verdict | null
  /** 읽지 못했거나 쓰지 못한 이유 */
  error?: string
  /** 이력을 남기지 못했다. 방문자에게는 반영됐다 */
  recordFailed?: string
}

const WRITE_ATTEMPTS = 4

const sameCanary = (a: ChannelState | null, b: ChannelState | null): boolean =>
  !!a && !!b && a.canary === b.canary && a.salt === b.salt && a.weight === b.weight && a.segments.join(',') === b.segments.join(',')

/** 지표를 읽어 판정한다. 읽지 못하면 unavailable이다(던지지 않는다) */
export async function measure(ctx: Ctx, release: string, run: RunState, guard: GuardSpec | null): Promise<Verdict> {
  if (!guard) return { status: 'disabled' }
  const until = ctx.clock.now()
  const since = new Date(guard.windowMs === null ? run.startedAt * 1000 : Math.max(run.startedAt * 1000, until.getTime() - guard.windowMs))
  const failed = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)))
  let provider
  try {
    provider = await ctx.metrics()
  } catch (e) {
    return { status: 'unavailable', error: `지표 도구에 연결하지 못했다: ${failed(e).message}` }
  }
  // 같은 구간으로 두 번 조회한다. 전체에서 카나리를 빼서 나머지를 구한다
  const [canary, total] = await Promise.all([
    provider.getStats({ release, since, until }).catch(failed),
    provider.getStats({ since, until }).catch(failed),
  ])
  return evaluate(guard, canary, total)
}

/**
 * 자동 진행을 한 번 돌린다. 만료 정리, 유효 시간 연장, 지표 판정과 자동 롤백, 단계 올리기.
 *
 * KVS는 한 번 읽고(GetKey 두 번) 그 값으로 판단한다. 쓸 일이 생기면 그때 ETag와 함께 다시 읽어
 * 판단한 것과 같은지 본다. 다르면 하지 않는다. 사람이 그새 바꿨으면 그 사람의 뜻이 우선이다.
 * 롤백만은 다시 판단해서 여전히 롤백이면 끝까지 한다.
 */
export async function tick(ctx: Ctx): Promise<TickResult> {
  const app = ctx.config.app
  let view: KvsView
  try {
    view = await ctx.store.read()
  } catch (e) {
    return { did: 'unknown', events: [], status: null, verdict: null, error: `KVS를 읽지 못했다: ${(e as Error).message}` }
  }

  const judge = async (v: KvsView): Promise<{ plan: TickPlan; verdict: Verdict | null }> => {
    const target = tickTarget(v, app, ctx.clock.now())
    let verdict: Verdict = { status: 'disabled' }
    let releaseGone = false
    if (target) {
      try {
        // 없다는 답일 때만 롤백한다. 권한 거부나 무응답은 던져지고, 그때는 롤백하지 않는다
        releaseGone = (await ctx.storage.getMeta(target.release)) === null
      } catch (e) {
        ctx.log.warn(`릴리스 ${target.release}의 파일을 확인하지 못했다: ${(e as Error).message}`)
      }
      if (!releaseGone) verdict = await measure(ctx, target.release, target.run, target.guard)
    }
    return { plan: planTick({ view: v, app, now: ctx.clock.now(), verdict, releaseGone, actor: ctx.actor }), verdict: target ? verdict : null }
  }

  let { plan, verdict } = await judge(view)
  // 진행 상태가 비었거나 다른 카나리의 것이면 두 키를 읽는 사이에 누가 쓴 것일 수 있다. 한 번 다시 읽는다
  if (plan.kind === 'idle' && plan.state === 'blocked' && view.run.kind !== 'newer') {
    try {
      view = await ctx.store.read()
      ;({ plan, verdict } = await judge(view))
    } catch (e) {
      return { did: 'unknown', events: [], status: null, verdict: null, error: `KVS를 읽지 못했다: ${(e as Error).message}` }
    }
  }
  if (plan.kind === 'idle') {
    return { did: plan.state === 'unknown' ? 'unknown' : 'nothing', events: plan.events, status: buildStatus(ctx, view), verdict, ...(plan.state === 'unknown' ? { error: 'KVS에 값이 없거나 읽을 수 없다' } : {}) }
  }
  if (ctx.dryRun) return { did: plan.what, events: plan.events, status: buildStatus(ctx, view), verdict }

  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    let opened
    try {
      opened = await ctx.store.open()
    } catch (e) {
      const error = `KVS에 쓰려고 읽다가 실패했다: ${(e as Error).message}`
      return { did: plan.what === 'rollback' ? 'rollback-failed' : 'unknown', events: plan.events, status: buildStatus(ctx, view), verdict, error }
    }
    if (!sameCanary(opened.view.channel, view.channel) || (opened.view.channel as ChannelState).rev !== (view.channel as ChannelState).rev) {
      // 판단한 뒤에 누가 썼다. 롤백이 아니면 이번에는 하지 않는다
      if (plan.what !== 'rollback') return { did: 'changed', events: [], status: buildStatus(ctx, opened.view), verdict }
      view = opened.view
      const again = await judge(view)
      // 그새 꺼졌거나 다른 카나리가 됐으면 롤백할 것이 없다
      if (again.plan.kind !== 'write' || again.plan.what !== 'rollback') return { did: 'changed', events: [], status: buildStatus(ctx, view), verdict: again.verdict }
      plan = again.plan
      verdict = again.verdict
    }
    try {
      await ctx.store.write(plan.channel, plan.run, opened.etag)
    } catch (e) {
      if (e instanceof ConflictError) {
        if (plan.what !== 'rollback') return { did: 'changed', events: [], status: buildStatus(ctx, view), verdict }
        continue
      }
      const error = `KVS에 쓰지 못했다: ${(e as Error).message}`
      return { did: plan.what === 'rollback' ? 'rollback-failed' : 'unknown', events: plan.events, status: buildStatus(ctx, view), verdict, error }
    }
    const rev = plan.channel.rev
    const after = { channel: plan.channel, channelState: 'ok' as const, run: plan.run ? ({ kind: 'run', rev, run: plan.run } as const) : ({ kind: 'empty', rev } as const) }
    let recordFailed: string | undefined
    if (plan.history) {
      try {
        await ctx.storage.appendHistory(plan.history)
      } catch (e) {
        recordFailed = `이력을 남기지 못했다: ${(e as Error).message}`
      }
    }
    return { did: plan.what, events: plan.events, status: buildStatus(ctx, after), verdict, ...(recordFailed ? { recordFailed } : {}) }
  }
  return { did: 'rollback-failed', events: plan.events, status: buildStatus(ctx, view), verdict, error: '다른 변경과 계속 겹쳐 롤백을 쓰지 못했다' }
}

/** 사람이 읽는 한 줄 */
export function describeEvent(e: TickEvent): string {
  switch (e.type) {
    case 'expired':
      return `카나리 ${e.release}의 유효 시간이 지나 꺼졌다. 값을 정리했다`
    case 'rolled-back':
      return `카나리 ${e.release}를 자동으로 롤백했다: ${e.reason}`
    case 'paused':
      return `카나리 ${e.release}의 자동 진행을 멈췄다: ${e.reason}`
    case 'advanced':
      return `카나리 ${e.release}를 ${e.weight}%${e.segments.length ? ` + 대상 ${e.segments.join(', ')}` : ''}로 올렸다`
    case 'approval-needed':
      return `카나리 ${e.release}를 ${e.weight}%로 올리려면 승인이 필요하다: kkanari approve ${e.release}`
    case 'run-unreadable':
      return `카나리 ${e.release}의 진행 상태를 읽을 수 없다. ${e.detail}`
    case 'upgrade-needed':
      return `카나리 ${e.release}의 진행 상태가 이 프로그램보다 새 형식(v${e.version})이다. 올리지도 연장하지도 롤백하지도 않는다. 자동 진행을 돌리는 쪽을 새 버전으로 올린다`
    case 'wrong-app':
      return `이 KVS 키는 앱 '${e.app}'의 것이다. 아무것도 바꾸지 않았다`
    case 'metrics-unavailable':
      return `지표를 읽지 못해 올리지도 롤백하지도 않는다: ${e.error}`
    case 'insufficient':
      return e.side === 'canary' ? `카나리 표본이 모자라 기다린다 (${e.samples}/${e.need})` : `나머지(카나리가 아닌 쪽) 표본이 모자라 비교하지 못하고 기다린다 (${e.samples}/${e.need})`
  }
}

/**
 * `--watch`의 결과.
 * - last-step: 일정의 마지막 단계까지 올라갔다
 * - awaiting-approval: 승인을 기다린다
 * - finished: 누군가 finish로 끝냈다
 * - timeout: 시간이 다 됐다. 카나리는 그대로 나가고 있다
 * - rolled-back / paused: 지표가 나빠 자동으로 롤백됐다 / 멈췄다
 * - ended: 다른 사람의 롤백, 교체, 만료로 끝났다
 * - unknown: 마지막 확인이 실패했다. 지금 상태를 모른다
 */
export type WatchOutcome = 'last-step' | 'awaiting-approval' | 'finished' | 'timeout' | 'rolled-back' | 'paused' | 'ended' | 'unknown'

export interface WatchResult {
  outcome: WatchOutcome
  /** 0 완료·승인 대기·시간 초과 / 5 자동 롤백·자동 멈춤 / 7 남이 끝냄 / 1 확인하지 못함 */
  exitCode: 0 | 1 | 5 | 7
  status: Status | null
  detail: string
}

export interface WatchOptions {
  /** 지켜볼 카나리. 이것이 아니게 되면 끝낸다 */
  release: string
  /** 그 카나리를 시작할 때의 salt. 같은 릴리스를 누가 다시 시작한 것과 구분한다. 모르면 처음 읽은 값을 쓴다 */
  salt?: string
  intervalMs: number
  timeoutMs: number
  onTick?: (r: TickResult) => void | Promise<void>
}

/** 일정의 대기 시간을 모두 더한 것(초). 마지막 단계 뒤의 대기는 뺀다 */
export function planDurationSec(plan: { pauseSec: number }[] | null): number {
  if (!plan) return 0
  return plan.slice(0, -1).reduce((sum, s) => sum + s.pauseSec, 0)
}

/**
 * 내가 시작한 카나리를 끝까지 지켜본다. 주기마다 tick을 돌리고, 그 카나리의 결과로 끝난다.
 * 다른 카나리로 바뀌어도 그것을 이어서 지켜보지 않는다.
 */
export async function watch(ctx: Ctx, opts: WatchOptions): Promise<WatchResult> {
  const startMs = ctx.clock.now().getTime()
  let salt = opts.salt
  let last: TickResult | null = null

  /** 내 카나리가 사라졌다. 왜 사라졌는지 이력에서 찾는다 */
  const gone = async (status: Status | null): Promise<WatchResult> => {
    let action: string | null = null
    let reason = ''
    try {
      const row = (await ctx.storage.listHistory(20)).find((h) => h.release === opts.release && h.action !== 'advance' && h.action !== 'await-approval')
      if (row) {
        action = row.action
        reason = row.reason ?? ''
      }
    } catch {
      // 이력을 못 읽어도 끝났다는 것은 안다
    }
    if (action === 'auto-rollback') return { outcome: 'rolled-back', exitCode: 5, status, detail: `카나리 ${opts.release}가 자동으로 롤백됐다${reason ? `: ${reason}` : ''}` }
    if (action === 'finish') return { outcome: 'finished', exitCode: 0, status, detail: `카나리 ${opts.release}를 finish로 끝냈다` }
    const how = action === 'rollback' ? '롤백됐다' : action === 'expire' ? '유효 시간이 지나 꺼졌다' : '끝났거나 다른 카나리로 바뀌었다'
    return { outcome: 'ended', exitCode: 7, status, detail: `지켜보던 카나리 ${opts.release}가 ${how}${reason ? ` (${reason})` : ''}` }
  }

  for (;;) {
    const r = await tick(ctx)
    last = r
    await opts.onTick?.(r)
    if (r.did === 'rollback-failed') return { outcome: 'unknown', exitCode: 1, status: r.status, detail: `롤백해야 하는데 쓰지 못했다: ${r.error ?? ''}. 직접 끈다: kkanari rollback ${opts.release}` }
    if (r.status && r.status.kvs === 'ok') {
      const s = r.status
      const mine = s.canary === opts.release && s.live && (salt === undefined || s.salt === salt)
      if (r.did === 'rollback' && r.events.some((e) => e.type === 'rolled-back' && e.release === opts.release)) {
        const e = r.events.find((x) => x.type === 'rolled-back') as Extract<TickEvent, { type: 'rolled-back' }>
        return { outcome: 'rolled-back', exitCode: 5, status: s, detail: `카나리 ${opts.release}를 자동으로 롤백했다: ${e.reason}` }
      }
      if (!mine) return gone(s)
      if (salt === undefined) salt = s.salt ?? undefined
      if (s.phase === 'paused' && r.did === 'pause') return { outcome: 'paused', exitCode: 5, status: s, detail: `지표가 나빠 자동 진행을 멈췄다. 카나리 ${opts.release}는 ${s.weight}%로 나가고 있다` }
      if (s.phase === 'awaiting-approval') return { outcome: 'awaiting-approval', exitCode: 0, status: s, detail: `승인을 기다린다: kkanari approve ${opts.release}` }
      if (s.plan && s.step !== null && s.step >= s.plan.length - 1 && s.phase === 'progressing') {
        return { outcome: 'last-step', exitCode: 0, status: s, detail: `일정의 마지막 단계(${s.weight}%)까지 올라갔다. 사내 배포로 내보낸 뒤 kkanari finish ${opts.release}` }
      }
    }
    if (ctx.clock.now().getTime() - startMs >= opts.timeoutMs) break
    await ctx.clock.sleep(opts.intervalMs)
  }
  // 마지막 확인이 실패였으면 "진행 중"이라고 하지 않는다
  if (!last || last.did === 'unknown' || !last.status) return { outcome: 'unknown', exitCode: 1, status: null, detail: `마지막 확인에 실패해 지금 상태를 모른다${last?.error ? `: ${last.error}` : ''}. kkanari status로 확인한다` }
  return { outcome: 'timeout', exitCode: 0, status: last.status, detail: `지켜보는 시간이 다 됐다. 카나리 ${opts.release}는 그대로 나가고 있고, 지켜보지 않으면 자동 롤백과 유효 시간 연장도 멈춘다` }
}
