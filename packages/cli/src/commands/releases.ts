import { reconcile } from '../core/state.js'
import type { ReleaseMeta } from '../ports/index.js'
import type { CommandResult, Ctx } from './context.js'

export interface ReleaseRow {
  id: string
  role: ('stable' | 'canary' | 'previous' | 'preview' | 'fixed')[]
  complete: boolean
  createdAt: string
  meta: ReleaseMeta | null
}

/** 보관 중인 릴리스. 최근 것부터 */
export async function list(ctx: Ctx): Promise<CommandResult<ReleaseRow[]>> {
  const [{ state: channel }, stored, entries] = await Promise.all([
    ctx.store.read(),
    ctx.storage.readRollout(),
    ctx.storage.list(),
  ])
  const previous = stored.rollout?.previousStable ?? null
  const rows = entries
    .map((e): ReleaseRow => {
      const role: ReleaseRow['role'] = []
      if (channel?.stable === e.id) role.push('stable')
      if (channel?.canary === e.id) role.push('canary')
      if (previous === e.id && channel?.stable !== e.id) role.push('previous')
      if (channel?.previews.includes(e.id)) role.push('preview')
      if (Object.values(channel?.fixed ?? {}).includes(e.id)) role.push('fixed')
      return { id: e.id, role, complete: e.meta !== null, createdAt: e.meta?.createdAt ?? e.lastModified, meta: e.meta }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return { ok: true, data: rows, notes: [] }
}

export interface PruneResult {
  removed: string[]
  kept: { id: string; why: string }[]
}

const DAY = 86_400_000
/** 업로드가 끝나지 않은 폴더는 이만큼 지나야 지운다 (지금 올라가는 중일 수 있다) */
const INCOMPLETE_GRACE_MS = DAY

/**
 * 오래된 릴리스 폴더를 지운다. 아래는 남긴다.
 * - stable, canary, 직전 stable, 미리 보기 대상
 * - 최근 keep개
 * - 최근 minAgeDays 안에 트래픽을 받았던 릴리스 (열린 탭이 그 폴더의 조각을 아직 요청할 수 있다)
 */
export async function prune(ctx: Ctx): Promise<CommandResult<PruneResult>> {
  const now = ctx.clock.now().getTime()
  const [{ state: channel }, stored, entries] = await Promise.all([
    ctx.store.read(),
    ctx.storage.readRollout(),
    ctx.storage.list(),
  ])
  if (!channel) return { ok: false, exitCode: 3, message: 'KVS에서 현재 상태를 읽지 못했다. 무엇이 쓰이는 중인지 모르는 채로는 지우지 않는다' }
  const { rollout } = reconcile(channel, stored.rollout, new Date(now))
  const { keep, minAgeDays } = ctx.config.retention

  const why = new Map<string, string>()
  const protect = (id: string | null, reason: string) => {
    if (id && !why.has(id)) why.set(id, reason)
  }
  protect(channel.stable, 'stable')
  protect(channel.canary, 'canary')
  protect(rollout.previousStable, '직전 stable')
  for (const p of channel.previews) protect(p, '미리 보기')
  // 대상 고정(옛 앱 웹뷰 등)은 몇 달씩 간다. 지우면 그 사용자에게 404가 난다
  for (const [seg, rel] of Object.entries(channel.fixed ?? {})) protect(rel, `대상 ${seg} 고정`)
  for (const h of rollout.history) {
    if (now - Date.parse(h.at) <= minAgeDays * DAY) protect(h.release, `최근 ${minAgeDays}일 안에 쓰였다`)
  }
  const complete = entries
    .filter((e) => e.meta)
    .sort((a, b) => b.meta!.createdAt.localeCompare(a.meta!.createdAt))
  for (const e of complete.slice(0, keep)) protect(e.id, `최근 ${keep}개`)
  for (const e of entries) {
    if (!e.meta && now - Date.parse(e.lastModified) < INCOMPLETE_GRACE_MS) protect(e.id, '업로드 중일 수 있다')
  }

  const removed: string[] = []
  const kept: PruneResult['kept'] = []
  for (const e of entries) {
    const reason = why.get(e.id)
    if (reason) {
      kept.push({ id: e.id, why: reason })
      continue
    }
    if (!ctx.dryRun) await ctx.storage.remove(e.id)
    removed.push(e.id)
  }
  return { ok: true, data: { removed, kept }, notes: ctx.dryRun ? ['--dry-run: 아무것도 지우지 않았다'] : [] }
}
