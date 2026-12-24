import { serializeState, type ChannelState } from '@kkanari/edge'
import { applyAction, liveCanary, type Action } from '../core/actions.js'
import { configId } from '../core/config.js'
import type { RunRead } from '../core/run.js'
import { ConflictError, type KvsView } from '../ports/index.js'
import type { CommandResult, Ctx, Status } from './context.js'

import { ALREADY_EXPIRED } from '../core/actions.js'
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
    unverified: null,
    rev: ch ? ch.rev : null,
    spreading: null,
  }
}

const EDGE_CHECK_MS = 2_000
/** 엣지에 묻는 횟수. 바꾼 값은 엣지 서버마다 다른 때에 도착한다. 한 번만 물으면 이미 받은 서버가 답해 "다 퍼졌다"고 잘못 볼 수 있다 (실제 AWS에서 그랬다) */
const EDGE_SAMPLES = 3

interface EdgeNow {
  c?: unknown
  w?: unknown
  e?: unknown
  g?: unknown
  f?: unknown
  h: string
  r?: unknown
}

/** 사이트의 상태 주소를 여러 번 동시에 받아, 읽힌 답을 모두 돌려준다. 하나도 못 읽으면 빈 배열 */
async function askEdge(ctx: Pick<Ctx, 'config' | 'fetch'>, fresh = false, samples = EDGE_SAMPLES): Promise<EdgeNow[]> {
  const { siteUrl, publicStatus, prefix } = ctx.config.provider
  if (!siteUrl || !publicStatus) return []
  const one = async (): Promise<EdgeNow | null> => {
    try {
      const res = await Promise.race([
        // fresh: 요청마다 새 연결을 쓴다. 이어 둔 연결은 같은 엣지 서버만 다시 묻게 된다 (실측: 그래서 "다 퍼졌다"가 일렀다)
        ctx.fetch(`${siteUrl}/${prefix}/_canary/now`, fresh ? { connection: 'close' } : undefined),
        new Promise<null>((done) => {
          const t = setTimeout(() => done(null), EDGE_CHECK_MS)
          if (typeof t === 'object' && 'unref' in t) t.unref()
        }),
      ])
      if (!res || res.status !== 200) return null
      const body = JSON.parse(res.body.toString('utf8')) as EdgeNow | null
      return body && typeof body === 'object' && typeof body.h === 'string' ? body : null
    } catch {
      return null
    }
  }
  const all = await Promise.all(Array.from({ length: samples }, one))
  return all.filter((b): b is EdgeNow => b !== null)
}
const revOf = (b: EdgeNow): number => (typeof b.r === 'number' ? b.r : -1)
/** 엣지가 말한 고정 대상. 'qa → r1, beta → r2' 꼴. 없으면 빈 문자열 */
const fixedOf = (f: unknown): string =>
  f && typeof f === 'object'
    ? Object.entries(f as Record<string, unknown>)
        .filter(([, id]) => typeof id === 'string' && id)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, id]) => `${name} → ${id as string}`)
        .join(', ')
    : ''

/**
 * "카나리가 없다"고 말하기 전에 사이트의 엣지에 묻는다 (R2).
 *
 * 설정의 키나 KVS가 이 사이트의 것이 아니면, KVS API는 "없다"고 하는데 방문자는 카나리를 보고 있을 수 있다.
 * 엣지의 설정 확인값(h)이 내 것과 다르거나, 같은데 내가 읽은 것보다 낡지 않은 번호로 카나리를 내보내고 있으면
 * 확인하지 못한 것이다. 사이트가 응답하지 않거나 상태 주소를 껐으면 알 수 없으므로 KVS의 값대로 둔다.
 */
