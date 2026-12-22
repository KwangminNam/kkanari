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

describe('빌드된 viewer-request 함수', () => {
  it('코드 크기가 한도 안이고 옵션을 다시 꺼낼 수 있다 (F-07)', () => {
    for (const kind of ['viewer-request', 'viewer-response'] as const) {
      const opts = { ...defaultEdgeOptions('s'.repeat(32)), pagePatterns: ['/user/*', '/@*'] }
      const code = buildFunctionCode(kind, opts)
      expect(Buffer.byteLength(code)).toBeLessThan(FUNCTION_SIZE_LIMIT)
      expect(extractOptions(code)).toEqual(opts)
    }
  })

  it('보수적인 문법만 쓴다 (런타임 2.0 문서에 없는 문법 금지)', () => {
    const { code } = load('viewer-request', stored(state()))
    expect(code).not.toMatch(/\?\.|\?\?|\.\.\.|\bclass\b|=>\s*\{|\bfor\s*\(\s*(const|let|var)\s+\w+\s+of\b/)
    expect(code).not.toMatch(/\bexport\b/)
    // 실제 런타임에서 확인한 제약: 함수 인자 자리의 await는 SyntaxError다
    expect(code).not.toMatch(/[(,]\s*await\b/)
    expect(code.match(/\bimport\b/g)?.length).toBe(1)
  })

  it('KVS를 요청당 한 번만 읽는다', async () => {
    const { handler, calls } = load('viewer-request', stored(state({ weight: 100 })))
    const req = (await handler(requestEvent('/products/12'))) as any
    expect(calls.get).toBe(1)
    expect(req.uri).toBe('/releases/c3d4e5f/index.html')
    expect(req.headers['x-canary-release'].value).toBe('c3d4e5f')
    expect(req.headers['x-canary-channel'].value).toBe('canary')
  })

  it('F-01 KVS 읽기가 실패하면 stable 미러로 보낸다', async () => {
    const { handler } = load('viewer-request', { throws: true })
    const req = (await handler(requestEvent('/products'))) as any
    expect(req.uri).toBe('/releases/_stable/index.html')
    expect(req.headers['x-canary-channel'].value).toBe('fallback')
  })

  it('F-02 KVS 값이 깨져 있어도 stable 미러로 보낸다', async () => {
    const { handler } = load('viewer-request', { value: { nonsense: true } })
    expect(((await handler(requestEvent('/'))) as any).uri).toBe('/releases/_stable/index.html')
  })

  it('Sec-05 요청자가 넣은 x-canary-* 헤더는 지우고 덮어쓴다', async () => {
    const { handler } = load('viewer-request', stored(state({ canary: null, weight: 0 })))
    const event = requestEvent('/', {})
    Object.assign(event.request.headers, {
      'x-canary-release': { value: 'evil' },
      'x-canary-channel': { value: 'canary' },
      'x-canary-anything': { value: '1' },
    })
    const req = (await handler(event)) as any
    expect(req.headers['x-canary-release'].value).toBe('a1b2c3d')
    expect(req.headers['x-canary-channel'].value).toBe('stable')
    expect(req.headers['x-canary-anything']).toBeUndefined()

    const passEvent = requestEvent('/releases/a1b2c3d/assets/a.js')
    Object.assign(passEvent.request.headers, { 'x-canary-release': { value: 'evil' } })
    const passed = (await handler(passEvent)) as any
    expect(passed.uri).toBe('/releases/a1b2c3d/assets/a.js')
    expect(passed.headers['x-canary-release']).toBeUndefined()
  })

  it('Sec-01 진행 상태 파일은 403 응답을 직접 만든다', async () => {
    const { handler } = load('viewer-request', stored(state()))
    expect(await handler(requestEvent('/releases/_canary/state.json'))).toMatchObject({ statusCode: 403 })
    expect(await handler(requestEvent('/a/../b'))).toMatchObject({ statusCode: 400 })
    expect(await handler(requestEvent('/releases/a1b2c3d/index.html'))).toMatchObject({ statusCode: 404 })
  })

  it('S-13 강제 지정: 쿠키를 심고 __canary를 뺀 주소로 돌려보낸다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })))
    const res = (await handler(
      requestEvent('/products', {
        querystring: { sort: { value: 'price' }, __canary: { value: 'c3d4e5f' } },
      }),
    )) as any
    expect(res.statusCode).toBe(302)
    expect(res.headers.location.value).toBe('/products?sort=price')
    expect(res.headers['cache-control'].value).toBe('no-store')
    expect(res.cookies.__cv_pin).toEqual({
      value: 'c3d4e5f',
      attributes: 'Path=/; Secure; HttpOnly; SameSite=Lax',
    })
  })

  it('오픈 리다이렉트가 생기지 않는다 (실측으로 찾은 결함)', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })))
    for (const [uri, pin] of [
      ['//evil.com/', 'off'],
      ['//evil.com', 'a1b2c3d'],
      ['///evil.com/x', 'c3d4e5f'],
    ] as const) {
      const res = (await handler(requestEvent(uri, { querystring: { __canary: { value: pin } } }))) as any
      expect(res.statusCode, uri).toBe(302)
      const location: string = res.headers.location.value
      expect(location.startsWith('/'), location).toBe(true)
      expect(location.startsWith('//'), location).toBe(false)
    }
  })
  it('P-01 역할 이름으로 고정하면 쿠키에는 릴리스 ID가 들어가고, 이후 요청에 고정 표시가 붙는다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 5 })))
    const res = (await handler(requestEvent('/cart', { querystring: { __canary: { value: 'canary' } } }))) as any
    expect(res.statusCode).toBe(302)
    expect(res.headers.location.value).toBe('/cart')
    expect(res.cookies.__cv_pin.value).toBe('c3d4e5f')
    const req = (await handler(requestEvent('/cart', { cookies: { __cv_pin: { value: 'c3d4e5f' } } }))) as any
    expect(req.headers['x-canary-channel'].value).toBe('canary')
    expect(req.headers['x-canary-pinned'].value).toBe('1')
    const normal = (await handler(requestEvent('/cart'))) as any
    expect(normal.headers['x-canary-pinned']).toBeUndefined()
  })
  it('G-13 빌드된 함수에서도 대상 지정이 동작하고, 대상 이름이 응답까지 전달된다', async () => {
    const segments = { internal: { ip: ['203.0.113.0/24'] }, qa: { header: { name: 'x-qa', value: 'yes' } } }
    const { handler } = load('viewer-request', stored(state({ weight: 0, segments: ['internal', 'qa'] })), { segments })
    const req = (await handler(requestEvent('/'))) as any
    expect(req.uri).toBe('/releases/c3d4e5f/index.html')
    expect(req.headers['x-canary-segment'].value).toBe('internal')
    const ev = requestEvent('/', { headers: { 'user-agent': { value: 'x' }, 'x-qa': { value: 'yes' } } })
    ;(ev as any).viewer.ip = '198.51.100.1'
    expect(((await handler(ev)) as any).headers['x-canary-segment'].value).toBe('qa')
    // 요청자가 x-canary-segment를 넣어도 지운다
    const forged = requestEvent('/', { headers: { 'x-canary-segment': { value: 'internal' } } })
    ;(forged as any).viewer.ip = '198.51.100.1'
    expect(((await handler(forged)) as any).headers['x-canary-segment']).toBeUndefined()

  })
  it('G-14 정규식 실행 횟수가 IP 대역 수와 상관없다 (CloudFront 정규식 실행량 한도, 실측으로 찾은 결함)', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `seg-${i}`)
    const ipOnly = (n: number) =>
      Object.fromEntries(names.map((name, i) => [name, { ip: Array.from({ length: n }, (_, j) => (j % 2 ? `2001:db8:${i}:${j}::/64` : `10.${i}.${j}.0/24`)) }]))
    const st = state({ weight: 0, segments: names })
    // 어느 대상에도 맞지 않는 방문자가 가장 많이 검사한다
    // 함수가 요청 객체를 고쳐 쓰므로 이벤트는 매번 새로 만든다
    const few = await regexCount({ segments: ipOnly(1) }, st, requestEvent('/products/1'))
    const many = await regexCount({ segments: ipOnly(3) }, st, requestEvent('/products/1'))
    expect(few.out.uri).toBe('/releases/a1b2c3d/index.html')
    expect(many.out.uri).toBe('/releases/a1b2c3d/index.html')
    expect(many.count).toBe(few.count)
    // 전체 예산: 요청 하나에 정규식 몇십 번 이내 (User-Agent 정규식은 켜진 대상마다 한 번)
    expect(many.count).toBeLessThanOrEqual(60)
  })
  it('G-17 경로 glob 개수가 늘어도 정규식 실행 횟수가 늘지 않는다 (glob 52개에서 정규식 한도 초과, 실측)', async () => {
    const globs = (n: number, p: string) => Array.from({ length: n }, (_, i) => `/${p}-${i}/**`)
    const st = state({ weight: 10 })
    const none = await regexCount({ pagePatterns: [], alwaysStable: [] }, st, requestEvent('/products/1'))
    const many = await regexCount({ pagePatterns: globs(25, 'p'), alwaysStable: globs(25, 's') }, st, requestEvent('/products/1'))
    expect(many.count).toBe(none.count)
  })
  it('G-18 IPv6 방문자는 IP 조건에 들지 않고, 대역을 해석하지도 않는다 (IPv6 해석은 크기 때문에 뺐다)', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `seg-${i}`)
    const segs = Object.fromEntries(names.map((name, i) => [name, { ip: Array.from({ length: 4 }, (_, j) => `10.${i}.${j}.0/24`) }]))
    const st = state({ weight: 0, segments: names })
    const ev = (ip: string) => {
      const e = requestEvent('/products/1') as any
      e.viewer.ip = ip
      return e
    }
    const v4 = await regexCount({ segments: segs }, st, ev('10.5.3.9'))
    expect(v4.out.headers['x-canary-segment'].value).toBe('seg-5')
    const mapped = await regexCount({ segments: segs }, st, ev('::ffff:10.5.3.9'))
    expect(mapped.out.headers['x-canary-segment'].value).toBe('seg-5')
    const v6 = await regexCount({ segments: segs }, st, ev('2001:db8:5:0::9'))
    expect(v6.out.headers['x-canary-segment']).toBeUndefined()
    expect(v6.out.headers['x-canary-channel'].value).toBe('stable')
    // IPv6 방문자에게는 대역 문자열을 하나도 나누지 않는다
    const none = await regexCount({ segments: {} }, state({ weight: 0 }), ev('2001:db8:5:0::9'))
    expect(v6.splits).toBe(none.splits)
  })
  it('G-15 KVS에 정의에 없는 대상·고정이 있어도 빌드된 함수가 죽지 않는다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 10, segments: ['ghost'], fixed: { other: '0ldre1ease' } })))
    const req = (await handler(requestEvent('/'))) as any
    expect(req.uri).toMatch(/^\/releases\/(a1b2c3d|c3d4e5f)\/index\.html$/)
    expect(req.headers['x-canary-segment']).toBeUndefined()
  })
  it('G-16 대상 정의가 들어간 함수에서도 옵션을 그대로 꺼낼 수 있다 (doctor 비교)', () => {
    const segments = { internal: { ip: ['203.0.113.0/24', '2001:db8::/32'] }, 'app-old': { userAgent: 'MyApp/[0-5]\\.' }, qa: { header: { name: 'x-qa', value: 'on' } } }
    for (const kind of ['viewer-request', 'viewer-response'] as const) {
      const opts = { ...defaultEdgeOptions('s'.repeat(32)), segments }
      expect(extractOptions(buildFunctionCode(kind, opts))).toEqual(opts)
    }
  })
  it('S-17 강제 지정 해제', async () => {
    const { handler } = load('viewer-request', stored(state()))
    const res = (await handler(requestEvent('/', { querystring: { __canary: { value: 'off' } } }))) as any
    expect(res.statusCode).toBe(302)
    expect(res.headers.location.value).toBe('/')
    expect(res.cookies.__cv_pin.attributes).toContain('Max-Age=0')
  })

  it('S-16 허용되지 않은 강제 지정 값은 응답에 반사되지 않는다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })))
    const req = (await handler(
      requestEvent('/', { querystring: { __canary: { value: '<script>alert(1)</script>' } } }),
    )) as any
    expect(req.uri).toBe('/releases/a1b2c3d/index.html')
    expect(JSON.stringify(req.headers)).not.toContain('script')
  })

  it('강제 지정 쿠키와 방문자 쿠키를 읽는다', async () => {
    const { handler } = load('viewer-request', stored(state({ weight: 0 })))
    const req = (await handler(
      requestEvent('/', { cookies: { __cv_pin: { value: 'c3d4e5f' }, session: { value: 'keep' } } }),
    )) as any
    expect(req.uri).toBe('/releases/c3d4e5f/index.html')
    // E-09 다른 쿠키는 건드리지 않는다
    expect(req.cookies.session.value).toBe('keep')
  })

  it('옵션(키 이름, 쿠키 이름, 접두어, static 라우팅)이 반영된다', async () => {
    const { handler } = load('viewer-request', stored(state({ canary: null, weight: 0 })), {
      key: 'shop',
      cookie: 'vid',
      prefix: 'web/releases',
      routing: 'static',
    })
    const req = (await handler(requestEvent('/products'))) as any
    expect(req.uri).toBe('/web/releases/a1b2c3d/products.html')
  })

  it('F-08 헤더와 쿠키가 아주 커도 오류 없이 처리한다', async () => {
    const { handler } = load('viewer-request', stored(state()))
    const cookies: Record<string, { value: string }> = {}
    for (let i = 0; i < 200; i++) cookies[`c${i}`] = { value: 'v'.repeat(200) }
    const event = requestEvent('/', { cookies })
    event.request.headers['user-agent'] = { value: 'U'.repeat(8000) }
    expect(((await handler(event)) as any).uri).toMatch(/^\/releases\/(a1b2c3d|c3d4e5f)\/index\.html$/)
  })
})

