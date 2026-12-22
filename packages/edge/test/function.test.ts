/**
 * 빌드된 CloudFront Function 파일을 그대로 실행한다.
 * `cloudfront` 모듈과 KVS만 가짜로 바꾼다. 실제 런타임(L3)에 넣을 이벤트 JSON과 같은 모양을 쓴다.
 */
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  FUNCTION_SIZE_LIMIT,
  buildFunctionCode,
  defaultEdgeOptions,
  extractOptions,
  type FunctionKind,
} from '../src/build.js'
import { serializeState } from '../src/route.js'
import type { ChannelState, EdgeOptions } from '../src/types.js'
import { state } from './helpers.js'

type KvsBehavior = { value: unknown } | { throws: true }

function load(kind: FunctionKind, kvs: KvsBehavior, opts: Partial<EdgeOptions> = {}) {
  const code = buildFunctionCode(kind, { ...defaultEdgeOptions('test-secret'), ...opts })
  const script = code.replace("import cf from 'cloudfront';", '') + '\n;handler'
  const calls = { get: 0 }
  const context = vm.createContext({
    require: createRequire(import.meta.url),
    cf: {
      kvs: () => ({
        get: async (key: string, o: { format: string }) => {
          calls.get++
          if ('throws' in kvs) throw new Error('KeyNotFound')
          expect(key).toBe(opts.key ?? 'state')
          expect(o.format).toBe('json')
          return kvs.value
        },
      }),
    },
  })
  const handler = vm.runInContext(script, context) as (event: unknown) => unknown
  return { handler, calls, code }
}

/**
 * 빌드된 요청 함수를 한 번 실행하며 정규식 실행 횟수를 센다.
 * CloudFront Functions는 요청 하나의 정규식 실행량에 한도가 있다 (실측: 대역 30개 설정에서
 * RangeError: Regex execute instruction limit exceeded). 횟수가 설정 크기에 따라 늘면 안 된다
 */
async function regexCount(opts: Partial<EdgeOptions>, s: ChannelState, event: unknown): Promise<{ count: number; splits: number; out: any }> {
  const code = buildFunctionCode('viewer-request', { ...defaultEdgeOptions('test-secret'), ...opts })
  const counter: { n: number; split?: number } = { n: 0 }
  const context = vm.createContext({
    require: createRequire(import.meta.url),
    __counter: counter,
    cf: { kvs: () => ({ get: async () => JSON.parse(serializeState(s)) }) },
  })
  vm.runInContext(
    `(function () {
      var t = RegExp.prototype.test, e = RegExp.prototype.exec
      RegExp.prototype.test = function (x) { __counter.n++; return t.call(this, x) }
      RegExp.prototype.exec = function (x) { __counter.n++; return e.call(this, x) }
      var sp = String.prototype.split
      String.prototype.split = function (a, b) { __counter.split = (__counter.split || 0) + 1; return sp.call(this, a, b) }
    })()`,
    context,
  )
  const handler = vm.runInContext(code.replace("import cf from 'cloudfront';", '') + '\n;handler', context) as (e: unknown) => unknown
  const out = await handler(event)
  return { count: counter.n, splits: counter.split ?? 0, out }
}

function stored(s: ChannelState): KvsBehavior {
  return { value: JSON.parse(serializeState(s)) }
}

function requestEvent(uri: string, patch: Record<string, unknown> = {}) {
  return {
    version: '1.0',
    context: { eventType: 'viewer-request' },
    viewer: { ip: '203.0.113.7' },
    request: {
      method: 'GET',
      uri,
      querystring: {},
      headers: {
        host: { value: 'shop.example.com' },
        'user-agent': { value: 'Mozilla/5.0 Chrome/131.0' },
        'accept-language': { value: 'ko-KR' },
      },
      cookies: {},
      ...patch,
    },
  }
}


const CANARY = 'c3d4e5f'
const all = state({ weight: 100 })
const none = state({ canary: null, weight: 0, salt: '' })
/** 함수 안의 Date.now()가 만료 전이도록 먼 미래로 둔다 */
const FUTURE = Math.floor(Date.now() / 1000) + 3600

function responseEvent(uri: string, reqHeaders: Record<string, string> = {}, cookies: Record<string, string> = {}) {
  const event = requestEvent(uri) as any
  event.context.eventType = 'viewer-response'
  for (const [k, v] of Object.entries(reqHeaders)) event.request.headers[k] = { value: v }
  for (const [k, v] of Object.entries(cookies)) event.request.cookies[k] = { value: v }
  event.response = {
    statusCode: 200,
    headers: { 'cache-control': { value: 'public, max-age=31536000, immutable' }, etag: { value: '"abc"' } },
    cookies: {},
  }
  return event
}