export async function crossCheck(ctx: Pick<Ctx, 'config' | 'fetch' | 'clock'>, status: Status, rev: number | null): Promise<Status> {
  const { siteUrl } = ctx.config.provider
  if (status.kvs === 'missing') {
    // KVS에 값이 없다고 끝내면 온콜은 다시 물어야 한다. 설정의 kvsArn이 틀렸을 때 이렇게 된다. 엣지가 답하면 그것을 말한다
    const seen = await askEdge(ctx)
    if (!seen.length) return status
    const newest = seen.reduce((a, b) => (revOf(b) > revOf(a) ? b : a))
    if (newest.h === configId(ctx.config)) return status
    const gone = typeof newest.e === 'number' && newest.e * 1000 <= ctx.clock.now().getTime()
    const on = typeof newest.c === 'string' && newest.c && !gone ? newest.c : null
    return { ...status, unverified: `KVS에 값이 없다. ${siteUrl}의 엣지는 ${on ? `카나리 ${on}를 내보내고 있다` : '카나리가 없다고 한다'}. 그런데 그 함수는 이 설정(앱, kvsArn, key)으로 만든 것이 아니다. 설정이 이 사이트의 것인지 본다: kkanari doctor` }
  }
  if (status.kvs !== 'ok') return status
  const answers = await askEdge(ctx)
  if (!answers.length) return status
  // 가장 뒤처진 답으로 판단한다. 한 서버라도 옛 값을 내보내고 있으면 그것을 보는 방문자가 있다
  const body = answers.reduce((a, b) => (revOf(b) < revOf(a) ? b : a))
  // 엣지는 만료된 카나리도 c에 그대로 적는다. 만료됐으면 내보내는 것이 아니다
  const expired = typeof body.e === 'number' && body.e * 1000 <= ctx.clock.now().getTime()
  const serving = typeof body.c === 'string' && body.c && !expired ? body.c : null
  // 엣지가 내가 읽은 것보다 앞선 번호를 아직 받지 못했다: 방금 바꾼 것이 퍼지는 중이다(1~2분).
  // 그동안 방문자 일부는 바꾸기 전의 것을 본다. 마지막 줄이 그것을 말해야 한다
  if (body.h === configId(ctx.config) && typeof body.r === 'number' && rev !== null && body.r < rev) {
    const edgeWeight = serving && typeof body.w === 'number' ? body.w / 100 : 0
    const mine = status.live ? status.canary : null
    // 고정 대상(fix, unfix)도 같은 길로 퍼진다. 카나리가 같아도 고정이 다르면 그 대상은 아직 옛 것을 본다
    const edgeFixed = fixedOf(body.f)
    const fixedDiffers = edgeFixed !== fixedOf(status.fixed)
    if (serving !== mine || (serving !== null && edgeWeight !== status.weight) || fixedDiffers) {
      return { ...status, spreading: { canary: serving, weight: edgeWeight, ...(fixedDiffers ? { fixed: edgeFixed || '없음' } : {}) } }
    }
    // 무엇이 다른지는 못 봤어도(미리 보기 등) 엣지가 뒤처진 것은 사실이다
    return { ...status, justChanged: true }
  }
  if (status.live) return status
  if (body.h !== configId(ctx.config)) {
    return {
      ...status,
      unverified: `${siteUrl}의 엣지 함수는 이 설정(앱, kvsArn, key)으로 만든 것이 아니다. 엣지는 ${serving ? `카나리 ${serving}를 내보내고 있다` : '카나리가 없다고 한다'}. 설정이 이 사이트의 것인지 본다: kkanari doctor`,
    }
  }
  // 방금 끈 것이 아직 퍼지지 않았으면 엣지의 번호가 내가 읽은 것보다 작다. 그것은 정상이다
  if (serving && typeof body.r === 'number' && rev !== null && body.r >= rev) {
    return { ...status, unverified: `KVS API는 카나리가 없다고 하는데 ${siteUrl}의 엣지는 카나리 ${serving}를 내보내고 있다. 함수에 연결된 KVS가 설정의 것인지 본다: kkanari doctor` }
  }
  return status
}

export interface EdgeWait {
  /** 연달아 물은 답이 모두 새 값이었다 */
  done: boolean
  /** 기다린 시간(초) */
  seconds: number
  /** 마지막으로 물은 답의 수와 그중 옛 값인 것 */
  asked: number
  behind: number
}

