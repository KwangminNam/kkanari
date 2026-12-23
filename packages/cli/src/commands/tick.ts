import type { ChannelState } from '@kkanari/edge'
import { emptyChannel } from '../core/actions.js'
import { configId } from '../core/config.js'
import { evaluate, type GuardSpec, type Verdict } from '../core/guard.js'
import type { RunState } from '../core/run.js'
import { RENEW_EVERY_SEC, planTick, tickTarget, type TickEvent, type TickPlan } from '../core/tick.js'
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
  source: TickSource
}

export interface TickOptions {
  /** 되풀이해 도는 프로세스가 들고 다니는 값. 주면 엣지로 먼저 보고 KVS API를 아낀다 */
  cache?: TickCache
  /**
   * 아는 값이 없을 때도 엣지의 "카나리 없음"을 믿을지. 스케줄러는 true다.
   * `watch`는 false다: 방금 시작한 카나리가 퍼지는 동안 엣지가 "없다"고 하면 바로 끝나 버린다
   */
  trustEmpty?: boolean
}

/**
 * 지난번에 KVS API로 읽은(또는 쓴) 값. 같은 프로세스가 tick을 되풀이할 때(스케줄러의 Lambda, `watch`) 들고 다닌다.
 * KVS API는 1,000번에 $1라서, 엣지의 상태 주소가 "그 뒤로 아무도 쓰지 않았다"고 하면 이 값을 그대로 쓴다.
 */
export interface TickCache {
  view: KvsView | null
  /** 마지막으로 KVS API로 읽은 시각(ms) */
  apiAt: number
}

export const newTickCache = (): TickCache => ({ view: null, apiAt: 0 })

/** 엣지의 답과 상관없이 이만큼에 한 번은 KVS API로 확인한다 */
export const FORCE_API_MS = 3_600_000
const PEEK_TIMEOUT_MS = 2_000

/** KVS를 어디서 읽었나. edge는 "카나리가 없다"는 엣지의 답을 믿고 KVS API를 부르지 않은 것이다 */
export type TickSource = 'kvs' | 'cache' | 'edge'

export type Peek = { use: 'api' } | { use: 'cache' } | { use: 'none'; rev: number }

/**
 * 엣지의 상태 주소(`/<prefix>/_canary/now`)를 먼저 본다. KVS API 대신이다.
 * **확실할 때만** API를 건너뛴다: 200이고, JSON이고, 설정 확인값(h)이 내 것이고, 쓰기 번호(r)가 있을 때.
 * 그 밖에는(꺼 둠, 403, HTML, null, 시간 초과) 모두 API로 읽는다.
 */
