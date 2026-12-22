import { evaluate, type ReleaseStats, type Verdict } from '../core/guard.js'
import { decide, guardWindow } from '../core/planner.js'
import { reconcile } from '../core/state.js'
import { buildStatus, type CommandResult, type Ctx, type Status } from './context.js'
import { runAction, syncMirror } from './run.js'

const METRIC_TIMEOUT_MS = 20_000

export interface TickResult {
  status: Status
  /** 이번 tick이 한 일 */
  did: 'none' | 'advanced' | 'promoted' | 'requested-approval' | 'paused' | 'rolled-back'
  reason: string
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`지표 조회가 ${ms / 1000}초 안에 끝나지 않았다`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function repairMirror(ctx: Ctx): Promise<string | null> {
  try {
    const [{ state }, mirror] = await Promise.all([ctx.store.read(), ctx.storage.getMirror()])
    if (!state || mirror === state.stable || !(await ctx.storage.getMeta(state.stable))) return null
    return await syncMirror(ctx, state.stable)
  } catch (e) {
    ctx.log.warn(`stable 미러를 맞추지 못했다: ${(e as Error).message}`)
    return null
  }
}

/** canary와 stable의 지표를 읽어 판정한다. guard가 없으면 disabled */
export async function readVerdict(ctx: Ctx): Promise<{ verdict: Verdict; canary: string | null }> {
  const now = ctx.clock.now()
  const [{ state: channel }, stored] = await Promise.all([ctx.store.read(), ctx.storage.readRollout()])
  if (!channel?.canary) return { verdict: { status: 'disabled' }, canary: null }
  if (!ctx.config.guard) return { verdict: { status: 'disabled' }, canary: channel.canary }
  // guard를 설정했는데 공급자가 없으면 "guard 없음"이 아니라 "모른다"다. 모르면 올리지 않는다
  if (!ctx.metrics) {
    return { verdict: { status: 'unavailable', error: '지표 공급자가 준비되지 않았다' }, canary: channel.canary }
  }

  const { rollout } = reconcile(channel, stored.rollout, now)
  const window = guardWindow(rollout, ctx.config, now)
  const get = (release: string): Promise<ReleaseStats | Error> =>
    withTimeout(ctx.metrics!.getStats({ release, ...window }), METRIC_TIMEOUT_MS).catch((e: unknown) =>
      e instanceof Error ? e : new Error(String(e)),
    )
  const [canary, stable] = await Promise.all([get(channel.canary), get(channel.stable)])

  // newIssues: "원래 있던 오류"는 카나리 구간보다 넓게(기본 7일) 본다. 드문 기존 오류를 새 오류로 세지 않게 한다
  let stableForIssues = stable
  if (!(stable instanceof Error) && ctx.config.guard.rules.some((r) => r.metric === 'newIssues')) {
    const baseline = await withTimeout(
      ctx.metrics.getStats({ release: channel.stable, since: new Date(window.since.getTime() - ctx.config.guard.issueBaselineMs), until: window.until }),
      METRIC_TIMEOUT_MS,
    ).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))))
    if (baseline instanceof Error) {
      // 기준을 못 읽으면 새 오류를 판정할 수 없다. 잘린 것으로 보고 이 규칙만 건너뛴다
      stableForIssues = { ...stable, issuesTruncated: true }
    } else {
      stableForIssues = {
        ...stable,
        issueIds: [...new Set([...stable.issueIds, ...baseline.issueIds])],
        issuesTruncated: stable.issuesTruncated === true || baseline.issuesTruncated === true,
      }
    }
  }
  return { verdict: evaluate(ctx.config.guard, canary, stableForIssues), canary: channel.canary }
}

/**
 * 스케줄러가 부르는 판단 한 번.
 * 지표 확인 → (규칙 위반이면 롤백·멈춤) → 대기 시간이 지났으면 한 단계 진행.
 */