const WAIT_EVERY_MS = 2_000
/** 이만큼 연달아 모든 답이 새 값이면 다 퍼진 것으로 본다. 엣지 서버가 여럿이라 한 번으로는 모자라다 */
const WAIT_ROUNDS = 4

/**
 * 방금 쓴 값(쓰기 번호 rev)이 엣지에 퍼질 때까지 기다린다 (`--wait`).
 * 사이트의 상태 주소만 읽는다. KVS API를 부르지 않아 요금이 들지 않는다.
 * 방문자 전체를 센 것이 아니라 엣지의 답을 여러 번 본 것이다. 물을 수 없으면(siteUrl 없음, 상태 주소 꺼짐) null.
 */
/**
 * --wait가 한 번에 묻는 수. 엣지 서버마다 값이 도착하는 때가 달라, 적게 물으면 옛 값을 가진 서버를 놓친다.
 * 실측(서울): 3개씩 물었을 때는 "퍼졌다" 직후 40번 중 6번이 옛 값이었다. 엣지에 묻는 것은 KVS API가 아니라 요금이 거의 없다
 */
const WAIT_SAMPLES = 10

export async function waitEdge(ctx: Pick<Ctx, 'config' | 'fetch' | 'clock'>, rev: number, timeoutMs: number, onRound?: (w: EdgeWait) => void): Promise<EdgeWait | null> {
  const start = ctx.clock.now().getTime()
  let streak = 0
  let last: EdgeWait | null = null
  for (;;) {
    const answers = await askEdge(ctx, true, WAIT_SAMPLES)
    const seconds = Math.round((ctx.clock.now().getTime() - start) / 1000)
    if (!answers.length) {
      // 처음부터 답이 없으면 기다려도 알 수 없다
      if (!last) return null
      streak = 0
    } else {
      const behind = answers.filter((a) => a.h !== configId(ctx.config) || revOf(a) < rev).length
      streak = behind === 0 && answers.length === WAIT_SAMPLES ? streak + 1 : 0
      last = { done: streak >= WAIT_ROUNDS, seconds, asked: answers.length, behind }
      if (last.done) return last
      onRound?.(last)
    }
    if (ctx.clock.now().getTime() - start >= timeoutMs) return last ?? { done: false, seconds, asked: 0, behind: 0 }
    await ctx.clock.sleep(WAIT_EVERY_MS)
  }
}

/**
 * 명령이 아무것도 하지 않고 끝났을 때의 마지막 줄. KVS API(요금이 든다)를 부르지 않고 사이트의 엣지에만 묻는다.
 * 옵션 오타나 틀린 설정으로 끝나도 새벽의 온콜은 마지막 줄만 읽는다. 물을 수 없으면 null.
 */