export async function peek(ctx: Ctx, cache: TickCache): Promise<Peek> {
  const { siteUrl, publicStatus, prefix } = ctx.config.provider
  if (!siteUrl || !publicStatus) return { use: 'api' }
  const nowMs = ctx.clock.now().getTime()
  if (cache.view && nowMs - cache.apiAt >= FORCE_API_MS) return { use: 'api' }
  let body: { c?: unknown; h?: unknown; r?: unknown } | null
  try {
    const res = await Promise.race([
      ctx.fetch(`${siteUrl}/${prefix}/_canary/now`),
      new Promise<null>((done) => {
        const t = setTimeout(() => done(null), PEEK_TIMEOUT_MS)
        if (typeof t === 'object' && 'unref' in t) t.unref()
      }),
    ])
    if (!res || res.status !== 200) return { use: 'api' }
    body = JSON.parse(res.body.toString('utf8')) as typeof body
  } catch {
    return { use: 'api' }
  }
  if (!body || typeof body !== 'object' || body.h !== configId(ctx.config) || typeof body.r !== 'number' || !Number.isInteger(body.r)) return { use: 'api' }
  const known = cache.view && cache.view.channelState === 'ok' && cache.view.channel ? cache.view.channel.rev : null
  if (known !== null) {
    // 엣지의 번호가 내가 아는 것보다 크면 누가 썼다. 같거나 작으면(퍼지는 중) 내가 아는 값이 최신이다
    return body.r > known ? { use: 'api' } : { use: 'cache' }
  }
  // 아는 값이 없다(막 시작한 프로세스). 카나리가 없다는 답만 믿고, 있다면 API로 읽는다
  return body.c === null ? { use: 'none', rev: body.r } : { use: 'api' }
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
export async function tick(ctx: Ctx, opts: TickOptions = {}): Promise<TickResult> {
  const app = ctx.config.app
  const cache = opts.cache
  let view: KvsView
  let source: TickSource = 'kvs'
  const failed = (e: unknown): TickResult => ({ did: 'unknown', events: [], status: null, verdict: null, error: `KVS를 읽지 못했다: ${(e as Error).message}`, source: 'kvs' })
  const readApi = async (): Promise<KvsView> => {
    // 카나리가 없으면 진행 상태 키는 읽지 않는다. 엣지로 볼 수 없는 설치에서는 이것이 매분의 요금이다
    const v = await ctx.store.read({ idleOnce: true })
    if (cache) {
      cache.view = v
      cache.apiAt = ctx.clock.now().getTime()
    }
    return v
  }

  const seen: Peek = cache ? await peek(ctx, cache) : { use: 'api' }
  if (seen.use === 'none' && opts.trustEmpty) {
    // 카나리가 없다. KVS API를 부르지 않는다
    const empty = { channel: emptyChannel(app, seen.rev), channelState: 'ok' as const, run: { kind: 'empty', rev: seen.rev } as const }
    return { did: 'nothing', events: [], status: buildStatus(ctx, empty), verdict: null, source: 'edge' }
  }
  if (seen.use === 'cache' && cache && cache.view) {
    view = cache.view
    source = 'cache'
  } else {
    try {
      view = await readApi()
    } catch (e) {
      return failed(e)
    }
  }
  const remember = (v: KvsView): void => {
    if (cache) cache.view = v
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
      view = await readApi()
      source = 'kvs'
      ;({ plan, verdict } = await judge(view))
    } catch (e) {
      return failed(e)
    }
  }
  if (plan.kind === 'idle') {
    return { did: plan.state === 'unknown' ? 'unknown' : 'nothing', events: plan.events, status: buildStatus(ctx, view), verdict, ...(plan.state === 'unknown' ? { error: 'KVS에 값이 없거나 읽을 수 없다' } : {}), source }
  }
  if (ctx.dryRun) return { did: plan.what, events: plan.events, status: buildStatus(ctx, view), verdict, source }

  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    let opened
    try {
      opened = await ctx.store.open()
    } catch (e) {
      const error = `KVS에 쓰려고 읽다가 실패했다: ${(e as Error).message}`
      return { did: plan.what === 'rollback' ? 'rollback-failed' : 'unknown', events: plan.events, status: buildStatus(ctx, view), verdict, error, source }
    }
    if (!sameCanary(opened.view.channel, view.channel) || (opened.view.channel as ChannelState).rev !== (view.channel as ChannelState).rev) {
      // 판단한 뒤에 누가 썼다. 롤백이 아니면 이번에는 하지 않는다
      remember(opened.view)
      if (plan.what !== 'rollback') return { did: 'changed', events: [], status: buildStatus(ctx, opened.view), verdict, source }
      view = opened.view
      const again = await judge(view)
      // 그새 꺼졌거나 다른 카나리가 됐으면 롤백할 것이 없다
      if (again.plan.kind !== 'write' || again.plan.what !== 'rollback') return { did: 'changed', events: [], status: buildStatus(ctx, view), verdict: again.verdict, source }
      plan = again.plan
      verdict = again.verdict
    }
    try {
      await ctx.store.write(plan.channel, plan.run, opened.etag)
    } catch (e) {
      // 무엇이 써졌는지 모른다. 다음에는 KVS API로 다시 읽는다
      if (cache) cache.view = null
      if (e instanceof ConflictError) {
        if (plan.what !== 'rollback') return { did: 'changed', events: [], status: buildStatus(ctx, view), verdict, source }
        continue
      }
      const error = `KVS에 쓰지 못했다: ${(e as Error).message}`
      return { did: plan.what === 'rollback' ? 'rollback-failed' : 'unknown', events: plan.events, status: buildStatus(ctx, view), verdict, error, source }
    }
    const rev = plan.channel.rev
    const after = { channel: plan.channel, channelState: 'ok' as const, run: plan.run ? ({ kind: 'run', rev, run: plan.run } as const) : ({ kind: 'empty', rev } as const) }
    remember(after)
    let recordFailed: string | undefined
    if (plan.history) {
      try {
        await ctx.storage.appendHistory(plan.history)
      } catch (e) {
        recordFailed = `이력을 남기지 못했다: ${(e as Error).message}`
      }
    }
    return { did: plan.what, events: plan.events, status: buildStatus(ctx, after), verdict, ...(recordFailed ? { recordFailed } : {}), source }
  }
  return { did: 'rollback-failed', events: plan.events, status: buildStatus(ctx, view), verdict, error: '다른 변경과 계속 겹쳐 롤백을 쓰지 못했다', source }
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
      return `카나리 ${e.release}를 ${e.weight}%로 올리려면 승인이 필요하다: kkanari approve ${e.release} --to ${e.weight}`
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

