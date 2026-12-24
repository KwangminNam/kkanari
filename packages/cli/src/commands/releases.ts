import type { ChannelState } from '@kkanari/edge'
import type { ReleaseMeta } from '../ports/index.js'
import type { CommandResult, Ctx, Status } from './context.js'

/** 올라가 있는 폴더 하나 */
export interface ReleaseRow {
  id: string
  /** 완성된 릴리스의 정보. 없으면 올리다 만 것이거나 이 도구의 것이 아니다 */
  meta: ReleaseMeta | null
  /** 지금 어디에 쓰이고 있는지. KVS를 읽지 못했으면 null */
  use: ('canary' | 'expired-canary' | 'preview' | 'fixed')[] | null
}

export type Keep =
  /** 지금 쓰이고 있다 (카나리, 미리 보기, 고정) */
  | 'in-use'
  /** 최근 keep개 안에 든다 */
  | 'recent'
  /** 올린 지, 또는 마지막으로 쓰인 지 minAgeDays가 안 됐다. 열어 둔 탭이 조각을 더 받을 수 있다 */
  | 'young'
  /** 다른 앱이 올렸다 */
  | 'other-app'
  /** `_release.json`이 없다. 올리다 만 것이거나 이 도구가 만든 폴더가 아니다 */
  | 'unknown'

export interface PruneItem {
  id: string
  meta: ReleaseMeta | null
  /** null이면 지운다 */
  keep: Keep | null
}

function usesOf(channel: ChannelState, nowSec: number): Map<string, NonNullable<ReleaseRow['use']>> {
  const uses = new Map<string, NonNullable<ReleaseRow['use']>>()
  const add = (id: string, use: NonNullable<ReleaseRow['use']>[number]) => uses.set(id, [...(uses.get(id) ?? []), use])
  // 꺼진 카나리도 쓰이는 것으로 본다. status가 그 릴리스로 다시 시작하는 명령을 안내한다
  if (channel.canary) add(channel.canary, channel.expires !== null && nowSec >= channel.expires ? 'expired-canary' : 'canary')
  for (const id of channel.previews) add(id, 'preview')
  for (const id of new Set(Object.values(channel.fixed))) add(id, 'fixed')
  return uses
}

/**
 * 무엇을 지우고 무엇을 남길지. 계산만 한다.
 * 지우는 것은 **이 앱이 올린 완성된 릴리스** 가운데 쓰이지 않고, 최근 keep개에 들지 않고, 오래된 것뿐이다.
 */
export function planPrune(input: {
  rows: { id: string; meta: ReleaseMeta | null }[]
  app: string
  channel: ChannelState
  /** minAgeDays 안에 이력에 나온 릴리스 */
  recentlyUsed: ReadonlySet<string>
  now: Date
  retention: { keep: number; minAgeDays: number }
}): PruneItem[] {
  const nowMs = input.now.getTime()
  const uses = usesOf(input.channel, Math.floor(nowMs / 1000))
  // 날짜를 읽을 수 없는 것은 "최근"으로 치지 않는다
  const when = (r: { meta: ReleaseMeta | null }) => {
    const t = Date.parse(r.meta ? r.meta.createdAt : '')
    return Number.isFinite(t) ? t : -Infinity
  }
  const mine = input.rows.filter((r) => r.meta && r.meta.app === input.app).sort((a, b) => when(b) - when(a))
  const recent = new Set(mine.slice(0, input.retention.keep).map((r) => r.id))
  const cutoff = nowMs - input.retention.minAgeDays * 86_400_000
  return input.rows.map((r): PruneItem => {
    let keep: Keep | null = null
    if (!r.meta) keep = 'unknown'
    else if (r.meta.app !== input.app) keep = 'other-app'
    else if (uses.has(r.id)) keep = 'in-use'
    else if (recent.has(r.id)) keep = 'recent'
    else {
      const created = Date.parse(r.meta.createdAt)
      // 날짜를 읽을 수 없으면 얼마나 됐는지 모른다. 지우지 않는다
      if (!Number.isFinite(created) || created > cutoff || input.recentlyUsed.has(r.id)) keep = 'young'
    }
    return { id: r.id, meta: r.meta, keep }
  })
}