export async function edgeLine(ctx: Pick<Ctx, 'config' | 'fetch' | 'clock'>, did: 'nothing' | 'unknown' | 'stopped' | 'read' = 'nothing'): Promise<string | null> {
  const answers = await askEdge(ctx)
  if (!answers.length) return null
  // 가장 새 값을 받은 서버의 답. 나머지 서버도 곧 이 값이 된다
  const body = answers.reduce((a, b) => (revOf(b) > revOf(a) ? b : a))
  const expired = typeof body.e === 'number' && body.e * 1000 <= ctx.clock.now().getTime()
  const serving = typeof body.c === 'string' && body.c && !expired ? body.c : null
  const weight = serving && typeof body.w === 'number' ? body.w / 100 : 0
  const app = ctx.config.app
  if (body.h !== configId(ctx.config)) {
    return `방문자: 확인하지 못했다. 이 사이트의 엣지는 ${serving ? `카나리 ${serving}를 내보내고 있다` : '카나리가 없다고 한다'}. 그런데 그 함수는 이 설정(앱, kvsArn, key)으로 만든 것이 아니다${did === 'nothing' ? '. 이 명령으로 바뀐 것은 없다' : ''} (앱 ${app})`
  }
  // 엣지 서버마다 값이 도착하는 때가 다르다. 방금 누가 바꿨다면 이 답은 1~2분 동안 틀릴 수 있다
  // 도중에 실패한 명령은 썼는지 알 수 없다. "바뀐 것이 없다"고 하지 않는다
  const what = did === 'nothing' ? '이 명령으로 바뀐 것은 없다' : did === 'read' ? 'KVS는 확인하지 못했다. 방금 바꾼 것이 있으면 이 값은 1~2분 늦다' : did === 'stopped' ? '지켜보기만 그만뒀다. 카나리는 그대로 나간다' : '이 명령이 반영됐는지는 확인하지 못했다. 방금 바꾼 것이 있으면 이 값은 1~2분 늦다. 다시 본다: kkanari status'
  // 카나리와 상관없이 다른 릴리스를 보는 사람. 빼면 "모두 사내 배포를 본다"가 거짓이 된다
  const fixed = fixedOf(body.f)
  const except = fixed ? `예외: 고정된 대상 ${fixed}. ` : ''
  const targets = Array.isArray(body.g) && body.g.length ? ` + 대상 ${body.g.filter((x) => typeof x === 'string').join(', ')}` : ''
  // 엣지의 상태 주소는 미리 보기 링크를 알려 주지 않는다(릴리스 ID를 밖에 보이지 않으려고). 없다고 읽히지 않게 적는다
  const tail = `${except}${what} (엣지에 물어본 값. 미리 보기 링크는 여기 나오지 않는다. 방금 바꾼 것이 있으면 1~2분 동안은 다를 수 있다, 앱 ${app})`
  // KVS를 읽지 못한 채 엣지의 답만 옮길 때는 단정하지 않는다. 방금 누가 바꿨으면 엣지의 답이 1~2분 늦다 (실측: 시작 20초 뒤 "모두 사내 배포"라고 했다)
  const lead = did === 'unknown' || did === 'read' ? '방문자: 엣지에 물어보니 ' : '방문자: '
  if (!serving) return `${lead}모두 사내 배포를 본다. ${tail}`
  const still = did === 'nothing' ? '아직 ' : ''
  if (weight >= 100) return `${lead}${still}모두 카나리 ${serving}를 본다. ${tail}`
  return `${lead}${still}${weight}%${targets}가 카나리 ${serving}, 나머지는 사내 배포를 본다. ${tail}`
}

/** 사람이 보고 판단한 것. 다시 읽었을 때 이것이 달라졌으면 그 사람의 판단은 낡은 것이다 */
interface Seen {
  canary: string | null
  weight: number
  segments: string
  /** 시작할 때마다 새로 정하는 값. 같은 릴리스를 껐다가 다시 시작하면 달라진다 */
  salt: string
}

function seenOf(channel: ChannelState | null): Seen {
  return { canary: channel ? channel.canary : null, weight: channel ? channel.weight : 0, segments: channel ? channel.segments.join(',') : '', salt: channel && channel.canary ? channel.salt : '' }
}

function describe(s: Seen): string {
  return s.canary ? `카나리 ${s.canary} ${s.weight}%${s.segments ? ` + 대상 ${s.segments}` : ''}` : '카나리 없음'
}

export interface ActionResult {
  /** 지금 방문자에게 나가는 상태. --dry-run이면 바꾸기 전의 것이다 */
  status: Status
  noop: boolean
  /** 이 명령이 롤백으로 끈 릴리스. 나가고 있던 것만 (만료돼 이미 꺼져 있던 것은 싣지 않는다) */
  rolledBack?: string
  /** --dry-run: 실행하면 될 상태 */
  would?: Status
}

