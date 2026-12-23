import type { ChannelState } from '@kkanari/edge'
import { applyAction, liveCanary, type Action } from '../core/actions.js'
import type { RunRead } from '../core/run.js'
import { ConflictError, type KvsView } from '../ports/index.js'
import type { CommandResult, Ctx, Status } from './context.js'

const MAX_ATTEMPTS = 4

export function buildStatus(ctx: Pick<Ctx, 'config' | 'clock'>, view: Pick<KvsView, 'channel' | 'channelState'> & { run?: RunRead }): Status {
  const ch = view.channel
  const run = view.run
  const mine = ch && run && run.kind === 'run' && run.run.canary === ch.canary && run.run.salt === ch.salt ? run.run : null
  return {
    app: ctx.config.app,
    kvs: view.channelState,
    otherApp: ch && ch.app !== ctx.config.app ? ch.app : null,
    canary: ch ? ch.canary : null,
    live: liveCanary(ch, ctx.clock.now()) !== null,
    weight: ch ? ch.weight : 0,
    expires: ch ? ch.expires : null,
    previews: ch ? ch.previews : [],
    segments: ch ? ch.segments : [],
    fixed: ch ? ch.fixed : {},
    run: !run ? 'missing' : run.kind === 'run' && !mine && ch?.canary ? 'other' : run.kind,
    startedAt: mine ? mine.startedAt : null,
    by: mine ? mine.by : null,
    initialWeight: mine ? mine.initialWeight : null,
    salt: ch && ch.canary ? ch.salt : null,
    phase: mine ? mine.phase : null,
    step: mine ? mine.step : null,
    stepAt: mine ? mine.stepAt : null,
    plan: mine ? mine.plan : null,
    planName: mine ? mine.planName : null,
    guarded: !!mine && mine.guard !== null,
  }
}

/** 사람이 보고 판단한 것. 다시 읽었을 때 이것이 달라졌으면 그 사람의 판단은 낡은 것이다 */
interface Seen {
  canary: string | null
  weight: number
  segments: string
}

function seenOf(channel: ChannelState | null): Seen {
  return { canary: channel ? channel.canary : null, weight: channel ? channel.weight : 0, segments: channel ? channel.segments.join(',') : '' }
}

function describe(s: Seen): string {
  return s.canary ? `카나리 ${s.canary} ${s.weight}%${s.segments ? ` + 대상 ${s.segments}` : ''}` : '카나리 없음'
}

export interface ActionResult {
  status: Status
  noop: boolean
}

export interface RunOptions {
  /** 이 카나리일 때만 한다. 명령에 ID를 주었거나, 명령을 치기 전에 본 카나리다 */
  expect?: string
  /** 이 비율일 때만 한다. 화면에서 본 비율이다. 그새 달라졌으면 하지 않는다 */
  expectWeight?: number
}

/**
 * 바꾸는 명령이 모두 지나는 길.
 *
 * ETag를 먼저 얻고(Describe) → 두 키를 읽고 → 계산하고 → 두 키를 한 번에 쓴다(UpdateKeys, IfMatch).
 * 그새 누가 썼으면 쓰기가 거절되고 처음부터 다시 한다. **다시 읽은 것이 처음 본 것과 다르면 하지 않는다.**
 * 자동 진행이 그새 올렸거나, 같은 명령을 두 번 쳤거나, 다른 사람이 교체한 경우를 한곳에서 막는다.
 * 롤백만 다르다. 롤백은 막히면 안 되므로 지금 나가는 것을 끄고, 처음 본 것과 달랐다고 말한다.
 */