describe('빌드된 viewer-request 함수', () => {
  it('코드 크기가 한도 안이고 옵션을 다시 꺼낼 수 있다', () => {
    for (const kind of ['viewer-request', 'viewer-response'] as const) {
      const { code } = load(kind, { value: null })
      expect(Buffer.byteLength(code)).toBeLessThan(FUNCTION_SIZE_LIMIT)
      expect(extractOptions(code)).toEqual(defaultEdgeOptions('test-secret'))
    }
  })
  it('보수적인 문법만 쓴다 (런타임 2.0 문서에 없는 문법 금지)', () => {
    const { code } = load('viewer-request', { value: null })
    expect(code).not.toMatch(/\?\.|\?\?|=>|\.\.\.|\bclass\b|\bfor\s*\([^)]*\bof\b/)
    // 함수 인자 자리의 await는 CloudFront가 거부한다 (실측: 모든 요청 503)
    expect(code).not.toMatch(/\(\s*await\b/)
  })
  it('KVS를 요청당 한 번만 읽는다', async () => {
    const { handler, calls } = load('viewer-request', stored(all))
    await handler(requestEvent('/products'))
    expect(calls.get).toBe(1)
  })

  describe('카나리가 없으면 요청을 그대로 돌려준다', () => {
    const cases: [string, KvsBehavior][] = [
      ['KVS 읽기 실패', { throws: true }],
      ['값 없음', { value: null }],
      ['깨진 값', { value: { v: 2, c: 'UPPER' } }],
      ['옛 형식(v1)', { value: { v: 1, s: 'a1b2c3d', c: CANARY, w: 10000, x: 's', p: [] } }],
      ['더 새 형식(v3)', { value: { v: 3, c: CANARY, w: 10000, x: 's', p: [], e: null } }],
      ['만료 칸 없음', { value: { v: 2, c: CANARY, w: 10000, x: 's', p: [] } }],
      ['카나리 없음', stored(none)],
      ['만료된 카나리', stored(state({ weight: 100, expires: Math.floor(Date.now() / 1000) - 5 }))],
    ]
    for (const [name, kvs] of cases) {
      it(`F-01 ${name}`, async () => {
        const { handler } = load('viewer-request', kvs)
        for (const uri of ['/', '/products/1', '/assets/app.js', '/product/AB%2F12', '/' + 'a/'.repeat(400) + 'x']) {
          const event = requestEvent(uri, { querystring: { q: { value: '1' } }, cookies: { session: { value: 'abc' } } })
          const before = JSON.stringify(event.request)
          const out = (await handler(event)) as any
          expect(JSON.stringify(out), `${name} ${uri.slice(0, 30)}`).toBe(before)
        }
      })
    }
  })

  it('F-02 canary로 정해진 화면만 주소를 바꾸고 내부 헤더를 붙인다', async () => {
    const { handler } = load('viewer-request', stored(all))
    const page = (await handler(requestEvent('/products/1'))) as any
    expect(page.uri).toBe(`/_kk/${CANARY}/index.html`)
    expect(page.headers['x-canary-release'].value).toBe(CANARY)
    expect(page.headers['x-canary-channel'].value).toBe('canary')
    expect(page.headers['x-canary-pinned']).toBeUndefined()
    const file = (await handler(requestEvent('/assets/cart-111.js'))) as any
    expect(file.uri).toBe('/assets/cart-111.js')
    expect(file.headers['x-canary-active'].value).toBe('1')
    expect(file.headers['x-canary-release']).toBeUndefined()
  })
  it('F-03 canary가 아닌 방문자의 화면은 주소 그대로이고 루트 표시만 붙는다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })))
    const out = (await handler(requestEvent('/products/1'))) as any
    expect(out.uri).toBe('/products/1')
    expect(out.headers['x-canary-root'].value).toBe('1')
    expect(out.headers['x-canary-active'].value).toBe('1')
    expect(out.headers['x-canary-pinned']).toBeUndefined()
  })
  it('F-04 만료는 함수 안의 시계로 본다', async () => {
    const live = load('viewer-request', stored(state({ weight: 100, expires: FUTURE })))
    expect(((await live.handler(requestEvent('/'))) as any).uri).toBe(`/_kk/${CANARY}/index.html`)
    const dead = load('viewer-request', stored(state({ weight: 100, expires: Math.floor(Date.now() / 1000) - 5 })))
    expect(((await dead.handler(requestEvent('/'))) as any).uri).toBe('/')
  })
  it('Sec-01 요청자가 넣은 x-canary-* 헤더는 지운다 (카나리가 없어도)', async () => {
    for (const kvs of [stored(none), stored(all), { throws: true } as KvsBehavior]) {
      const { handler } = load('viewer-request', kvs)
      const event = requestEvent('/assets/a.js') as any
      for (const h of ['x-canary-release', 'x-canary-channel', 'x-canary-root', 'x-canary-pinned', 'x-canary-segment', 'x-canary-whatever']) event.request.headers[h] = { value: 'forged' }
      const out = (await handler(event)) as any
      for (const h of Object.keys(out.headers)) if (h.indexOf('x-canary-') === 0) expect(out.headers[h].value, h).not.toBe('forged')
      expect(out.headers['x-canary-release']).toBeUndefined()
    }
  })
  it('Sec-02 진행 기록은 403, 릴리스의 HTML은 404, 돌아 들어오면 400을 함수가 직접 답한다', async () => {
    const { handler } = load('viewer-request', stored(all))
    expect(await handler(requestEvent('/_kk/_canary/owner.json'))).toMatchObject({ statusCode: 403 })
    expect(await handler(requestEvent(`/_kk/${CANARY}/index.html`))).toMatchObject({ statusCode: 404 })
    expect(await handler(requestEvent('/_kk/%5Fcanary/owner.json'))).toMatchObject({ statusCode: 400 })
    expect(await handler(requestEvent('/_kk/' + 'a/'.repeat(500) + 'x'))).toMatchObject({ statusCode: 400 })
  })
  it('T-06 _canary/now는 JSON을 no-store로 돌려준다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 5, expires: FUTURE })), { id: 'ab12cd34' })
    const out = (await handler(requestEvent('/_kk/_canary/now'))) as any
    expect(out.statusCode).toBe(200)
    expect(out.headers['cache-control'].value).toBe('no-store')
    expect(out.headers['content-type'].value).toBe('application/json')
    expect(JSON.parse(out.body)).toEqual({ c: CANARY, w: 500, e: FUTURE, g: [], f: {}, h: 'ab12cd34', r: 1 })
    const broken = load('viewer-request', { throws: true })
    expect(((await broken.handler(requestEvent('/_kk/_canary/now'))) as any).body).toBe('null')
  })
  it('P-01 강제 지정: 쿠키를 심고 __canary를 뺀 주소로 돌려보낸다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })))
    const q = (v: string) => ({ querystring: { a: { value: '1' }, __canary: { value: v } } })
    const pin = (await handler(requestEvent('/products', q('canary')))) as any
    expect(pin).toMatchObject({ statusCode: 302, headers: { location: { value: '/products?a=1' }, 'cache-control': { value: 'no-store' } } })
    expect(pin.cookies.__cv_pin).toEqual({ value: CANARY, attributes: 'Path=/; Secure; HttpOnly; SameSite=Lax' })
    expect(((await handler(requestEvent('/products', q('stable')))) as any).cookies.__cv_pin.value).toBe('root')
    expect(((await handler(requestEvent('/products', q('off')))) as any).cookies.__cv_pin).toEqual({ value: '', attributes: 'Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' })
    // 없는 버전: 표시 쿠키는 패널이 읽어야 하므로 HttpOnly가 아니고 60초만 산다
    const gone = (await handler(requestEvent('/products', q('zzz9999')))) as any
    expect(gone.cookies.__cv_pin).toEqual({ value: '-', attributes: 'Path=/; Max-Age=60; Secure; SameSite=Lax' })
    expect(JSON.stringify(gone)).not.toContain('zzz9999')
  })
  it('P-03 오픈 리다이렉트가 생기지 않는다 (실측으로 찾은 결함)', async () => {
    const { handler } = load('viewer-request', stored(all))
    for (const uri of ['//evil.com/', '///evil.com/x']) {
      const out = (await handler(requestEvent(uri, { querystring: { __canary: { value: 'off' } } }))) as any
      expect(out.statusCode).toBe(302)
      expect(out.headers.location.value.startsWith('//'), uri).toBe(false)
    }
  })
  it('P-04 고정 쿠키로 정해졌을 때만 고정 표시가 붙는다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })))
    const pinned = (await handler(requestEvent('/', { cookies: { __cv_pin: { value: CANARY } } }))) as any
    expect(pinned.uri).toBe(`/_kk/${CANARY}/index.html`)
    expect(pinned.headers['x-canary-pinned'].value).toBe('1')
    const root = (await handler(requestEvent('/', { cookies: { __cv_pin: { value: 'root' } } }))) as any
    expect(root.uri).toBe('/')
    expect(root.headers['x-canary-pinned'].value).toBe('1')
    // 끝난 버전에 고정돼 있으면 표시를 심고 같은 주소로 돌려보낸다
    const gone = (await handler(requestEvent('/p', { cookies: { __cv_pin: { value: 'gone123' } } }))) as any
    expect(gone).toMatchObject({ statusCode: 302, headers: { location: { value: '/p' } } })
    expect(gone.cookies.__cv_pin.value).toBe('-')
  })
  it('G-13 빌드된 함수에서도 대상 지정이 동작하고, 대상 이름이 응답까지 전달된다', async () => {
    const segments = { internal: { ip: ['203.0.113.0/24'] } }
    const { handler } = load('viewer-request', stored(state({ weight: 0, segments: ['internal'] })), { segments })
    const out = (await handler(requestEvent('/'))) as any
    expect(out.headers['x-canary-segment'].value).toBe('internal')
    const res = load('viewer-response', { value: null }, { segments })
    const event = responseEvent('/', { 'x-canary-release': CANARY, 'x-canary-channel': 'canary', 'x-canary-segment': 'internal' })
    expect((res.handler(event) as any).headers['server-timing'].value).toContain('canary-segment;desc="internal"')
  })
  it('G-14 정규식 실행 횟수가 IP 대역 수와 상관없다 (CloudFront 정규식 실행량 한도, 실측으로 찾은 결함)', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `seg-${i}`)
    const segs = (n: number) => Object.fromEntries(names.map((name, i) => [name, { ip: Array.from({ length: n }, (_, j) => `10.${i}.${j}.0/24`) }]))
    const st = state({ weight: 0, segments: names })
    const few = await regexCount({ segments: segs(1) }, st, requestEvent('/products/1'))
    const many = await regexCount({ segments: segs(2) }, st, requestEvent('/products/1'))
    expect(many.count).toBe(few.count)
    expect(many.count).toBeLessThanOrEqual(60)
  })
  it('G-17 경로 glob 개수가 늘어도 정규식 실행 횟수가 늘지 않는다 (glob 52개에서 정규식 한도 초과, 실측)', async () => {
    const globs = (n: number, p: string) => Array.from({ length: n }, (_, i) => `/${p}-${i}/**`)
    const st = state({ weight: 10 })
    const few = await regexCount({ pagePatterns: [], alwaysStable: [] }, st, requestEvent('/products/1'))
    const many = await regexCount({ pagePatterns: globs(25, 'p'), alwaysStable: globs(25, 's') }, st, requestEvent('/products/1'))
    expect(many.count).toBe(few.count)
  })
  it('G-18 IPv6 방문자는 IP 조건에 들지 않고, 대역을 해석하지도 않는다', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `seg-${i}`)
    const segs = Object.fromEntries(names.map((name, i) => [name, { ip: Array.from({ length: 2 }, (_, j) => `10.${i}.${j}.0/24`) }]))
    const st = state({ weight: 0, segments: names })
    const ev = (ip: string) => {
      const e = requestEvent('/products/1') as any
      e.viewer.ip = ip
      return e
    }
    expect((await regexCount({ segments: segs }, st, ev('10.5.1.9'))).out.headers['x-canary-segment'].value).toBe('seg-5')
    expect((await regexCount({ segments: segs }, st, ev('::ffff:10.5.1.9'))).out.headers['x-canary-segment'].value).toBe('seg-5')
    const v6 = await regexCount({ segments: segs }, st, ev('2001:db8:5:0::9'))
    expect(v6.out.headers['x-canary-segment']).toBeUndefined()
    expect(v6.out.headers['x-canary-root'].value).toBe('1')
    const base = await regexCount({ segments: {} }, state({ weight: 0 }), ev('2001:db8:5:0::9'))
    expect(v6.splits).toBe(base.splits)
  })
  it('G-19 주소가 깊거나 길어도 일이 늘지 않는다 (구간마다 정규식을 돌려 100단계에서 503, 실측)', async () => {
    const deep = (n: number) => '/' + Array.from({ length: n }, () => 'a').join('/')
    const st = state({ weight: 100 })
    const shallow = await regexCount({}, st, requestEvent(deep(2)))
    const deeper = await regexCount({}, st, requestEvent(deep(2000)))
    expect(deeper.count).toBe(shallow.count)
    expect(deeper.splits).toBe(shallow.splits)
    expect(deeper.out.uri).toBe(`/_kk/${CANARY}/index.html`)
  })
  it('F-05 옵션(키 이름, 쿠키 이름, 폴더 이름)이 반영된다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })), { key: 'shop', cookie: 'vid', prefix: 'rel' })
    const out = (await handler(requestEvent('/', { cookies: { vid_pin: { value: CANARY } } }))) as any
    expect(out.uri).toBe(`/rel/${CANARY}/index.html`)
  })
  it('F-06 헤더와 쿠키가 아주 커도 오류 없이 처리한다', async () => {
    const { handler } = load('viewer-request', stored(all))
    const cookies = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`c${i}`, { value: 'v'.repeat(20) }]))
    const out = (await handler(requestEvent('/', { cookies: { ...cookies, __cv: { value: 'a'.repeat(7000) } } }))) as any
    expect(out.uri).toBe(`/_kk/${CANARY}/index.html`)
  })
})