export interface RunOptions {
  /** 롤백으로 나가고 있던 카나리를 끈 직후(KVS 쓰기 성공 뒤) 부른다. 실패를 던지지 않아야 한다 */
  afterRollback?: (release: string) => Promise<void>
  /** 이 카나리일 때만 한다. 명령에 ID를 주었거나, 명령을 치기 전에 본 카나리다 */
  expect?: string
  /** 이 비율일 때만 한다. 화면에서 본 비율이다. 그새 달라졌으면 하지 않는다 */
  expectWeight?: number
  /** 이 시작일 때만 한다. 같은 릴리스를 누가 껐다가 다시 시작했으면 내가 본 카나리가 아니다 */
  expectSalt?: string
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
  /** 내가 쓰려고 한 값. 쓰기의 응답을 받지 못했을 때, 다시 읽은 값이 이것이면 내 쓰기가 들어간 것이다 */
  let tried: { channel: ChannelState; status: Status; history: import('../ports/index.js').HistoryEntry[]; notes: string[] } | null = null
  const revOf = (channel: ChannelState | null): number | null => (channel ? channel.rev : null)
  const checked = (status: Status, channel: ChannelState | null): Promise<Status> => crossCheck(ctx, status, revOf(channel))
  /** 방문자에게는 이미 반영됐다. 이력은 판단에 쓰지 않으므로 실패해도 명령은 성공이다 */
  const record = async (history: import('../ports/index.js').HistoryEntry[]): Promise<string | undefined> => {
    try {
      for (const entry of history) await ctx.storage.appendHistory(entry)
      return undefined
    } catch (e) {
      return `이력을 남기지 못했다: ${(e as Error).message}`
    }
  }
  const landed = async (t: NonNullable<typeof tried>): Promise<CommandResult<ActionResult>> => {
    const ended = t.history.find((h) => h.action === 'rollback')
    const wasLive = ended && !t.notes.some((n) => n.includes(ALREADY_EXPIRED))
    // KVS는 이미 껐다. 이력을 쓰고 엣지에 묻는 동안 기다리지 않고 바로 시작한다 (빠른 롤백의 첫 화면 덮어쓰기)
    const extra = wasLive && opts.afterRollback ? opts.afterRollback(ended.release) : undefined
    const recordFailed = await record(t.history)
    await extra
    return { ok: true, data: { status: await checked(t.status, t.channel), noop: false, ...(wasLive ? { rolledBack: ended.release } : {}) }, notes: t.notes, ...(recordFailed ? { recordFailed } : {}) }
  }

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // 롤백은 진행 상태를 읽지 않는다. 그것이 깨져 있어도 꺼야 한다
    const opened = rollback ? await ctx.store.openChannel() : await ctx.store.open()
    const view: Pick<KvsView, 'channel' | 'channelState'> & { run?: RunRead } = opened.view
    const seen = seenOf(view.channel)

    // 지난 쓰기가 실은 들어가 있었다 (응답만 받지 못했고, SDK가 다시 시도하다 자기 쓰기와 충돌했다)
    if (tried && view.channelState === 'ok' && view.channel && serializeState(view.channel) === serializeState(tried.channel)) return landed(tried)
    // 롤백은 그 카나리가 꺼져 있으면 누가 껐든 성공이다
    if (rollback && first !== null && first.canary !== null && view.channelState === 'ok' && seen.canary === null) {
      return { ok: true, data: { status: await checked(buildStatus(ctx, view), view.channel), noop: true }, notes: [`카나리 ${first.canary}는 꺼져 있다 (그새 다른 곳에서 껐다)`] }
    }

    if (first === null) first = seen
    else if (first.canary !== seen.canary || first.weight !== seen.weight || first.segments !== seen.segments || first.salt !== seen.salt) {
      if (!rollback || opts.expect !== undefined) {
        return {
          ok: false,
          exitCode: 3,
          message: `명령을 실행하는 사이에 상태가 바뀌었다 (${describe(first)} → ${describe(seen)}). 아무것도 바꾸지 않았다.\nkkanari status로 지금 상태를 본 뒤 다시 실행한다`,
          status: buildStatus(ctx, view),
        }
      }
      notes.push(`명령을 실행하는 사이에 상태가 바뀌었다 (${describe(first)} → ${describe(seen)}). 지금 나가는 것을 껐다`)
    }

