import { reportNotifyProblem } from '../providers/notify.js'
import type { ChannelState } from '@kkanari/edge'
import { applyAction, reconcile, type Action, type Outcome, type RolloutState } from '../core/state.js'
import { ConflictError } from '../ports/index.js'
import { buildStatus, type CommandResult, type Ctx, type Status } from './context.js'

const MAX_ATTEMPTS = 4

export interface ActionResult {
  status: Status
  /** 실제로 실행한 액션. 할 일이 없었으면 null */
  action: Action | null
  noop: boolean
}

/** 최신 상태를 보고 액션을 정한다. null이면 아무것도 하지 않는다 */
export type ActionSource = Action | ((channel: ChannelState | null, rollout: RolloutState) => Action | null)

/**
 * 읽기 → 판단(순수) → 릴리스 존재 확인 → KVS 쓰기 → stable 미러 → 진행 상태 쓰기 → 알림.
 *
 * KVS를 먼저 쓴다. 실제 사용자에게 영향을 주는 쪽이 진실의 원본이어야 한다.
 * KVS를 쓴 뒤 죽어도 다음 명령의 reconcile이 진행 상태를 KVS에 맞춘다.
 */
/**
 * stable 미러를 맞춘다. 복사가 끝난 뒤 KVS를 다시 읽어, 그사이 다른 명령이 stable을 바꿨으면 그것으로 다시 맞춘다.
 * 복사에는 잠금이 없어서, 늦게 끝난 복사가 새 stable의 미러를 옛 릴리스로 덮을 수 있다 (외부 검토 12번)
 */
export async function syncMirror(ctx: Ctx, release: string): Promise<string> {
  let target = release
  for (let i = 0; i < 3; i++) {
    await ctx.storage.mirrorStable(target)
    const { state } = await ctx.store.read()
    if (!state || state.stable === target) return target
    target = state.stable
  }
  return target
}

export async function runAction(ctx: Ctx, source: ActionSource): Promise<CommandResult<ActionResult>> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const now = ctx.clock.now()
    const [{ state: channel, version }, stored] = await Promise.all([ctx.store.read(), ctx.storage.readRollout()])
    const { rollout, drift } = reconcile(channel, stored.rollout, now)

    const action = typeof source === 'function' ? source(channel, rollout) : source
    const statusOf = async (c: ChannelState | null, r: RolloutState, d: string | null): Promise<Status> =>
      buildStatus(ctx.config, c, r, {
        mirror: await ctx.storage.getMirror(),
        guard: ctx.config.guard ? { status: 'skipped' } : { status: 'disabled' },
        drift: d,
      })

    if (!action) {
      // 할 일은 없어도 낡은 진행 상태는 고쳐 둔다
      if (drift && !ctx.dryRun) {
        try {
          await ctx.storage.writeRollout(rollout, stored.version)
        } catch (e) {
          if (!(e instanceof ConflictError)) throw e
        }
      }
      return { ok: true, data: { status: await statusOf(channel, rollout, drift), action: null, noop: true }, notes: [] }
    }

    const outcome: Outcome = applyAction(channel, rollout, action, { config: ctx.config, now, actor: ctx.actor })
    if (!outcome.ok) {
      return { ok: false, exitCode: outcome.code === 'invalid' ? 2 : 3, message: outcome.message }
    }

    for (const id of outcome.requiresReleases) {
      if (!(await ctx.storage.getMeta(id))) {
        return {
          ok: false,
          exitCode: 3,
          message: `릴리스 ${id}가 없거나 업로드가 끝나지 않았다. 그대로 진행하면 방문자가 404를 받는다`,
        }
      }
    }

    const nextChannel = outcome.channel ?? channel
    const notes = [...outcome.notes]

    if (ctx.dryRun) {
      notes.push('--dry-run: 아무것도 바꾸지 않았다')
      return { ok: true, data: { status: await statusOf(nextChannel, outcome.rollout, null), action, noop: true }, notes }
    }

    if (outcome.channel) {
      try {
        await ctx.store.write(outcome.channel, version)
      } catch (e) {
        if (e instanceof ConflictError) continue
        throw e
      }
    }

    if (outcome.stableChangedTo) {
      try {
        await syncMirror(ctx, outcome.stableChangedTo)
      } catch (e) {
        notes.push(
          `stable 미러를 갱신하지 못했다 (${(e as Error).message}). 전환은 반영됐지만 KVS 장애 때 옛 버전이 나간다. \`kkanari doctor --fix\`로 다시 맞춘다`,
        )
      }
    }

    if (!outcome.noop || drift) {
      try {
        await ctx.storage.writeRollout(outcome.rollout, stored.version)
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e
        // KVS를 건드리지 않았으면 처음부터 다시 판단한다
        if (!outcome.channel) continue
        // KVS는 이미 바뀌었다. 방금 쓴 KVS에 맞는 진행 상태로 덮는다
        const latest = await ctx.storage.readRollout()
        await ctx.storage.writeRollout(outcome.rollout, latest.version)
      }
    }

    for (const event of outcome.events) {
      try {
        await ctx.notifier.send(event, { app: ctx.config.app, actor: ctx.actor })
      } catch (e) {
        notes.push(`알림을 보내지 못했다: ${(e as Error).message}`)
        reportNotifyProblem(`${event.type} 알림을 보내지 못했다: ${(e as Error).message}`)
      }
    }

    return {
      ok: true,
      data: { status: await statusOf(nextChannel, outcome.rollout, null), action, noop: outcome.noop },
      notes,
    }
  }
  return { ok: false, exitCode: 4, message: '다른 변경과 계속 겹쳐 반영하지 못했다. 잠시 뒤 다시 시도한다' }
}
