import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Ctx } from '../commands/context.js'
import { list } from '../commands/releases.js'
import { runAction } from '../commands/run.js'
import { status } from '../commands/tick.js'
import type { Action } from '../core/state.js'

/**
 * `kkanari ui`의 로컬 서버.
 *
 * 개발자의 AWS 자격증명으로 운영 트래픽을 바꾸는 서버라 문을 좁게 연다.
 * - 127.0.0.1에만 묶는다
 * - 시작할 때 만든 일회용 토큰을 모든 API가 요구한다 (다른 사이트가 localhost로 요청을 보내 롤백시키는 것을 막는다)
 * - Host 헤더가 이 서버 주소가 아니면 거절한다 (DNS 리바인딩)
 * - 바꾸는 요청은 Origin이 이 서버여야 하고 JSON이어야 한다
 */

/** 화면에서 할 수 있는 조작. prune·attach 같은 인프라·삭제 동작은 넣지 않는다 */
const ALLOWED = new Set(['set', 'approve', 'promote', 'rollback', 'revert', 'pause', 'resume'])

export interface UiOptions {
  port: number
  /** 테스트에서 고정하려고 받는다 */
  token?: string
}

export interface UiServer {
  server: Server
  url: string
  token: string
  close(): Promise<void>
}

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

/** 화면에서 온 조작을 Action으로 바꾼다. 모르는 것은 null */
export function toAction(input: unknown): Action | null {
  if (!input || typeof input !== 'object') return null
  const o = input as Record<string, unknown>
  if (typeof o.type !== 'string' || !ALLOWED.has(o.type)) return null
  const reason = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim().slice(0, 200) : undefined
  switch (o.type) {
    case 'set':
      return typeof o.weight === 'number' ? { type: 'set', weight: o.weight } : null
    case 'promote':
      return typeof o.release === 'string' ? { type: 'promote', release: o.release } : { type: 'promote' }
    case 'rollback':
      return { type: 'rollback', reason: reason ?? '화면에서 롤백' }
    case 'revert':
      return { type: 'revert', ...(reason ? { reason } : {}) }
    case 'pause':
      return { type: 'pause', ...(reason ? { reason } : {}) }
    case 'approve':
      return { type: 'approve' }
    case 'resume':
      return { type: 'resume' }
  }
  return null
}

/** 화면이 한 번에 받는 상태 */
export async function snapshot(ctx: Ctx) {
  const [st, releases, stored] = await Promise.all([status(ctx), list(ctx), ctx.storage.readRollout()])
  return {
    ok: true,
    now: ctx.clock.now().toISOString(),
    status: st.ok ? st.data : null,
    notes: st.ok ? st.notes : [],
    steps: ctx.config.rollout.steps.map((s) => ({ weight: s.weight, pauseMs: s.pauseMs, approval: s.approval, segments: s.segments })),
    guard: ctx.config.guard
      ? {
          provider: ctx.config.guard.provider.type,
          minSamples: ctx.config.guard.minSamples,
          rules: ctx.config.guard.rules,
        }
      : null,
    history: (stored.rollout?.history ?? []).slice(-30).reverse(),
    releases: releases.ok ? releases.data.slice(0, 12).map((r) => ({ id: r.id, role: r.role, createdAt: r.createdAt, actor: r.meta?.actor ?? null })) : [],
  }
}

export function startUi(ctx: Ctx, opts: UiOptions): Promise<UiServer> {
  const token = opts.token ?? randomBytes(24).toString('base64url')
  const page = readFileSync(new URL('../../ui/index.html', import.meta.url), 'utf8')
  let host = ''

  const server = createServer(async (req, res) => {
    try {
      // DNS 리바인딩: 다른 이름으로 들어온 요청은 거절한다
      if (req.headers.host !== host && req.headers.host !== host.replace('127.0.0.1', 'localhost')) {
        return send(res, 403, { ok: false, message: 'Host가 맞지 않는다' })
      }
      const url = new URL(req.url ?? '/', `http://${host}`)

      if (req.method === 'GET' && url.pathname === '/') {
        if (!sameToken(url.searchParams.get('token'), token)) {
          return send(res, 401, '<!doctype html><meta charset="utf-8"><p>토큰이 없다. 터미널에 나온 주소로 연다.</p>', 'text/html; charset=utf-8')
        }
        return send(res, 200, page, 'text/html; charset=utf-8')
      }

      if (!url.pathname.startsWith('/api/')) return send(res, 404, { ok: false, message: '없는 주소다' })
      if (!sameToken(req.headers['x-kkanari-token'] as string | undefined, token)) {
        return send(res, 401, { ok: false, message: '토큰이 맞지 않는다' })
      }

      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await snapshot(ctx))

      if (req.method === 'POST' && url.pathname === '/api/action') {
        // 다른 사이트에서 보낸 요청이 아니어야 한다
        if (req.headers.origin !== `http://${host}` && req.headers.origin !== `http://${host.replace('127.0.0.1', 'localhost')}`) {
          return send(res, 403, { ok: false, message: 'Origin이 맞지 않는다' })
        }
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
          return send(res, 415, { ok: false, message: 'JSON으로 보낸다' })
        }
        let body: unknown
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return send(res, 400, { ok: false, message: '요청을 읽지 못했다' })
        }
        const action = toAction(body)
        if (!action) return send(res, 400, { ok: false, message: '화면에서 할 수 없는 조작이다' })
        const r = await runAction({ ...ctx, actor: `${ctx.actor} (ui)` }, action)
        if (!r.ok) return send(res, 409, { ok: false, exitCode: r.exitCode, message: r.message })
        return send(res, 200, { ok: true, noop: r.data.noop, notes: r.notes, status: r.data.status })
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
        url: `http://${host}/?token=${token}`,
        close: () => new Promise((ok) => server.close(() => ok())),
      })
    })
  }).then(async (ui) => {
    // 같은 포트를 다른 서버가 모든 주소(*:포트)로 잡고 있으면, 여기 묶는 데는 성공해도 브라우저가 그쪽으로 갈 수 있다 (실측).
    // 자기 주소로 물어 kkanari가 답하는지 확인한다
    try {
      const res = await fetch(`http://${host}/api/state`, { headers: { 'x-kkanari-token': 'self-check' } })
      if (res.headers.get('x-kkanari-ui') !== '1') throw new Error('other')
    } catch {
      await ui.close()
      throw new Error(`포트 ${host.split(':')[1]}을 다른 서버가 쓰고 있다. --port를 빼면 빈 포트를 고른다`)
    }
    return ui
  })
}
