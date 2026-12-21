import { afterEach, describe, expect, it } from 'vitest'
import { startUi, toAction, type UiServer } from '../src/ui/server.js'
import { CANARY, STABLE, makeCtx } from './helpers.js'
import type { ChannelState } from '@kkanari/edge'

const at = (weight: number): ChannelState => ({ stable: STABLE, canary: CANARY, weight, salt: CANARY, previews: [] })
let ui: UiServer | null = null
afterEach(async () => {
  await ui?.close()
  ui = null
})

async function start(channel: ChannelState = at(25)) {
  const ctx = makeCtx({ channel })
  ui = await startUi(ctx, { port: 0, token: 'test-token-123' })
  const base = ui.url.replace(/\/\?token=.*/, '')
  return { ctx, base, origin: base }
}

describe('kkanari ui 서버', () => {
  it('127.0.0.1에만 묶이고, 화면은 토큰이 있어야 열린다', async () => {
    const { base } = await start()
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect((await fetch(`${base}/`)).status).toBe(401)
    const page = await fetch(`${base}/?token=test-token-123`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(await page.text()).toContain('<title>kkanari</title>')
  })
  it('API는 토큰 헤더가 맞아야 하고, 상태를 한 번에 준다', async () => {
    const { base } = await start()
    expect((await fetch(`${base}/api/state`)).status).toBe(401)
    expect((await fetch(`${base}/api/state`, { headers: { 'x-kkanari-token': 'wrong-token-xyz' } })).status).toBe(401)
    const r = await fetch(`${base}/api/state`, { headers: { 'x-kkanari-token': 'test-token-123' } })
    const body = await r.json()
    expect(body).toMatchObject({ ok: true, status: { stable: STABLE, canary: CANARY, weight: 25 } })
    expect(body.steps.map((s: { weight: number }) => s.weight)).toEqual([5, 25, 100])
    expect(Array.isArray(body.releases)).toBe(true)
  })
  it('바꾸는 요청은 Origin이 이 서버여야 한다 (다른 사이트가 롤백시키지 못한다)', async () => {
    const { base, origin, ctx } = await start()
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/api/action`, { method: 'POST', headers: { 'x-kkanari-token': 'test-token-123', 'content-type': 'application/json', ...headers }, body: JSON.stringify({ type: 'rollback' }) })
    expect((await post({ origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await post({})).status).toBe(403)
    expect(ctx.store.state?.canary).toBe(CANARY)
    const ok = await post({ origin })
    expect(ok.status).toBe(200)
    expect(ctx.store.state?.canary).toBeNull()
    expect(ctx.storage.rollout?.history.at(-1)).toMatchObject({ action: 'rollback', actor: 'tester (ui)' })
  })
  it('Host가 이 서버가 아니면 거절한다 (DNS 리바인딩)', async () => {
    const { base } = await start()
    const { request } = await import('node:http')
    const port = Number(new URL(base).port)
    const status = await new Promise<number>((done) => {
      request({ host: '127.0.0.1', port, path: '/api/state', headers: { host: 'attacker.example.com', 'x-kkanari-token': 'test-token-123' } }, (res) => done(res.statusCode ?? 0)).end()
    })
    expect(status).toBe(403)
  })
  it('조작 실패는 이유와 함께 409로 돌려준다', async () => {
    const { base, origin } = await start({ stable: STABLE, canary: null, weight: 0, salt: STABLE, previews: [] })
    const r = await fetch(`${base}/api/action`, { method: 'POST', headers: { 'x-kkanari-token': 'test-token-123', 'content-type': 'application/json', origin }, body: JSON.stringify({ type: 'set', weight: 50 }) })
    expect(r.status).toBe(409)
    expect(await r.json()).toMatchObject({ ok: false, exitCode: 3, message: expect.stringContaining('canary가 없다') })
  })
  it('화면에서 할 수 있는 조작만 받는다', () => {
    expect(toAction({ type: 'set', weight: 40 })).toEqual({ type: 'set', weight: 40 })
    expect(toAction({ type: 'rollback', reason: '  급함 ' })).toEqual({ type: 'rollback', reason: '급함' })
    expect(toAction({ type: 'deploy', release: 'x' })).toBeNull()
    expect(toAction({ type: 'preview-add', release: 'x' })).toBeNull()
    expect(toAction({ type: 'set', weight: '40' })).toBeNull()
    expect(toAction('rollback')).toBeNull()
  })
})
