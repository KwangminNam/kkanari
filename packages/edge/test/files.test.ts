import { describe, expect, it } from 'vitest'
import { respond, route } from '../src/route.js'
import type { ChannelState, RouteInput, RouteResult } from '../src/types.js'
import { deps, input, options, state } from './helpers.js'

/** mode: 'files'. 고정 주소의 파일만 나눈다 (남의 사이트가 불러 가는 SDK) */
const SDK = '/v1/payment.js'
const opts = options({ files: [SDK] })
const CANARY = 'c3d4e5f'
const PASS = { kind: 'pass', active: false, root: false, pinned: false }
const all = state({ weight: 100 })
const none = state({ canary: null, weight: 0, salt: '' })

function go(st: ChannelState | null, uri: string, patch: Partial<RouteInput> = {}, o = opts): RouteResult {
  return route(input(uri, patch), st, o, deps)
}

describe('고정 주소 파일 나누기 (mode: files)', () => {
  it('F-01 카나리가 없으면 적힌 주소도 붙이기 전과 같다', () => {
    expect(go(none, SDK)).toEqual(PASS)
    expect(go(null, SDK)).toEqual(PASS)
  })

  it('F-02 적힌 주소는 뽑힌 방문자에게 릴리스 폴더의 같은 경로를 준다', () => {
    const r = go(all, SDK)
    expect(r).toMatchObject({ kind: 'rewrite', uri: `/_kk/${CANARY}${SDK}`, release: CANARY, channel: 'canary', pinned: false })
  })

  it('F-03 적지 않은 주소는 화면이든 파일이든 건드리지 않는다. 카나리가 100%여도', () => {
    for (const uri of ['/', '/products', '/index.html', '/v1/other.js', '/v1/payment.js.map', '/v2/payment.js', '/V1/payment.js']) {
      expect(go(all, uri)).toEqual(PASS)
    }
    // 화면에 붙은 ?__canary=도 리다이렉트하지 않는다
    expect(go(all, '/', { pinQuery: CANARY })).toEqual(PASS)
  })

  it('F-04 비율대로 나뉘고, 같은 방문자(IP·User-Agent·언어)는 같은 것을 받는다', () => {
    const st = state({ weight: 20 })
    let canary = 0
    for (let i = 0; i < 2000; i++) {
      const who = { ip: `198.51.${Math.floor(i / 250)}.${i % 250}` }
      const a = go(st, SDK, who)
      const b = go(st, SDK, who)
      expect(a).toEqual(b)
      if (a.kind === 'rewrite') canary++
    }
    expect(canary / 2000).toBeGreaterThan(0.17)
    expect(canary / 2000).toBeLessThan(0.23)
  })

  it('F-05 쿠키를 쓰지 않는다: 방문자 쿠키도 고정 쿠키도 결과를 바꾸지 않는다', () => {
    const st = state({ weight: 20 })
    const base = go(st, SDK)
    expect(go(st, SDK, { cookies: { __cv_pin: CANARY } })).toEqual(base)
    expect(go(none, SDK, { cookies: { __cv_pin: 'gone123' } })).toEqual(PASS)
    // 뽑히지 않은 응답에도, 뽑힌 응답에도 Set-Cookie가 없다
    const who = { cookies: {}, ip: '1.2.3.4', userAgent: 'x', acceptLanguage: 'ko' }
    expect(respond({ ...who, active: '1', root: '1', release: undefined, channel: undefined }, opts, deps).cookie).toBe(null)
    const hit = respond({ ...who, release: CANARY, channel: 'canary' }, opts, deps)
    expect(hit.cookie).toBe(null)
    // 주소에 버전이 없으니 카나리 응답은 매번 엣지에 확인하게 한다 (롤백이 바로 보인다)
    expect(hit.cacheControl).toBe('no-cache')
  })

  it('F-06 ?__canary=<id>는 그 요청에만 적용한다. 리다이렉트하지 않는다', () => {
    const st = state({ weight: 0, previews: ['pv1'] })
    expect(go(st, SDK, { pinQuery: 'canary' })).toMatchObject({ kind: 'rewrite', uri: `/_kk/${CANARY}${SDK}`, channel: 'canary', pinned: true })
    expect(go(st, SDK, { pinQuery: 'pv1' })).toMatchObject({ kind: 'rewrite', uri: `/_kk/pv1${SDK}`, channel: 'preview', pinned: true })
    // stable, off: 기존 파일
    for (const q of ['stable', 'off']) expect(go(st, SDK, { pinQuery: q }).kind).toBe('pass')
  })

  it('F-06b 없는 버전을 요청하면 404다. 말없이 기존 파일을 주지 않는다 (옛 SDK를 새 버전인 줄 알고 확인하게 된다)', () => {
    const st = state({ weight: 0, previews: ['pv1'] })
    // 끝난 버전, 오타, 이름이 될 수 없는 값
    for (const q of ['gone123', 'pv2', 'PV1', '../x', '']) expect(go(st, SDK, { pinQuery: q }), q).toEqual({ kind: 'deny', status: 404 })
    // 카나리가 없는데 canary를 달라고 했다
    expect(go(none, SDK, { pinQuery: 'canary' })).toEqual({ kind: 'deny', status: 404 })
    expect(go(state({ weight: 100, expires: 1 }), SDK, { pinQuery: 'canary' })).toEqual({ kind: 'deny', status: 404 })
    // 적지 않은 주소는 쿼리가 붙어도 건드리지 않는다
    expect(go(st, '/v1/other.js', { pinQuery: 'gone123' })).toEqual(PASS)
  })

  it('F-07 만료된 카나리는 내보내지 않는다', () => {
    expect(go(state({ weight: 100, expires: 1 }), SDK)).toEqual(PASS)
  })

  it('F-08 봇은 기존 파일을 받고, 대상 지정(IP·User-Agent)은 그대로 동작한다', () => {
    expect(go(all, SDK, { userAgent: 'Googlebot/2.1' }).kind).toBe('pass')
    const o = options({ files: [SDK], segments: { office: { ip: ['203.0.113.0/24'] } } })
    const st = state({ weight: 0, segments: ['office'] })
    expect(go(st, SDK, { ip: '203.0.113.9' }, o)).toMatchObject({ kind: 'rewrite', uri: `/_kk/${CANARY}${SDK}`, segment: 'office' })
    expect(go(st, SDK, { ip: '198.51.100.1' }, o).kind).toBe('pass')
  })

  it('F-09 도구 폴더의 규칙은 같다: 릴리스의 파일은 주소로 직접 받을 수 있고 내부 파일은 막힌다', () => {
    expect(go(all, `/_kk/${CANARY}${SDK}`)).toEqual(PASS)
    expect(go(all, '/_kk/_canary/history/x.json').kind).toBe('deny')
  })
})