export async function runAction(ctx: Ctx, action: Action, opts: RunOptions = {}): Promise<CommandResult<ActionResult>> {
  const rollback = action.type === 'rollback'
  let first: Seen | null = null
  const notes: string[] = []

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // 롤백은 진행 상태를 읽지 않는다. 그것이 깨져 있어도 꺼야 한다
    const opened = rollback ? await ctx.store.openChannel() : await ctx.store.open()
    const view: Pick<KvsView, 'channel' | 'channelState'> & { run?: RunRead } = opened.view
    const seen = seenOf(view.channel)

    if (first === null) first = seen
    else if (first.canary !== seen.canary || first.weight !== seen.weight || first.segments !== seen.segments) {
      if (!rollback || opts.expect !== undefined) {
        return {
          ok: false,
          exitCode: 3,
          message: `명령을 실행하는 사이에 상태가 바뀌었다 (${describe(first)} → ${describe(seen)}). 아무것도 바꾸지 않았다.\nkkanari status로 지금 상태를 본 뒤 다시 실행한다`,
        }
      }
      notes.push(`명령을 실행하는 사이에 상태가 바뀌었다 (${describe(first)} → ${describe(seen)}). 지금 나가는 것을 껐다`)
    }

    if (opts.expect !== undefined && view.channelState === 'ok' && seen.canary !== opts.expect) {
      if (rollback && seen.canary === null) {
        return { ok: true, data: { status: buildStatus(ctx, view), noop: true }, notes: [`카나리 ${opts.expect}는 이미 꺼져 있다. 바꾼 것이 없다`] }
      }
      return {
        ok: false,
        exitCode: 3,
        message: `${seen.canary ? `지금 나가는 것은 ${describe(seen)}이다` : '지금은 카나리가 없다'}. ${opts.expect}가 아니다. 아무것도 바꾸지 않았다`,
      }
    }

    if (opts.expectWeight !== undefined && view.channelState === 'ok' && seen.canary !== null && seen.weight !== opts.expectWeight) {
      return { ok: false, exitCode: 3, message: `보고 있던 비율은 ${opts.expectWeight}%인데 지금은 ${seen.weight}%다. 아무것도 바꾸지 않았다. 지금 값을 확인한 뒤 다시 한다` }
    }

    const outcome = applyAction(view, action, { config: ctx.config, now: ctx.clock.now(), actor: ctx.actor })
    if (!outcome.ok) {
      return { ok: false, exitCode: outcome.code === 'invalid' ? 2 : outcome.code === 'conflict' ? 3 : 1, message: outcome.message }
    }
    notes.push(...outcome.notes)
    if (!outcome.channel) return { ok: true, data: { status: buildStatus(ctx, view), noop: true }, notes }

    const after = { channel: outcome.channel, channelState: 'ok' as const, run: outcome.run ? ({ kind: 'run', rev: outcome.channel.rev, run: outcome.run } as const) : ({ kind: 'empty', rev: outcome.channel.rev } as const) }
    if (ctx.dryRun) {
      notes.push('--dry-run: 아무것도 바꾸지 않았다. 아래는 실행하면 될 상태다')
      return { ok: true, data: { status: buildStatus(ctx, after), noop: true }, notes }
    }

    try {
      await ctx.store.write(outcome.channel, outcome.run, opened.etag)
    } catch (e) {
      if (e instanceof ConflictError) {
        // 같은 이유로 넣은 참고가 다음 시도에서 겹치지 않게 한다
        notes.length = 0
        continue
      }
      throw e
    }

    // 방문자에게는 이미 반영됐다. 이력은 판단에 쓰지 않으므로 실패해도 명령은 성공이다
    let recordFailed: string | undefined
    if (outcome.history) {
      try {
        await ctx.storage.appendHistory(outcome.history)
      } catch (e) {
        recordFailed = `이력을 남기지 못했다: ${(e as Error).message}`
      }
    }
    return { ok: true, data: { status: buildStatus(ctx, after), noop: false }, notes, ...(recordFailed ? { recordFailed } : {}) }
  }
  return { ok: false, exitCode: 4, message: '다른 변경과 계속 겹쳐 반영하지 못했다. 아무것도 바꾸지 않았다. 잠시 뒤 다시 시도한다' }
}
