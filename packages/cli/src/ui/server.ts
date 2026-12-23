import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { approve, finish, pause, resume, rollback, set } from '../commands/basic.js'
import type { CommandResult, Ctx, Status } from '../commands/context.js'
import { buildStatus, type ActionResult } from '../commands/run.js'
import { KVS_API_USD_PER_CALL, measure, newTickCache, peek, type TickCache } from '../commands/tick.js'
import { tickTarget } from '../core/tick.js'
import { nextCommands, progressLine, visitorsLine, withConfig } from '../format.js'
import type { KvsView } from '../ports/index.js'

/**
 * `kkanari ui`의 로컬 서버.
 *
 * 개발자의 AWS 자격 증명으로 방문자가 보는 것을 바꾸는 서버라 문을 좁게 연다.
 * - 127.0.0.1에만 묶는다
 * - 시작할 때 만든 토큰을 모든 API가 요구한다 (다른 사이트가 localhost로 요청을 보내 롤백시키는 것을 막는다)
 * - Host 헤더가 이 서버 주소가 아니면 거절한다 (DNS 리바인딩)
 * - 바꾸는 요청은 Origin이 이 서버여야 하고 JSON이어야 한다
 *
 * 요금. 화면은 몇 초마다 상태를 묻는다. KVS API는 1,000번에 1달러라서 그때마다 부르면 한 시간에 몇 달러가 된다.
 * 그래서 처음 한 번만 KVS API로 읽고, 그 뒤로는 사이트의 상태 주소(엣지)를 본다.
 * 엣지가 "그 뒤로 누가 썼다"고 할 때만 다시 읽는다. 엣지를 쓸 수 없으면 60초에 한 번만 읽는다.
 */

export interface UiOptions {
  port: number
  /** 테스트에서 고정하려고 받는다 */
  token?: string
}

export interface UiServer {
  server: Server
  /** 토큰이 붙은 주소. 터미널에 이것을 보여 준다 */
  url: string
  token: string
  close(): Promise<void>
}

/** 엣지를 쓸 수 없을 때 KVS API로 다시 읽는 간격 */
export const POLL_API_MS = 60_000
/** 지표는 이만큼에 한 번만 다시 읽는다 */
const METRICS_EVERY_MS = 60_000

function send(res: ServerResponse, code: number, body: unknown, type = 'application/json; charset=utf-8'): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(code, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-kkanari-ui': '1',
    'referrer-policy': 'no-referrer',
    // 화면은 자기 자신만 부른다. 외부 스크립트·글꼴·프레임을 받지 않는다
    'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  })
  res.end(text)
}