describe('빌드된 viewer-response 함수', () => {
  function responseEvent(uri: string, reqPatch: Record<string, unknown> = {}) {
    const event = requestEvent(uri, reqPatch) as any
    event.context.eventType = 'viewer-response'
    event.response = {
      statusCode: 200,
      headers: { 'cache-control': { value: 'public, max-age=31536000, immutable' } },
      cookies: {},
    }
    return event
  }

  it('KVS를 읽지 않는다 (import도 없다)', () => {
    const { code } = load('viewer-response', { throws: true })
    expect(code).not.toContain('cloudfront')
    expect(code).not.toContain('kvs')
  })

  it('원본 요청이 보이는 경우: 쿠키를 심고 캐시 헤더를 바꾼다', () => {
    const { handler } = load('viewer-response', { throws: true })
    const res = handler(responseEvent('/favicon.ico')) as any
    expect(res.headers['cache-control'].value).toBe('no-cache')
    expect(res.headers['x-canary-proto'].value).toBe('2')
    expect(res.cookies.__cv.value).toMatch(/^d[0-9a-f]{21}$/)
    expect(res.headers['x-canary-release']).toBeUndefined()
  })

  it('바뀐 요청이 보이는 경우: 릴리스·채널 헤더까지 붙인다', () => {
    const { handler } = load('viewer-response', { throws: true })
    const event = responseEvent('/releases/c3d4e5f/index.html')
    event.request.headers['x-canary-release'] = { value: 'c3d4e5f' }
    event.request.headers['x-canary-channel'] = { value: 'canary' }
    const res = handler(event) as any
    expect(res.headers['cache-control'].value).toBe('no-cache')
    expect(res.headers['x-canary-release'].value).toBe('c3d4e5f')
    expect(res.headers['server-timing'].value).toBe(
      'canary-channel;desc="canary", canary-release;desc="c3d4e5f"',
    )
    expect(res.cookies.__cv).toBeDefined()
  })

  it('G-13 대상으로 정해진 응답이면 Server-Timing에 canary-segment를 더한다', () => {
    const { handler } = load('viewer-response', { throws: true })
    const event = responseEvent('/releases/c3d4e5f/index.html')
    event.request.headers['x-canary-release'] = { value: 'c3d4e5f' }
    event.request.headers['x-canary-channel'] = { value: 'canary' }
    event.request.headers['x-canary-segment'] = { value: 'internal' }
    expect((handler(event) as any).headers['server-timing'].value).toContain('canary-segment;desc="internal"')
  })
  it('P-04 강제 지정이면 Server-Timing에 canary-pinned를 더한다', () => {
    const { handler } = load('viewer-response', { throws: true })
    const event = responseEvent('/releases/c3d4e5f/index.html')
    event.request.headers['x-canary-release'] = { value: 'c3d4e5f' }
    event.request.headers['x-canary-channel'] = { value: 'canary' }
    event.request.headers['x-canary-pinned'] = { value: '1' }
    expect((handler(event) as any).headers['server-timing'].value).toBe(
      'canary-channel;desc="canary", canary-release;desc="c3d4e5f", canary-pinned;desc="1"',
    )
  })

  it('자산 직접 요청은 캐시 헤더를 그대로 둔다', () => {
    const { handler } = load('viewer-response', { throws: true })
    const res = handler(responseEvent('/releases/c3d4e5f/assets/main.js')) as any
    expect(res.headers['cache-control'].value).toBe('public, max-age=31536000, immutable')
    expect(res.cookies.__cv).toBeUndefined()
  })

  it('요청과 응답 함수가 계산한 방문자 ID가 같다', async () => {
    const st = state({ weight: 50 })
    const reqFn = load('viewer-request', stored(st))
    const resFn = load('viewer-response', { throws: true })
    for (let i = 0; i < 50; i++) {
      const viewer = { ip: `198.51.100.${i}` }
      const first = (await reqFn.handler({ ...requestEvent('/'), viewer })) as any
      const res = resFn.handler({ ...responseEvent('/'), viewer }) as any
      const again = (await reqFn.handler({
        ...requestEvent('/', { cookies: { __cv: { value: res.cookies.__cv.value } } }),
        viewer: { ip: '192.0.2.99' }, // IP가 바뀌어도
      })) as any
      expect(again.uri).toBe(first.uri)
    }
  })
})

describe('주소 깊이와 실행량', () => {
  it('G-19 주소가 깊어져도 정규식 실행 횟수가 늘지 않는다 (구간마다 정규식을 돌려 100단계에서 503, 실측)', async () => {
    const deep = (n: number) => '/' + Array.from({ length: n }, () => 'a').join('/')
    const st = state({ weight: 10 })
    const shallow = await regexCount({}, st, requestEvent(deep(2)))
    const deeper = await regexCount({}, st, requestEvent(deep(70)))
    expect(deeper.count).toBe(shallow.count)
    expect(deeper.out.uri).toContain('/index.html')
  })
  it('G-20 상한을 넘는 깊이는 함수가 400으로 답한다', async () => {
    const st = state({ weight: 10 })
    const r = await regexCount({}, st, requestEvent('/' + 'a/'.repeat(500) + 'x'))
    expect(r.out.statusCode).toBe(400)
  })
})
