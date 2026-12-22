import type { HistoryEntry } from '../ports/index.js'
import type { CommandResult, Ctx, Status } from './context.js'
import { buildStatus, runAction, type ActionResult } from './run.js'

/** 지금 상태. KVS 읽기 두 번 */
export async function status(ctx: Ctx): Promise<CommandResult<Status>> {
  return { ok: true, data: buildStatus(ctx, await ctx.store.read()), notes: [] }
}

/** from: 화면에서 보고 있던 비율. 그새 달라졌으면 하지 않는다 */
export function set(ctx: Ctx, weight: number, id?: string, from?: number): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'set', weight }, { ...(id !== undefined ? { expect: id } : {}), ...(from !== undefined ? { expectWeight: from } : {}) })
}

/** 카나리를 끈다. S3나 진행 상태가 망가져 있어도 KVS만으로 끝난다 */
export function rollback(ctx: Ctx, opts: { reason?: string; id?: string; force?: boolean } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(
    ctx,
    { type: 'rollback', reason: opts.reason ?? '수동 롤백', ...(opts.force ? { force: true } : {}) },
    opts.id !== undefined ? { expect: opts.id } : {},
  )
}

/** 사내 배포가 이 기능을 내보낸 뒤 카나리를 끝낸다 */
export async function finish(ctx: Ctx, opts: { id?: string; force?: boolean; reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  let root = null
  if (!opts.force) {
    try {
      root = await ctx.storage.getRoot()
    } catch (e) {
      return {
        ok: false,
        exitCode: 1,
        message: `버킷 루트의 index.html을 읽지 못했다: ${(e as Error).message}. 사내 배포가 있었는지 확인하지 못해 아무것도 바꾸지 않았다.\n카나리를 끄는 것이 급하면 kkanari rollback을 쓴다`,
      }
    }
  }
  return runAction(
    ctx,
    { type: 'finish', root, ...(opts.force ? { force: true } : {}), ...(opts.reason ? { reason: opts.reason } : {}) },
    opts.id !== undefined ? { expect: opts.id } : {},
  )
}

export async function history(ctx: Ctx, limit = 30): Promise<CommandResult<HistoryEntry[]>> {
  try {
    return { ok: true, data: await ctx.storage.listHistory(limit), notes: [] }
  } catch (e) {
    return { ok: false, exitCode: 1, message: `이력을 읽지 못했다: ${(e as Error).message}` }
  }
}

const expecting = (id?: string) => (id !== undefined ? { expect: id } : {})
const why = (reason?: string) => (reason ? { reason } : {})

/** 승인이 필요한 다음 단계로 올린다 */
export function approve(ctx: Ctx, opts: { id?: string; to?: number; reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'approve', ...(opts.to !== undefined ? { to: opts.to } : {}), ...why(opts.reason) }, expecting(opts.id))
}

/** 자동으로 올리는 것을 멈춘다. 지금 비율은 그대로 나간다 */
export function pause(ctx: Ctx, opts: { id?: string; reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'pause', ...why(opts.reason) }, expecting(opts.id))
}

export function resume(ctx: Ctx, opts: { id?: string; reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'resume', ...why(opts.reason) }, expecting(opts.id))
}