function sameToken(given: string | null | undefined, token: string): boolean {
  if (!given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readBody(req: IncomingMessage, limit = 16 * 1024): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new Error('요청 본문이 너무 크다')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 화면에 보내는 지금 상태 */
export interface NowPayload {
  ok: true
  /** 이 값을 확인한 시각(ms). KVS API로 읽었거나, 엣지가 "그 뒤로 바뀌지 않았다"고 한 시각이다 */
  readAt: number
  /** kvs: 방금 KVS API로 읽었다. cache: 엣지가 바뀌지 않았다고 해서 지난번 값을 쓴다 */
  source: 'kvs' | 'cache'
  /** 화면이 다음에 물어볼 때까지 기다릴 시간(ms). 엣지를 쓸 수 없으면 길다 */
  pollMs: number
  status: Status
  visitors: string
  progress: string | null
  next: { command: string; why: string }[]
  siteUrl: string | null
  /** 이 화면이 지금까지 부른 KVS API 횟수와 그 요금(달러) */
  kvsCalls: number
  kvsUsd: number
  /** 엣지를 쓸 수 없는 이유. 쓸 수 있으면 null */
  costNote: string | null
}

/** 화면에서 온 조작. 본 것(expect, from)을 함께 받아 그새 달라졌으면 하지 않는다 */
export async function act(ctx: Ctx, input: unknown): Promise<CommandResult<ActionResult> | { ok: false; exitCode: 2; message: string }> {
  const bad = (message: string) => ({ ok: false as const, exitCode: 2 as const, message })
  if (!input || typeof input !== 'object') return bad('요청을 읽지 못했다')
  const o = input as Record<string, unknown>
  const id = typeof o.expect === 'string' && o.expect ? o.expect : undefined
  const reason = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim().slice(0, 200) : undefined
  const opts = { ...(id !== undefined ? { id } : {}), ...(reason !== undefined ? { reason } : {}) }
  // 롤백만은 무엇을 보고 있었는지 몰라도 된다. 화면이 낡았을 때 가장 필요한 조작이다
  if (o.type === 'rollback') return rollback(ctx, { ...opts, reason: reason ?? '화면에서 롤백' })
  if (id === undefined) return bad('어느 카나리인지 없다. 화면을 새로 읽은 뒤 다시 한다')
  // 화면은 카나리 ID, 비율, 시작 표시를 보여 주고 사람은 그것을 보고 누른다. 셋 중 하나라도 달라졌으면 낡은 화면이다.
  // ID만 보면, 터미널에서 줄여 놓은 카나리를 낡은 화면의 "재개"가 다시 올리게 된다
  if (typeof o.from !== 'number' || typeof o.salt !== 'string' || !o.salt) return bad('보고 있던 비율과 시작 표시가 필요하다. 화면을 새로 읽은 뒤 다시 한다')
  const saw = { ...opts, from: o.from, salt: o.salt }
  switch (o.type) {
    case 'set':
      if (typeof o.weight !== 'number') return bad('바꿀 비율이 필요하다')
      return set(ctx, o.weight, id, o.from, undefined, o.salt)
    case 'approve':
      if (typeof o.to !== 'number') return bad('올릴 비율이 필요하다')
      return approve(ctx, { ...saw, to: o.to })
    case 'pause':
      return pause(ctx, saw)
    case 'resume':
      return resume(ctx, saw)
    case 'finish':
      return finish(ctx, saw)
  }
  return bad('화면에서 할 수 없는 조작이다')
}

export function startUi(ctx: Ctx, opts: UiOptions): Promise<UiServer> {
  const token = opts.token ?? randomBytes(24).toString('base64url')
  const page = readFileSync(new URL('../../ui/index.html', import.meta.url), 'utf8')
  // 기록에 화면에서 한 일임을 남긴다
  const actor: Ctx = { ...ctx, actor: `${ctx.actor} (ui)` }
  const cache: TickCache = newTickCache()
  const callsAtStart = ctx.store.calls
  let confirmedAt = 0
  let host = ''
  const edge = !!ctx.config.provider.siteUrl && ctx.config.provider.publicStatus
  let metricsAt = 0
  let lastVerdict: unknown = null

  const remember = (view: KvsView): void => {
    cache.view = view
    cache.apiAt = ctx.clock.now().getTime()
    confirmedAt = cache.apiAt
  }

  const now = async (force: boolean): Promise<NowPayload> => {
    const at = ctx.clock.now().getTime()
    let source: NowPayload['source'] = 'cache'
    let fresh = force || !cache.view
    if (!fresh && edge) {
      // 엣지가 확실히 "그 뒤로 아무도 쓰지 않았다"고 할 때만 지난번 값을 쓴다
      const seen = await peek(ctx, cache)
      if (seen.use === 'cache') confirmedAt = at
      else fresh = true
    } else if (!fresh && at - cache.apiAt >= POLL_API_MS) {
      fresh = true
    }
    if (fresh) {
      remember(await ctx.store.read())
      source = 'kvs'
    }
    const status = buildStatus(ctx, cache.view as KvsView)
    const calls = ctx.store.calls - callsAtStart
    return {
      ok: true,
      readAt: edge || source === 'kvs' ? confirmedAt : cache.apiAt,
      source,
      pollMs: edge ? 5_000 : POLL_API_MS,
      status,
      visitors: visitorsLine(status),
      progress: progressLine(status, Math.floor(at / 1000)),
      next: nextCommands(status).map((n) => ({ ...n, command: withConfig(n.command, ctx.configFlag) })),
      siteUrl: ctx.config.provider.siteUrl,
      kvsCalls: calls,
      kvsUsd: calls * KVS_API_USD_PER_CALL,
      costNote: edge ? null : ctx.config.provider.siteUrl ? '상태 주소(provider.publicStatus)가 꺼져 있어 60초에 한 번 KVS API로 읽는다' : '설정에 provider.siteUrl이 없어 60초에 한 번 KVS API로 읽는다',
    }
  }

  /** 늦어도 되는 것: 이력과 지표. KVS API를 부르지 않는다 */
  const detail = async (): Promise<{ ok: true; history: unknown[]; historyError: string | null; verdict: unknown; metricsAt: number | null; metricsEveryMs: number }> => {
    let history: unknown[] = []
    let historyError: string | null = null
    try {
      history = await ctx.storage.listHistory(30)
    } catch (e) {
      historyError = `이력을 읽지 못했다: ${(e as Error).message}`
    }
    const at = ctx.clock.now().getTime()
    const target = cache.view ? tickTarget(cache.view, ctx.config.app, ctx.clock.now()) : null
    if (!target || !target.guard) lastVerdict = null
    else if (at - metricsAt >= METRICS_EVERY_MS || lastVerdict === null) {
      metricsAt = at
      lastVerdict = await measure(ctx, target.release, target.run, target.guard)
    }
    // 오류율을 읽은 시각을 따로 준다. 화면의 "몇 초 전에 확인"은 KVS 상태의 것이라 오류율의 나이와 다르다
    return { ok: true, history, historyError, verdict: lastVerdict, metricsAt: lastVerdict ? metricsAt : null, metricsEveryMs: METRICS_EVERY_MS }
  }

  const server = createServer(async (req, res) => {
    try {
      // DNS 리바인딩: 다른 이름으로 들어온 요청은 거절한다
      if (req.headers.host !== host && req.headers.host !== host.replace('127.0.0.1', 'localhost')) {
        return send(res, 403, { ok: false, message: 'Host가 맞지 않는다' })
      }
      const url = new URL(req.url ?? '/', `http://${host}`)

      // 화면 파일에는 비밀이 없다. 토큰 없이 준다(새로고침해도 열린다). API만 토큰을 요구한다
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page, 'text/html; charset=utf-8')

      if (!url.pathname.startsWith('/api/')) return send(res, 404, { ok: false, message: '없는 주소다' })
      if (!sameToken(req.headers['x-kkanari-token'] as string | undefined, token)) {
        return send(res, 401, { ok: false, message: '토큰이 맞지 않는다. 터미널에 나온 주소로 다시 연다' })
      }

      if (req.method === 'GET' && url.pathname === '/api/now') {
        try {
          return send(res, 200, await now(url.searchParams.get('fresh') === '1'))
        } catch (e) {
          // 못 읽었으면 지난 값을 지금 값처럼 주지 않는다. 화면이 숫자를 흐리게 하고 롤백만 남긴다
          return send(res, 503, { ok: false, message: `지금 상태를 읽지 못했다: ${(e as Error).message}` })
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/detail') return send(res, 200, await detail())

      if (req.method === 'POST' && url.pathname === '/api/action') {
        // 다른 사이트에서 보낸 요청이 아니어야 한다
        if (req.headers.origin !== `http://${host}` && req.headers.origin !== `http://${host.replace('127.0.0.1', 'localhost')}`) {
          return send(res, 403, { ok: false, message: 'Origin이 맞지 않는다' })
        }
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { ok: false, message: 'JSON으로 보낸다' })
        let body: unknown
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return send(res, 400, { ok: false, message: '요청을 읽지 못했다' })
        }
        let r
        try {
          r = await act(actor, body)
        } catch (e) {
          // 썼는지 알 수 없다. 다음에는 KVS API로 다시 읽는다
          cache.view = null
          return send(res, 500, { ok: false, message: `실행하다 실패했다: ${(e as Error).message}. 됐는지 알 수 없다. 지금 상태를 다시 확인한다` })
        }
        // 조작 뒤에는 엣지가 퍼질 때까지 옛 값을 준다. 다음 물음은 KVS API로 읽는다
        cache.view = null
        if (!r.ok) return send(res, r.exitCode === 2 ? 400 : 409, { ok: false, exitCode: r.exitCode, message: r.message })
        return send(res, 200, { ok: true, noop: r.data.noop, notes: r.notes, recordFailed: r.recordFailed ?? null, visitors: visitorsLine(r.data.status) })
      }

      return send(res, 404, { ok: false, message: '없는 주소다' })
    } catch (e) {
      return send(res, 500, { ok: false, message: (e as Error).message })
    }
  })

  return new Promise<UiServer>((done, reject) => {
    server.once('error', reject)
    server.listen(opts.port, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : opts.port
      host = `127.0.0.1:${port}`
      done({
        server,
        token,
        // 토큰은 # 뒤에 둔다. 서버로 가지 않고, 화면이 읽어 sessionStorage에 넣은 뒤 주소창에서 지운다
        url: `http://${host}/#token=${token}`,
        close: () =>
          new Promise((ok) => {
            server.closeAllConnections?.()
            server.close(() => ok())
          }),
      })
    })
  }).then(async (ui) => {
    // 같은 포트를 다른 서버가 모든 주소(*:포트)로 잡고 있으면, 여기 묶는 데는 성공해도 브라우저가 그쪽으로 갈 수 있다 (실측).
    // 자기 주소로 물어 kkanari가 답하는지 확인한다
    try {
      const res = await fetch(`http://${host}/api/now`, { headers: { 'x-kkanari-token': 'self-check' } })
      if (res.headers.get('x-kkanari-ui') !== '1') throw new Error('other')
    } catch {
      await ui.close()
      throw new Error(`포트 ${host.split(':')[1]}을 다른 서버가 쓰고 있다. --port를 빼면 빈 포트를 고른다`)
    }
    return ui
  })
}
