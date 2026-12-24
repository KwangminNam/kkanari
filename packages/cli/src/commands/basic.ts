import { rootName } from '../core/config.js'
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
export function set(ctx: Ctx, weight: number, id?: string, from?: number, reason?: string, salt?: string): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'set', weight, ...(reason ? { reason } : {}) }, { ...(id !== undefined ? { expect: id } : {}), ...(from !== undefined ? { expectWeight: from } : {}), ...(salt !== undefined ? { expectSalt: salt } : {}) })
}

/** 카나리를 끈다. S3나 진행 상태가 망가져 있어도 KVS만으로 끝난다 */
export async function rollback(ctx: Ctx, opts: { reason?: string; id?: string; force?: boolean } = {}): Promise<CommandResult<ActionResult>> {
  // KVS를 끈 뒤 엣지 전체에 퍼지는 데 1분쯤 걸린다(실측 43~48초). 그동안을 메운다:
  // 그 릴리스의 첫 화면을 사내 배포의 것으로 덮어쓰면 옛 값을 가진 엣지도 사내 배포의 화면을 준다.
  // 보조 수단이다. 안 돼도 롤백은 성공이고, 퍼지는 대로 꺼진다. KVS 쓰기가 성공한 뒤에만 한다
  let restore: { release: string; how: 'restored' | 'cached-forever' | Error } | null = null
  // 고정 주소 파일을 나누는 방식(files 브랜치)에서는 하지 않는다. 파일이 여러 개면 한 번에 바꿀 수 없어 섞인다
  const fast = (ctx.config.routing as { mode?: string }).mode !== 'files'
  const r = await runAction(
    ctx,
    { type: 'rollback', reason: opts.reason ?? '수동 롤백', ...(opts.force ? { force: true } : {}) },
    {
      ...expecting(opts),
      ...(fast
        ? {
            afterRollback: async (release: string) => {
              try {
                restore = { release, how: await ctx.storage.restoreEntry(release) }
              } catch (e) {
                restore = { release, how: e instanceof Error ? e : new Error(String(e)) }
              }
            },
          }
        : {}),
    },
  )
  const done = restore as { release: string; how: 'restored' | 'cached-forever' | Error } | null
  if (!r.ok || !done) return r
  const { release, how } = done
  if (how === 'restored') {
    return { ...r, data: { ...r.data, status: { ...r.data.status, restored: release, spreading: null } }, notes: [...r.notes, `릴리스 ${release}는 첫 화면이 바뀌어 다시 쓸 수 없다. 다시 내보내려면 새로 올린다`] }
  }
  if (how === 'cached-forever') {
    return { ...r, notes: [...r.notes, `릴리스 ${release}는 예전 방식으로 올라가 있어(CDN이 첫 화면을 오래 캐시한다) 첫 화면을 덮어쓰지 않았다. 엣지에 퍼지는 대로 꺼진다`] }
  }
  return { ...r, notes: [...r.notes, `카나리의 첫 화면을 사내 배포의 것으로 덮어쓰지 못했다 (${how.name || 'Error'}: ${how.message}). 롤백은 됐고, 엣지에 퍼지는 대로 꺼진다`] }
}

/** 본 것: 카나리 ID, 그리고 화면처럼 비율과 시작 표시까지 본 경우 그것도 */
export interface Saw {
  id?: string
  from?: number
  salt?: string
}
const expecting = (o: Saw) => ({ ...(o.id !== undefined ? { expect: o.id } : {}), ...(o.from !== undefined ? { expectWeight: o.from } : {}), ...(o.salt !== undefined ? { expectSalt: o.salt } : {}) })

/** 사내 배포가 이 기능을 내보낸 뒤 카나리를 끝낸다 */
export async function finish(ctx: Ctx, opts: Saw & { force?: boolean; reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  let root = null
  if (!opts.force) {
    try {
      root = await ctx.storage.getRoot()
    } catch (e) {
      return {
        ok: false,
        exitCode: 1,
        message: `버킷의 ${rootName(ctx.config)}을 읽지 못했다: ${(e as Error).message}. 사내 배포가 있었는지 확인하지 못해 아무것도 바꾸지 않았다.\n카나리를 끄는 것이 급하면 kkanari rollback을 쓴다`,
      }
    }
  }
  return runAction(
    ctx,
    { type: 'finish', root, ...(opts.force ? { force: true } : {}), ...(opts.reason ? { reason: opts.reason } : {}) },
    expecting(opts),
  )
}

export async function history(ctx: Ctx, limit = 30): Promise<CommandResult<HistoryEntry[]>> {
  try {
    return { ok: true, data: await ctx.storage.listHistory(limit), notes: [] }
  } catch (e) {
    return { ok: false, exitCode: 1, message: `이력을 읽지 못했다: ${(e as Error).message}` }
  }
}

const why = (reason?: string) => (reason ? { reason } : {})

/** 승인이 필요한 다음 단계로 올린다 */
export function approve(ctx: Ctx, opts: Saw & { to?: number; reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'approve', ...(opts.to !== undefined ? { to: opts.to } : {}), ...why(opts.reason) }, expecting(opts))
}

/** 자동으로 올리는 것을 멈춘다. 지금 비율은 그대로 나간다 */
export function pause(ctx: Ctx, opts: Saw & { reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'pause', ...why(opts.reason) }, expecting(opts))
}

export function resume(ctx: Ctx, opts: Saw & { reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'resume', ...why(opts.reason) }, expecting(opts))
}

/** 대상을 켜거나 끈다 */
export function segment(ctx: Ctx, name: string, on: boolean, opts: Saw & { reason?: string } = {}): Promise<CommandResult<ActionResult>> {
  return runAction(ctx, { type: 'segment', name, on, ...why(opts.reason) }, expecting(opts))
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