async function readRows(ctx: Ctx): Promise<{ id: string; meta: ReleaseMeta | null }[]> {
  const ids = await ctx.storage.listFolders()
  const rows: { id: string; meta: ReleaseMeta | null }[] = []
  for (const id of ids) {
    let meta: ReleaseMeta | null = null
    try {
      meta = await ctx.storage.getMeta(id)
    } catch {
      // 읽지 못한 것은 모르는 폴더로 둔다. 지우지 않는다
    }
    rows.push({ id, meta })
  }
  return rows
}

/** 올라가 있는 릴리스. 최근에 올린 것부터, 모르는 폴더는 맨 뒤 */
export async function list(ctx: Ctx): Promise<CommandResult<{ rows: ReleaseRow[]; bytes: number }>> {
  let rows
  try {
    rows = await readRows(ctx)
  } catch (e) {
    return { ok: false, exitCode: 1, message: `버킷의 ${ctx.config.provider.prefix}/ 폴더를 읽지 못했다: ${(e as Error).message}` }
  }
  let uses: Map<string, NonNullable<ReleaseRow['use']>> | null = null
  const notes: string[] = []
  try {
    const view = await ctx.store.read()
    if (view.channelState === 'ok' && view.channel) uses = usesOf(view.channel, Math.floor(ctx.clock.now().getTime() / 1000))
    else notes.push('KVS 값을 확인하지 못해 어느 릴리스가 쓰이고 있는지는 표시하지 않았다')
  } catch (e) {
    notes.push(`KVS를 읽지 못해 어느 릴리스가 쓰이고 있는지는 표시하지 않았다: ${(e as Error).message}`)
  }
  const out: ReleaseRow[] = rows
    .map((r) => ({ ...r, use: uses ? (uses.get(r.id) ?? []) : null }))
    .sort((a, b) => (a.meta && b.meta ? (a.meta.createdAt < b.meta.createdAt ? 1 : -1) : a.meta ? -1 : b.meta ? 1 : a.id < b.id ? -1 : 1))
  return { ok: true, data: { rows: out, bytes: out.reduce((sum, r) => sum + (r.meta ? r.meta.bytes : 0), 0) }, notes }
}

export interface PruneResult {
  items: PruneItem[]
  /** 실제로 지운 릴리스 */
  deleted: string[]
  /** 지운 파일 수와 용량(메타에 적힌 값) */
  files: number
  bytes: number
  /** 지우려다 못 지운 것 */
  failed: { id: string; error: string }[]
}

/**
 * 무엇을 지울지 정한다. 확실하지 않으면 아무것도 지우지 않는다:
 * 폴더의 주인이 이 앱이 아니거나, KVS를 못 읽었거나(무엇이 쓰이는지 모른다), 이력을 못 읽었을 때(최근에 쓰였는지 모른다).
 */
export async function prunePlan(ctx: Ctx): Promise<CommandResult<PruneItem[]>> {
  const { config } = ctx
  const refuse = (exitCode: 1 | 3, message: string) => ({ ok: false as const, exitCode, message: `${message}. 아무것도 지우지 않았다` })
  let owner
  try {
    owner = await ctx.storage.getOwner()
  } catch (e) {
    return refuse(1, `폴더의 주인을 확인하지 못했다: ${(e as Error).message}`)
  }
  if (owner !== null && owner !== config.app) return refuse(3, `버킷의 ${config.provider.prefix}/ 폴더는 앱 '${owner}'이 쓰고 있다. 이 설정의 앱은 '${config.app}'이다`)

  let view
  try {
    view = await ctx.store.read()
  } catch (e) {
    return refuse(1, `KVS를 읽지 못해 어느 릴리스가 쓰이고 있는지 모른다: ${(e as Error).message}`)
  }
  if (view.channelState !== 'ok' || !view.channel) return refuse(1, 'KVS 값을 읽을 수 없어 어느 릴리스가 쓰이고 있는지 모른다')
  if (view.channel.app !== config.app) return refuse(3, `이 KVS 키는 앱 '${view.channel.app}'의 것이다. 이 설정의 앱은 '${config.app}'이다`)

  const now = ctx.clock.now()
  let recentlyUsed: Set<string>
  try {
    const since = new Date(now.getTime() - Math.max(config.retention.minAgeDays, RECENT_FLOOR_DAYS) * 86_400_000)
    recentlyUsed = new Set((await ctx.storage.listHistorySince(since)).map((h) => h.release))
  } catch (e) {
    return refuse(1, `이력을 읽지 못해 최근에 쓰인 릴리스를 가려낼 수 없다: ${(e as Error).message}`)
  }
  let rows
  try {
    rows = await readRows(ctx)
  } catch (e) {
    return refuse(1, `버킷의 ${config.provider.prefix}/ 폴더를 읽지 못했다: ${(e as Error).message}`)
  }
  return { ok: true, data: planPrune({ rows, app: config.app, channel: view.channel, recentlyUsed, now, retention: config.retention }), notes: [] }
}