export async function tick(ctx: Ctx): Promise<CommandResult<TickResult>> {
  // 미러가 stable과 어긋나 있으면(동시 전환, 복사 실패) 맞춘다. KVS를 못 읽을 때 방문자가 받는 곳이다
  const repaired = await repairMirror(ctx)
  const { verdict, canary } = await readVerdict(ctx)

  if (canary && verdict.status !== 'disabled') {
    const available = verdict.status !== 'unavailable'
    const insufficient =
      verdict.status === 'insufficient' ? { canarySamples: verdict.samples, stableSamples: verdict.stable.samples } : undefined
    const noted = await runAction(ctx, (channel, rollout) => {
      if (channel?.canary !== canary) return null
      // 비율 0에 대상만 켠 단계는 표본이 적은 게 정상이다. "지표 연결이 틀렸다"고 알리지 않는다
      const quietInsufficient = insufficient && channel.weight === 0 && (channel.segments ?? []).length > 0 ? undefined : insufficient
      if (available && rollout.guardFailures === 0 && !quietInsufficient && !rollout.insufficientSince) return null
      return {
        type: 'guard-status',
        available,
        ...(available ? {} : { error: (verdict as { error: string }).error }),
        ...(quietInsufficient ? { insufficient: quietInsufficient } : {}),
      }
    })
    if (!noted.ok) return noted
  }

  let reason = 'canary가 없다'
  const result = await runAction(ctx, (channel, rollout) => {
    // 지표를 읽는 사이 canary가 바뀌었으면 그 판정으로 움직이지 않는다
    if ((channel?.canary ?? null) !== canary) {
      reason = '지표를 읽는 사이 canary가 바뀌었다. 다음 tick에서 다시 본다'
      return null
    }
    const decision = decide(channel, rollout, verdict, ctx.config, ctx.clock.now())
    reason = decision.reason
    return decision.action
  })
  if (!result.ok) {
    // 누가 먼저 움직였으면(동시 tick, 수동 명령) 이번 tick은 조용히 물러난다
    if (result.exitCode === 3 || result.exitCode === 4) {
      const status = await currentStatus(ctx, verdict)
      return { ok: true, data: { status, did: 'none', reason: `다른 변경이 먼저 반영됐다: ${result.message}` }, notes: [] }
    }
    return result
  }

  const { action, noop } = result.data
  let did: TickResult['did'] = 'none'
  if (action && !noop) {
    if (action.type === 'rollback') did = 'rolled-back'
    else if (action.type === 'pause') did = 'paused'
    else if (action.type === 'request-approval') did = 'requested-approval'
    else if (action.type === 'advance') did = result.data.status.canary ? 'advanced' : 'promoted'
  }
  const status: Status = { ...result.data.status, guard: verdict, ...(repaired ? { mirror: repaired } : {}) }
  if (repaired) result.notes.push(`stable 미러를 ${repaired}로 다시 맞췄다`)
  if (did === 'rolled-back') {
    return { ok: false, exitCode: 5, message: `guard 실패로 롤백했다: ${reason}` }
  }
  return { ok: true, data: { status, did, reason }, notes: result.notes }
}

export async function currentStatus(ctx: Ctx, verdict?: Verdict): Promise<Status> {
  const [{ state: channel }, stored, mirror] = await Promise.all([
    ctx.store.read(),
    ctx.storage.readRollout(),
    ctx.storage.getMirror(),
  ])
  const { rollout, drift } = reconcile(channel, stored.rollout, ctx.clock.now())
  return buildStatus(ctx.config, channel, rollout, { mirror, guard: verdict ?? { status: 'disabled' }, drift })
}

/** `kkanari status`. 지표까지 읽는다 */
export async function status(ctx: Ctx): Promise<CommandResult<Status>> {
  const { verdict } = await readVerdict(ctx)
  const data = await currentStatus(ctx, verdict)
  const notes: string[] = []
  if (data.drift) notes.push(`KVS와 진행 상태가 다르다: ${data.drift}. 다음 명령이 KVS 기준으로 맞춘다`)
  if (data.stable && data.mirror !== data.stable) {
    notes.push(`stable 미러(${data.mirror ?? '없음'})가 stable(${data.stable})과 다르다. \`kkanari doctor --fix\`로 맞춘다`)
  }
  return { ok: true, data, notes }
}

export interface WatchOptions {
  intervalMs: number
  /** 이 시간이 지나면 그만 지켜본다 (CI 작업 시간 한도 대비) */
  timeoutMs: number
  /** 승인 대기에 들어가도 끝내지 않고 계속 지켜본다 */
  throughApproval: boolean
}

/**
 * 카나리가 끝날 때까지 tick을 반복한다. 배포 작업 안에서 이어 돌리면 cron 지연 없이 진행된다.
 * 끝나는 경우: stable이 됨(0) · 롤백됨(5) · 승인 대기(0) · 시간 초과(0, 이후는 cron tick이 이어받는다)
 */
export async function watch(ctx: Ctx, opts: WatchOptions): Promise<CommandResult<TickResult>> {
  const deadline = ctx.clock.now().getTime() + opts.timeoutMs
  for (;;) {
    const result = await tick(ctx)
    if (!result.ok) return result
    const { status: s, did, reason } = result.data
    if (did !== 'none') ctx.log.info(`${did}: ${reason}`)
    if (!s.canary) return result
    if (s.phase === 'awaiting-approval' && !opts.throughApproval) return result
    if (ctx.clock.now().getTime() + opts.intervalMs > deadline) {
      return { ...result, notes: [...result.notes, '지켜보는 시간이 끝났다. 이후 진행은 예약된 tick이 이어받는다'] }
    }
    await ctx.clock.sleep(opts.intervalMs)
  }
}