describe('빌드된 viewer-response 함수', () => {
  it('KVS를 읽지 않는다 (import도 없다)', () => {
    const { code, calls, handler } = load('viewer-response', { throws: true })
    expect(code).not.toContain("from 'cloudfront'")
    handler(responseEvent('/'))
    expect(calls.get).toBe(0)
  })
  it('N-04 내부 헤더가 없으면 응답을 그대로 돌려준다 (카나리가 없을 때)', () => {
    const { handler } = load('viewer-response', { value: null })
    for (const uri of ['/', '/assets/a.js', `/_kk/${CANARY}/assets/a.js`]) {
      const event = responseEvent(uri)
      const before = JSON.stringify(event.response)
      expect(JSON.stringify(handler(event)), uri).toBe(before)
    }
  })
  it('S-01 카나리 화면: 릴리스·채널 헤더, 쿠키, no-cache', () => {
    const { handler } = load('viewer-response', { value: null })
    const out = handler(responseEvent(`/_kk/${CANARY}/index.html`, { 'x-canary-release': CANARY, 'x-canary-channel': 'canary' })) as any
    expect(out.headers['cache-control'].value).toBe('no-cache')
    expect(out.headers['x-canary-release'].value).toBe(CANARY)
    expect(out.headers['server-timing'].value).toBe(`canary-channel;desc="canary", canary-release;desc="${CANARY}"`)
    expect(out.cookies.__cv.value).toMatch(/^d[0-9a-f]{21}$/)
    expect(out.headers['x-canary-proto']).toBeUndefined()
  })
  it('S-02 카나리 중의 루트 화면: release는 root, 캐시 헤더는 사내 배포가 정한 그대로', () => {
    const { handler } = load('viewer-response', { value: null })
    const out = handler(responseEvent('/products', { 'x-canary-active': '1', 'x-canary-root': '1' })) as any
    expect(out.headers['cache-control'].value).toBe('public, max-age=31536000, immutable')
    expect(out.headers['x-canary-release'].value).toBe('root')
    expect(out.headers['x-canary-channel'].value).toBe('stable')
    expect(out.cookies.__cv).toBeDefined()
    const pinned = handler(responseEvent('/products', { 'x-canary-active': '1', 'x-canary-root': '1', 'x-canary-pinned': '1' })) as any
    expect(pinned.headers['server-timing'].value).toContain('canary-pinned;desc="1"')
  })
  it('S-03 카나리 중의 파일: 쿠키만 심고 헤더는 그대로', () => {
    const { handler } = load('viewer-response', { value: null })
    const event = responseEvent('/assets/a.js', { 'x-canary-active': '1' })
    const before = JSON.stringify(event.response.headers)
    const out = handler(event) as any
    expect(JSON.stringify(out.headers)).toBe(before)
    expect(out.cookies.__cv).toBeDefined()
    const has = handler(responseEvent('/assets/a.js', { 'x-canary-active': '1' }, { __cv: 'visitor-00000001' })) as any
    expect(has.cookies.__cv).toBeUndefined()
  })
  it('W-03 요청과 응답 함수가 계산한 방문자 ID가 같다', async () => {
    const req = load('viewer-request', stored(state({ weight: 50 })))
    const res = load('viewer-response', { value: null })
    for (let i = 0; i < 50; i++) {
      const ip = `198.51.100.${i}`
      const first = requestEvent('/') as any
      first.viewer.ip = ip
      const routed = (await req.handler(first)) as any
      const ev = responseEvent('/', { 'x-canary-active': '1', 'x-canary-root': '1' })
      ev.viewer.ip = ip
      const id = (res.handler(ev) as any).cookies.__cv.value
      const again = requestEvent('/', { cookies: { __cv: { value: id } } }) as any
      again.viewer.ip = '9.9.9.9'
      expect(((await req.handler(again)) as any).uri, ip).toBe(routed.uri)
    }
  })
})