/** KVS API 요금(달러). 함수 밖에서 부르는 호출 1,000번에 1달러다 (2026-12 청구서로 확인) */
export const KVS_API_USD_PER_CALL = 0.001

/**
 * `watch`나 스케줄러가 카나리를 지켜보는 동안 하루에 드는 KVS API 요금의 어림값.
 * 엣지의 상태 주소를 쓸 수 있으면 유효 시간 연장(10분에 한 번, 4번 호출)과 매시 확인만 남는다.
 * 쓸 수 없으면 볼 때마다 두 번씩 읽는다.
 */
export function watchCostPerDay(config: Pick<Ctx['config'], 'provider' | 'rollout'>, intervalMs: number): { usd: number; why: string } {
  const renewals = config.rollout.leaseMs === null ? 0 : (86_400 / RENEW_EVERY_SEC) * 4
  const viaEdge = !!config.provider.siteUrl && config.provider.publicStatus
  if (viaEdge) return { usd: (renewals + 24 * 2) * KVS_API_USD_PER_CALL, why: '' }
  const reads = (86_400_000 / intervalMs) * 2
  return {
    usd: (renewals + reads) * KVS_API_USD_PER_CALL,
    why: config.provider.siteUrl ? 'provider.publicStatus가 꺼져 있어 볼 때마다 KVS API로 읽는다' : 'provider.siteUrl이 없어 볼 때마다 KVS API로 읽는다. 넣으면 줄어든다',
  }
}

/** 단가를 AWS 요금 페이지에서 확인한 날 */
export const KVS_PRICE_CHECKED = '2026-12-22'

/**
 * 자동 진행을 1분마다 돌릴 때의 KVS API 예상 요금. 하루 단위 테스트(tick-cost D-01~D-04)의 호출 수와 같은 식이다.
 * 엣지의 상태 주소로 볼 수 있으면 카나리가 없는 동안은 0이고, 볼 수 없으면 분마다 한 번 읽는다.
 */
export function estimateCost(config: Pick<Ctx['config'], 'provider' | 'rollout'>, intervalMs = 60_000): { viaEdge: boolean; idleMonthUsd: number; canaryDayUsd: number; why: string } {
  const day = watchCostPerDay(config, intervalMs)
  const viaEdge = !!config.provider.siteUrl && config.provider.publicStatus
  const idleMonthUsd = viaEdge ? 0 : (86_400_000 / intervalMs) * 30 * KVS_API_USD_PER_CALL
  return { viaEdge, idleMonthUsd, canaryDayUsd: day.usd, why: day.why }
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
  // 처음 한 번은 KVS API로 읽고, 그 뒤로는 엣지가 "그 뒤로 아무도 쓰지 않았다"고 하면 다시 읽지 않는다
  const cache = newTickCache()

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
    const r = await tick(ctx, { cache })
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
      if (s.phase === 'awaiting-approval') return { outcome: 'awaiting-approval', exitCode: 0, status: s, detail: `승인을 기다린다: kkanari approve ${opts.release}${s.plan && s.step !== null && s.plan[s.step + 1] ? ` --to ${(s.plan[s.step + 1] as { weight: number }).weight}` : ''}` }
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
