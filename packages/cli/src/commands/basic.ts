import type { HistoryEntry } from '../ports/index.js'
import type { CommandResult, Ctx, Status } from './context.js'
import { missingFiles } from './canary.js'
import { buildStatus, crossCheck, runAction, type ActionResult } from './run.js'

/** 지금 상태. KVS 읽기 두 번 */
export async function status(ctx: Ctx): Promise<CommandResult<Status>> {
  const view = await ctx.store.read()
  return { ok: true, data: await crossCheck(ctx, buildStatus(ctx, view), view.channel ? view.channel.rev : null), notes: [] }
}

/** from: 화면에서 보고 있던 비율. 그새 달라졌으면 하지 않는다 */
export function set(ctx: Ctx, weight: number, id?: string, from?: number, reason?: string): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'set', weight, ...(reason ? { reason } : {}) }, { ...(id !== undefined ? { expect: id } : {}), ...(from !== undefined ? { expectWeight: from } : {}) })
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

/** 대상을 켜거나 끈다 */
export function segment(ctx: Ctx, name: string, on: boolean, opts: { id?: string; reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'segment', name, on, ...why(opts.reason) }, expecting(opts.id))
}

/** 올라가 있는 이 앱의 릴리스인지. 아니면 거절할 메시지 */
async function releaseProblem(ctx: Ctx, release: string): Promise<CommandResult<never> | null> {
  let meta
  try {
    meta = await ctx.storage.getMeta(release)
  } catch (e) {
    return { ok: false, exitCode: 1, message: `릴리스 ${release}를 확인하지 못했다: ${(e as Error).message}. 아무것도 바꾸지 않았다` }
  }
  if (!meta) return { ok: false, exitCode: 3, message: `릴리스 ${release}가 없거나 업로드가 끝나지 않았다. 아무것도 바꾸지 않았다` }
  if (meta.app !== ctx.config.app) return { ok: false, exitCode: 3, message: `릴리스 ${release}는 앱 '${meta.app}'이 올린 것이다. 아무것도 바꾸지 않았다` }
  // 파일이 빠진 릴리스를 대상이나 링크에 걸면 그 사람들이 깨진 화면을 본다
  let present
  try {
    present = await ctx.storage.listFiles(release)
  } catch (e) {
    return { ok: false, exitCode: 1, message: `릴리스 ${release}의 파일을 확인하지 못했다: ${(e as Error).message}. 아무것도 바꾸지 않았다` }
  }
  const gone = missingFiles(release, meta, present)
  if (gone) return { ok: false, exitCode: 3, message: `${gone}. 아무것도 바꾸지 않았다` }
  return null
}

/** 대상을 릴리스에 고정한다. 없는 릴리스에 고정하면 그 대상이 깨진 화면을 보므로 먼저 확인한다 */
export async function fix(ctx: Ctx, name: string, release: string, opts: { reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  if (!Object.hasOwn(ctx.config.segments, name)) return runAction(ctx, { type: 'fix', segment: name, release, ...why(opts.reason) })
  const bad = await releaseProblem(ctx, release)
  if (bad) return bad
  return runAction(ctx, { type: 'fix', segment: name, release, ...why(opts.reason) })
}

export function unfix(ctx: Ctx, name: string, opts: { reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'unfix', segment: name, ...why(opts.reason) })
}

/** 이미 올라간 릴리스를 링크로만 볼 수 있게 한다 */
export async function previewAdd(ctx: Ctx, release: string, opts: { reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  const bad = await releaseProblem(ctx, release)
  if (bad) return bad
  return runAction(ctx, { type: 'preview', release, on: true, ...why(opts.reason) })
}

export function previewRemove(ctx: Ctx, release: string, opts: { reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'preview', release, on: false, ...why(opts.reason) })
}