    if (opts.expect !== undefined && view.channelState === 'ok' && seen.canary !== opts.expect) {
      if (rollback && seen.canary === null) {
        return { ok: true, data: { status: await checked(buildStatus(ctx, view), view.channel), noop: true }, notes: [`카나리 ${opts.expect}는 이미 꺼져 있다. 바꾼 것이 없다`] }
      }
      const now = await checked(buildStatus(ctx, view), view.channel)
      if (seen.canary === null) return { ok: false, exitCode: 3, message: `지금은 카나리가 없다. ${opts.expect}가 아니다. 아무것도 바꾸지 않았다`, status: now }
      return { ok: false, exitCode: 3, message: `지금 나가는 카나리는 ${seen.canary}이다. ${opts.expect}가 아니다. 아무것도 바꾸지 않았다`, status: now, actual: seen.canary }
    }

    if (!rollback && opts.expectSalt !== undefined && view.channelState === 'ok' && seen.canary !== null && seen.salt !== opts.expectSalt) {
      return { ok: false, exitCode: 3, message: `카나리 ${seen.canary}는 그새 꺼졌다가 다시 시작됐다. 보고 있던 것과 다른 진행이다. 아무것도 바꾸지 않았다. 지금 값을 확인한 뒤 다시 한다`, status: buildStatus(ctx, view) }
    }

    if (opts.expectWeight !== undefined && view.channelState === 'ok' && seen.canary !== null && seen.weight !== opts.expectWeight) {
      return { ok: false, exitCode: 3, message: `보고 있던 비율은 ${opts.expectWeight}%인데 지금은 ${seen.weight}%다. 아무것도 바꾸지 않았다. 지금 값을 확인한 뒤 다시 한다`, status: buildStatus(ctx, view) }
    }

    const outcome = applyAction(view, action, { config: ctx.config, now: ctx.clock.now(), actor: ctx.actor })
    if (!outcome.ok) {
      return { ok: false, exitCode: outcome.code === 'invalid' ? 2 : outcome.code === 'conflict' ? 3 : 1, message: outcome.message, ...(view.channelState === 'ok' ? { status: await checked(buildStatus(ctx, view), view.channel) } : {}) }
    }
    notes.push(...outcome.notes)
    if (!outcome.channel) return { ok: true, data: { status: await checked(buildStatus(ctx, view), view.channel), noop: true }, notes }

    const after = { channel: outcome.channel, channelState: 'ok' as const, run: outcome.run ? ({ kind: 'run', rev: outcome.channel.rev, run: outcome.run } as const) : ({ kind: 'empty', rev: outcome.channel.rev } as const) }
    if (ctx.dryRun) {
      // 마지막 줄은 지금 상태다. 될 상태를 지금인 것처럼 말하지 않는다
      notes.push('--dry-run: 아무것도 바꾸지 않았다')
      return { ok: true, data: { status: await checked(buildStatus(ctx, view), view.channel), noop: true, would: buildStatus(ctx, after) }, notes }
    }

    tried = { channel: outcome.channel, status: buildStatus(ctx, after), history: [...outcome.also, ...(outcome.history ? [outcome.history] : [])], notes: [...notes] }
    try {
      await ctx.store.write(outcome.channel, outcome.run, opened.etag)
    } catch (e) {
      if (e instanceof ConflictError) {
        // 같은 이유로 넣은 참고가 다음 시도에서 겹치지 않게 한다
        notes.length = 0
        continue
      }
      // 응답을 받지 못했다. 써졌는지 다시 읽어 본다. 내 값이 들어가 있으면 된 것이다
      let again: ChannelState | null = null
      try {
        again = (await ctx.store.openChannel()).view.channel
      } catch {
        throw e
      }
      if (again && serializeState(again) === serializeState(tried.channel)) return landed(tried)
      throw e
    }
    return landed(tried)
  }
  return { ok: false, exitCode: 4, message: '다른 변경과 계속 겹쳐 반영하지 못했다. 아무것도 바꾸지 않았다. 잠시 뒤 다시 시도한다' }
}