/**
 * 설정의 minAgeDays가 0이어도, 하루 안에 이력에 나온 릴리스(방금 롤백하거나 교체한 카나리)는 지우지 않는다.
 * 그 화면을 열어 둔 탭이 조각을 더 요청할 수 있다
 */
const RECENT_FLOOR_DAYS = 1

/** 정리 안내가 기다리는 가장 긴 시간. 명령이 이것 때문에 늦게 끝나면 안 된다 */
const HINT_MS = 2_000

/**
 * `finish` 뒤에 붙이는 한 줄: `prune`으로 지울 수 있는 릴리스가 있으면 수와 명령을 알린다.
 * 요금이 드는 KVS API는 부르지 않는다(방금 쓴 상태를 받는다). 읽지 못하거나 오래 걸리면 말하지 않는다.
 */
export async function pruneHint(ctx: Ctx, status: Pick<Status, 'canary' | 'expires' | 'previews' | 'fixed'>): Promise<string | null> {
  const { config } = ctx
  const now = ctx.clock.now()
  const count = async (): Promise<number> => {
    const owner = await ctx.storage.getOwner()
    if (owner !== null && owner !== config.app) return 0
    const since = new Date(now.getTime() - Math.max(config.retention.minAgeDays, RECENT_FLOOR_DAYS) * 86_400_000)
    const recentlyUsed = new Set((await ctx.storage.listHistorySince(since)).map((h) => h.release))
    const rows = await readRows(ctx)
    const channel = { canary: status.canary, expires: status.expires, previews: status.previews, fixed: status.fixed } as ChannelState
    return planPrune({ rows, app: config.app, channel, recentlyUsed, now, retention: config.retention }).filter((i) => i.keep === null).length
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const n = await Promise.race([count(), new Promise<number>((done) => (timer = setTimeout(() => done(0), HINT_MS)))])
    return n > 0 ? `지울 수 있는 옛 릴리스가 ${n}개 있다. 무엇을 지우는지 보려면: kkanari prune (묻고 나서 지운다)` : null
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 계획대로 지운다. 지우기 직전에 KVS를 다시 읽어, 그새 쓰이기 시작한 릴리스는 건너뛴다 */
export async function prune(ctx: Ctx, items: PruneItem[]): Promise<CommandResult<PruneResult>> {
  const targets = items.filter((i) => i.keep === null)
  const result: PruneResult = { items, deleted: [], files: 0, bytes: 0, failed: [] }
  if (!targets.length || ctx.dryRun) return { ok: true, data: result, notes: [] }

  let inUse: Map<string, unknown>
  try {
    const view = await ctx.store.read()
    if (view.channelState !== 'ok' || !view.channel) return { ok: false, exitCode: 1, message: '지우기 직전에 KVS 값을 읽을 수 없었다. 아무것도 지우지 않았다' }
    inUse = usesOf(view.channel, Math.floor(ctx.clock.now().getTime() / 1000))
  } catch (e) {
    return { ok: false, exitCode: 1, message: `지우기 직전에 KVS를 읽지 못했다: ${(e as Error).message}. 아무것도 지우지 않았다` }
  }
  const notes: string[] = []
  for (const item of targets) {
    if (inUse.has(item.id)) {
      notes.push(`${item.id}는 그새 쓰이기 시작해 지우지 않았다`)
      item.keep = 'in-use'
      continue
    }
    try {
      result.files += await ctx.storage.deleteRelease(item.id)
      result.bytes += item.meta ? item.meta.bytes : 0
      result.deleted.push(item.id)
    } catch (e) {
      result.failed.push({ id: item.id, error: (e as Error).message })
    }
  }
  return { ok: true, data: result, notes }
}
