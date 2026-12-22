import { describe, expect, it } from 'vitest'
import {
  MAX_URI_PARTS,
  buildQuery,
  bucketOf,
  deriveVisitorId,
  globMatch,
  isReleaseId,
  parseCidr,
  parseState,
  respond,
  route,
  serializeState,
  statusBody,
  toolPath,
} from '../src/route.js'
import type { ChannelState, RouteInput, RouteResult } from '../src/types.js'
import { NOW, deps, input, options, state } from './helpers.js'

const opts = options()
const CANARY = 'c3d4e5f'
const PASS = { kind: 'pass', active: false, root: false, pinned: false }

function go(st: ChannelState | null, uri: string, patch: Partial<RouteInput> = {}, o = opts): RouteResult {
  return route(input(uri, patch), st, o, deps)
}
function rewritten(r: RouteResult) {
  if (r.kind !== 'rewrite') throw new Error(`rewrite가 아니다: ${JSON.stringify(r)}`)
  return r
}
/** 비율 100%: 화면 요청은 모두 canary */
const all = state({ weight: 100 })
const none = state({ canary: null, weight: 0, salt: '' })

describe('카나리가 없으면 붙이기 전과 같다 (N)', () => {
  const uris = [
    '/', '/products', '/products/1?x', '/assets/app-111.js', '/favicon.ico', '/robots.txt', '/.well-known/apple-app-site-association',
    '/product/AB%2F12', '/callback/https%3A%2F%2Fx.com', '/a/../b', '/a//b', '/%E0%A4%A', '/a%00b', '/user/john.doe', '//evil.com/',
    '/' + Array.from({ length: 500 }, () => 'a').join('/'), '/' + 'a'.repeat(6000), '/releases/abc/index.html', '/releases',
  ]
  it('N-01 KVS를 못 읽으면(null) 어떤 주소든 그대로 통과한다', () => {
    for (const uri of uris) expect(go(null, uri), uri).toEqual(PASS)
  })
  it('N-02 카나리가 없으면 어떤 주소든 그대로 통과한다. 쿠키·헤더도 심지 않는다', () => {
    for (const uri of uris) expect(go(none, uri), uri).toEqual(PASS)
    for (const uri of uris) expect(go(none, uri, { cookies: { __cv: 'visitor-00000001', __cv_pin: 'root' } }), uri).toEqual(PASS)
  })
  it('N-03 봇, 사내 IP, 어떤 헤더가 와도 같다', () => {
    const o = options({ segments: { internal: { ip: ['203.0.113.0/24'] } } })
    expect(go(none, '/', { userAgent: 'Googlebot/2.1' }, o)).toEqual(PASS)
    expect(go(none, '/', { ip: '203.0.113.7' }, o)).toEqual(PASS)
    // 켜진 대상이 값에 남아 있어도 카나리가 없으면 무시한다
    expect(go(state({ canary: null, weight: 0, segments: ['internal'] }), '/', { ip: '203.0.113.7' }, o)).toEqual(PASS)
  })
  it('N-04 응답 함수도 내부 헤더가 없으면 손대지 않는다', () => {
    const r = respond({ cookies: {}, ip: '1.2.3.4', userAgent: 'x', acceptLanguage: 'ko', release: undefined, channel: undefined }, opts, deps)
    expect(r).toMatchObject({ touched: false, cookie: null, cacheControl: null, release: null, channel: null })
  })
})

describe('화면만 카나리로, 파일은 주소 그대로 (R)', () => {
  it('R-01 canary 방문자의 화면 요청은 릴리스의 index.html로 간다', () => {
    for (const uri of ['/', '/products', '/products/123', '/a/b/c/', '/product/AB%2F12']) {
      expect(rewritten(go(all, uri)), uri).toMatchObject({ uri: `/_kk/${CANARY}/index.html`, release: CANARY, channel: 'canary', pinned: false })
    }
  })
  it('R-02 파일 요청은 canary 방문자여도 주소를 바꾸지 않는다 (카나리 전에 연 탭의 /assets/cart-111.js가 깨지지 않게)', () => {
    for (const uri of ['/assets/cart-111.js', '/favicon.ico', '/logo.png', '/fonts/a.woff2', '/manifest.webmanifest']) {
      expect(go(all, uri), uri).toEqual({ kind: 'pass', active: true, root: false, pinned: false })
    }
  })
  it('R-03 카나리 빌드의 자산(/_kk/<id>/assets/…)은 그대로 통과한다', () => {
    expect(go(all, `/_kk/${CANARY}/assets/app-222.js`)).toEqual(PASS)
    expect(go(null, `/_kk/${CANARY}/assets/app-222.js`)).toEqual(PASS)
    // 롤백된 뒤에도 열린 탭이 조각을 받는다
    expect(go(none, `/_kk/${CANARY}/assets/lazy-333.js`)).toEqual(PASS)
  })
  it('R-04 canary가 아닌 방문자의 화면은 루트 그대로. 카나리 중이라는 표시만 붙는다', () => {
    const st = state({ weight: 0 })
    expect(go(st, '/products')).toEqual({ kind: 'pass', active: true, root: true, pinned: false })
  })
  it('R-05 pagePatterns에 맞으면 점이 있어도 화면이다', () => {
    const o = options({ pagePatterns: ['/user/*'] })
    expect(rewritten(go(all, '/user/john.doe', {}, o)).uri).toBe(`/_kk/${CANARY}/index.html`)
    expect(go(all, '/user/john.doe').kind).toBe('pass')
  })
  it('R-06 항상 루트인 경로는 100%여도 루트', () => {
    for (const uri of ['/robots.txt', '/sitemap.xml', '/sitemap-1.xml', '/.well-known/apple-app-site-association', '/.well-known/assetlinks.json']) {
      expect(go(all, uri), uri).toEqual({ kind: 'pass', active: true, root: false, pinned: false })
    }
  })
  it('R-07 검색 봇은 100%여도 루트. 다음 앱 안 브라우저는 봇이 아니다', () => {
    for (const ua of ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0 (compatible; Yeti/1.1)', 'Mozilla/5.0 (compatible; Daumoa/4.0)', 'TelegramBot (like TwitterBot)']) {
      expect(go(all, '/', { userAgent: ua }), ua).toMatchObject({ kind: 'pass', root: true })
    }
    expect(go(all, '/', { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/124 Mobile Safari/537.36 DaumApps/7.30.0' }).kind).toBe('rewrite')
    expect(go(all, '/', { userAgent: 'Googlebot/2.1' }, options({ stableUserAgents: [] })).kind).toBe('rewrite')
  })
})

describe('비율과 방문자 (W)', () => {
  it('W-01 0%면 아무도, 100%면 모두', () => {
    for (let i = 0; i < 200; i++) {
      const cookies = { __cv: `visitor-${String(i).padStart(8, '0')}` }
      expect(go(state({ weight: 0 }), '/', { cookies }).kind).toBe('pass')
      expect(go(all, '/', { cookies }).kind).toBe('rewrite')
    }
  })
  it('W-02 같은 쿠키는 같은 결과, 비율을 올려도 이미 canary인 사람은 유지된다', () => {
    for (let i = 0; i < 300; i++) {
      const cookies = { __cv: `visitor-${String(i).padStart(8, '0')}` }
      const at5 = go(state({ weight: 5 }), '/', { cookies }).kind
      expect(go(state({ weight: 5 }), '/x', { cookies }).kind).toBe(at5)
      if (at5 === 'rewrite') expect(go(state({ weight: 25 }), '/', { cookies }).kind).toBe('rewrite')
    }
  })
  it('W-03 쿠키가 없으면 IP·UA·언어로 만든 ID를 쓰고, 응답 함수가 심는 쿠키와 같은 버킷이다', () => {
    const st = state({ weight: 50 })
    for (let i = 0; i < 200; i++) {
      const who = { ip: `198.51.100.${i}`, userAgent: `UA/${i}`, acceptLanguage: 'ko' }
      const first = go(st, '/', who)
      const planted = respond({ cookies: {}, ...who, active: '1', root: '1', release: undefined, channel: undefined }, opts, deps).cookie!
      expect(planted.value).toBe(deriveVisitorId(who.ip, who.userAgent, who.acceptLanguage, opts, deps))
      expect(go(st, '/', { ...who, cookies: { __cv: planted.value } }).kind, String(i)).toBe(first.kind)
    }
  })
  it('W-04 salt가 바뀌면 다른 사람들이 뽑힌다', () => {
    let moved = 0
    for (let i = 0; i < 400; i++) {
      const id = `visitor-${String(i).padStart(8, '0')}`
      if (bucketOf(id, 'salt-a') < 2500 !== bucketOf(id, 'salt-b') < 2500) moved++
    }
    expect(moved).toBeGreaterThan(80)
  })
  it('W-05 형식이 틀린 방문자 쿠키는 믿지 않고 다시 만든다', () => {
    const r = respond({ cookies: { __cv: '<script>' }, ip: '1.2.3.4', userAgent: 'x', acceptLanguage: 'ko', active: '1', release: undefined, channel: undefined }, opts, deps)
    expect(r.cookie?.value).toMatch(/^d[0-9a-f]{21}$/)
    expect(r.cookie?.attributes).toBe('Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax')
  })
})

describe('유효 시간 (E)', () => {
  it('E-01 만료 전에는 카나리가 나간다', () => {
    expect(go(state({ weight: 100, expires: NOW + 1 }), '/').kind).toBe('rewrite')
  })
  it('E-02 만료 시각이 되면 카나리가 없는 것과 같다 (자동 진행이 죽어도 저절로 꺼진다)', () => {
    for (const expires of [NOW, NOW - 1, NOW - 86400]) {
      const st = state({ weight: 100, expires, segments: ['internal'] })
      const o = options({ segments: { internal: { ip: ['203.0.113.0/24'] } } })
      expect(go(st, '/', {}, o), String(expires)).toEqual(PASS)
      expect(go(st, '/assets/a.js', {}, o)).toEqual(PASS)
      expect(go(st, '/', { cookies: { __cv_pin: 'root' } }, o)).toEqual(PASS)
    }
  })
  it('E-03 만료된 카나리는 링크로도 열 수 없고, 고정해 둔 사람에게는 끝났다는 표시가 간다', () => {
    const st = state({ weight: 100, expires: NOW - 1 })
    expect(go(st, '/', { pinQuery: CANARY })).toEqual({ kind: 'redirect', pin: 'missing', uri: '/' })
    expect(go(st, '/', { pinQuery: 'canary' })).toEqual({ kind: 'redirect', pin: 'missing', uri: '/' })
    expect(go(st, '/p', { cookies: { __cv_pin: CANARY } })).toEqual({ kind: 'redirect', pin: 'missing', uri: '/p' })
  })
  it('E-04 미리 보기와 고정 대상은 만료와 상관없다', () => {
    const o = options({ segments: { 'app-old': { userAgent: 'MyApp/[0-5]\\.' } } })
    const st = state({ weight: 100, expires: NOW - 1, previews: ['f0f0f0f'], fixed: { 'app-old': '9f8e7d6' } })
    expect(rewritten(go(st, '/', { cookies: { __cv_pin: 'f0f0f0f' } }, o))).toMatchObject({ release: 'f0f0f0f', channel: 'preview', pinned: true })
    expect(rewritten(go(st, '/', { userAgent: 'MyApp/5.1' }, o))).toMatchObject({ release: '9f8e7d6', channel: 'fixed', segment: 'app-old' })
  })
  it('E-05 유효 시간을 끈 값(e: null)은 만료되지 않는다', () => {
    expect(go(state({ weight: 100, expires: null }), '/', { now: NOW + 10 * 365 * 86400 }).kind).toBe('rewrite')
  })
})

describe('강제 지정 (P)', () => {
  const st = state({ weight: 0, previews: ['f0f0f0f'] })
  it('P-01 ?__canary=canary·<id>는 그 버전에, stable은 루트에 고정한다', () => {
    expect(go(st, '/p', { pinQuery: 'canary' })).toEqual({ kind: 'redirect', pin: CANARY, uri: '/p' })
    expect(go(st, '/p', { pinQuery: CANARY })).toEqual({ kind: 'redirect', pin: CANARY, uri: '/p' })
    expect(go(st, '/p', { pinQuery: 'f0f0f0f' })).toEqual({ kind: 'redirect', pin: 'f0f0f0f', uri: '/p' })
    expect(go(st, '/p', { pinQuery: 'stable' })).toEqual({ kind: 'redirect', pin: 'root', uri: '/p' })
    expect(go(st, '/p', { pinQuery: 'off' })).toEqual({ kind: 'redirect', pin: 'clear', uri: '/p' })
  })
  it('P-02 없는 버전이면 "없음" 표시를 심는다. 값은 응답에 반사하지 않는다', () => {
    for (const q of ['zzz9999', '../../etc', '<script>', '', 'root', 'ROOT', CANARY.toUpperCase()]) {
      expect(go(st, '/p', { pinQuery: q }), q).toEqual({ kind: 'redirect', pin: 'missing', uri: '/p' })
    }
    expect(go(none, '/p', { pinQuery: 'canary' })).toEqual({ kind: 'redirect', pin: 'missing', uri: '/p' })
  })
  it('P-03 돌려보내는 주소는 다른 도메인이 될 수 없다', () => {
    for (const uri of ['//evil.com/', '///evil.com', '//evil.com/%2F..']) {
      const r = go(st, uri, { pinQuery: 'off' })
      expect(r.kind).toBe('redirect')
      if (r.kind === 'redirect') expect(r.uri.startsWith('//'), uri).toBe(false)
    }
  })
  it('P-04 고정 쿠키: 카나리·미리 보기는 그 버전, root는 루트', () => {
    expect(rewritten(go(st, '/x', { cookies: { __cv_pin: CANARY } }))).toMatchObject({ release: CANARY, channel: 'canary', pinned: true })
    expect(rewritten(go(st, '/x', { cookies: { __cv_pin: 'f0f0f0f' } }))).toMatchObject({ release: 'f0f0f0f', channel: 'preview', pinned: true })
    // 100%여도 루트에 고정한 사람은 루트를 본다
    expect(go(all, '/x', { cookies: { __cv_pin: 'root' } })).toEqual({ kind: 'pass', active: true, root: true, pinned: true })
  })
  it('P-05 고정한 버전이 끝났으면 말없이 루트를 주지 않고 표시를 남긴다. 고정 쿠키가 있는 사람에게만', () => {
    expect(go(st, '/x', { cookies: { __cv_pin: 'gone123' } })).toEqual({ kind: 'redirect', pin: 'missing', uri: '/x' })
    expect(go(none, '/x', { cookies: { __cv_pin: CANARY } })).toEqual({ kind: 'redirect', pin: 'missing', uri: '/x' })
    // 표시 쿠키(-)와 이상한 값은 무시한다. 다시 돌려보내지 않는다
    for (const pin of ['-', '', '<x>', '../a']) expect(go(st, '/x', { cookies: { __cv_pin: pin } }).kind, pin).toBe('pass')
    // 파일 요청에는 하지 않는다
    expect(go(none, '/assets/a.js', { cookies: { __cv_pin: CANARY } })).toEqual(PASS)
  })
  it('P-06 추첨으로 정해진 사람에게는 고정 표시를 붙이지 않는다 (붙이면 일반 방문자에게 패널이 뜬다)', () => {
    expect(rewritten(go(all, '/')).pinned).toBe(false)
    expect(go(state({ weight: 0 }), '/')).toMatchObject({ pinned: false })
  })
  it('P-07 예약어는 릴리스 ID가 될 수 없다', () => {
    for (const id of ['off', 'canary', 'stable', 'root']) expect(isReleaseId(id), id).toBe(false)
    expect(isReleaseId('a1b2c3d')).toBe(true)
  })
  it('P-08 buildQuery는 __canary만 빼고 나머지를 순서대로 남긴다', () => {
    expect(buildQuery({ a: { value: '1' }, __canary: { value: 'off' }, b: { value: '' }, c: { value: 'x', multiValue: [{ value: 'x' }, { value: 'y' }] } }, '__canary')).toBe('?a=1&b&c=x&c=y')
    expect(buildQuery({ __canary: { value: 'off' } }, '__canary')).toBe('')
    expect(buildQuery(undefined, '__canary')).toBe('')
  })
})

describe('대상 지정 (G)', () => {
  const o = options({
    segments: {
      internal: { ip: ['203.0.113.0/24'] },
      qa: { header: { name: 'X-QA', value: 'yes' }, cookie: { name: 'qa', value: '1' } },
      'app-old': { userAgent: 'MyApp/[0-5]\\.' },
    },
  })
  const outside = { ip: '198.51.100.9' }
  it('G-01 켜진 대상은 비율 0에서도 canary, 꺼진 대상은 아니다', () => {
    const st = state({ weight: 0, segments: ['internal'] })
    expect(rewritten(go(st, '/', { ip: '203.0.113.7' }, o))).toMatchObject({ release: CANARY, channel: 'canary', segment: 'internal', bucket: null })
    expect(go(st, '/', outside, o).kind).toBe('pass')
    expect(go(st, '/', { ...outside, headers: { 'x-qa': 'yes' } }, o).kind).toBe('pass')
  })
  it('G-02 IPv4 CIDR 경계. IPv6 방문자는 IP 조건에 들지 않는다', () => {
    const st = state({ weight: 0, segments: ['internal'] })
    for (const [ip, hit] of [
      ['203.0.113.0', true], ['203.0.113.255', true], ['203.0.114.0', false], ['203.0.112.255', false],
      ['::ffff:203.0.113.7', true], ['::FFFF:203.0.113.7', true], ['2001:db8:aa:1::5', false], ['::1', false], ['not-an-ip', false], ['', false],
    ] as const) {
      expect(go(st, '/', { ip }, o).kind, ip).toBe(hit ? 'rewrite' : 'pass')
    }
  })
  it('G-03 User-Agent 정규식, 헤더, 쿠키 조건 (하나만 맞아도 된다)', () => {
    const st = state({ weight: 0, segments: ['app-old', 'qa'] })
    expect(rewritten(go(st, '/', { ...outside, userAgent: 'MyApp/5.2 (iOS)' }, o)).segment).toBe('app-old')
    expect(go(st, '/', { ...outside, userAgent: 'MyApp/6.0 (iOS)' }, o).kind).toBe('pass')
    expect(rewritten(go(st, '/', { ...outside, headers: { 'x-qa': 'yes' } }, o)).segment).toBe('qa')
    expect(go(st, '/', { ...outside, headers: { 'x-qa': 'no' } }, o).kind).toBe('pass')
    expect(rewritten(go(st, '/', { ...outside, cookies: { qa: '1' } }, o)).segment).toBe('qa')
  })
  it('G-04 순서: 개인 고정 > 고정 대상 > 봇 > 켜진 대상', () => {
    const st = state({ weight: 0, segments: ['internal'], fixed: { 'app-old': '9f8e7d6' } })
    const me = { ip: '203.0.113.7', userAgent: 'MyApp/5.1' }
    expect(go(st, '/', { ...me, cookies: { __cv_pin: 'root' } }, o)).toMatchObject({ kind: 'pass', root: true, pinned: true })
    expect(rewritten(go(st, '/', me, o))).toMatchObject({ release: '9f8e7d6', channel: 'fixed', segment: 'app-old' })
    expect(go(st, '/', { ip: '203.0.113.7', userAgent: 'Googlebot/2.1' }, o)).toMatchObject({ kind: 'pass', root: true })
  })
  it('G-05 고정 대상은 카나리가 없어도 그 릴리스를 받는다. 다른 방문자는 건드리지 않는다', () => {
    const st = state({ canary: null, weight: 0, fixed: { 'app-old': '9f8e7d6' } })
    expect(rewritten(go(st, '/', { userAgent: 'MyApp/5.1' }, o))).toMatchObject({ uri: '/_kk/9f8e7d6/index.html', channel: 'fixed' })
    expect(go(st, '/', { userAgent: 'MyApp/6.0' }, o)).toEqual(PASS)
    expect(go(st, '/assets/a.js', { userAgent: 'MyApp/5.1' }, o)).toEqual(PASS)
  })
  it('G-06 정의에 없는 대상 이름이 값에 있어도 죽지 않는다', () => {
    const st = state({ weight: 0, segments: ['ghost'], fixed: { ghost2: '9f8e7d6' } })
    expect(go(st, '/', {}, o)).toMatchObject({ kind: 'pass', root: true })
  })
  it('G-07 틀린 정규식은 맞지 않는 것으로 본다', () => {
    const bad = options({ segments: { x: { userAgent: '([' } } })
    expect(go(state({ weight: 0, segments: ['x'] }), '/', {}, bad).kind).toBe('pass')
  })
  it('G-08 parseCidr는 IPv4 대역을 [시작, 끝]으로 읽고, IPv6와 틀린 형식은 거절한다', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual([10 * 2 ** 24, 11 * 2 ** 24 - 1])
    expect(parseCidr('203.0.113.77/24')).toEqual(parseCidr('203.0.113.0/24'))
    expect(parseCidr('0.0.0.0/0')).toEqual([0, 2 ** 32 - 1])
    for (const bad of ['10.0.0.0/33', '10.0.0.0/', '1.2.3', '1.2.3.256', ' 1.2.3.4', '', '2001:db8::/32', '::ffff:1.2.3.4']) expect(parseCidr(bad), bad).toBeNull()
  })
})

describe('도구 폴더 (T)', () => {
  it('T-01 진행 기록은 403, 폴더·HTML·릴리스 정보는 404, 자산은 통과', () => {
    for (const uri of ['/_kk/_canary/owner.json', '/_kk/_canary/history/x.json', '/_kk/_canary', '/_kk/_canary/']) expect(go(all, uri), uri).toEqual({ kind: 'deny', status: 403 })
    for (const uri of ['/_kk', '/_kk/', `/_kk/${CANARY}/`, `/_kk/${CANARY}/index.html`, `/_kk/${CANARY}/INDEX.HTML`, `/_kk/${CANARY}/a/b.htm`, `/_kk/${CANARY}/_release.json`]) {
      expect(go(all, uri), uri).toEqual({ kind: 'deny', status: 404 })
      expect(go(null, uri), uri).toEqual({ kind: 'deny', status: 404 })
    }
    expect(go(all, `/_kk/${CANARY}/assets/a.js`)).toEqual(PASS)
  })
  it('T-02 인코딩·점·겹친 슬래시로 돌아 들어오는 주소는 400', () => {
    const tricks = [
      '/_kk/%5Fcanary/owner.json', '/%5Fkk/_canary/owner.json', '/_kk%2F_canary%2Fowner.json', `/_kk/${CANARY}/index%2Ehtml`, `/_kk/${CANARY}/index.%68tml`,
      '/a/../_kk/_canary/owner.json', '/_kk/./_canary/owner.json', '/_kk//_canary/owner.json', '//_kk/_canary/owner.json', '/a/%2e%2e/_kk/_canary/owner.json',
      `/_kk/x/../${CANARY}/index.html`, '/_kk/%255Fcanary/owner.json', `/_kk/${CANARY}/%5Frelease.json`,
    ]
    for (const uri of tricks) {
      expect(go(all, uri), uri).toEqual({ kind: 'deny', status: 400 })
      expect(go(null, uri), uri).toEqual({ kind: 'deny', status: 400 })
    }
  })
  it('T-03 폴더 이름이 주소 중간이나 다른 이름의 일부면 폴더 밖이다', () => {
    for (const uri of ['/a/_kk/x', '/_kkx/y', '/x_kk', '/blog/_kk/_canary/owner.json']) expect(toolPath(uri, '_kk'), uri).toBe(false)
    expect(toolPath('/_kk/a/b.js', '_kk')).toBe('/_kk/a/b.js')
    expect(toolPath('/_kk/../a', '_kk')).toBe(false)
  })
  it('T-04 폴더로 들어오는 깊은 주소는 거절한다. 폴더 밖의 깊은 주소는 그대로 둔다 (실측: 400단계에서 503)', () => {
    const deep = (n: number) => Array.from({ length: n }, () => 'a').join('/')
    expect(toolPath('/_kk/' + deep(MAX_URI_PARTS), '_kk')).toBeNull()
    expect(toolPath('/' + deep(3000), '_kk')).toBe(false)
    expect(toolPath('/' + '/'.repeat(4000) + 'x', '_kk')).toBe(false)
  })
  it('T-05 폴더 이름을 바꾸면 그 이름만 지킨다', () => {
    const o = options({ prefix: 'releases' })
    expect(go(all, '/releases/_canary/owner.json', {}, o)).toEqual({ kind: 'deny', status: 403 })
    expect(rewritten(go(all, '/', {}, o)).uri).toBe(`/releases/${CANARY}/index.html`)
    // 기본 이름(_kk)이라서 /releases 화면이 있는 앱이 붙이기만 해도 깨지는 일이 없다
    expect(rewritten(go(all, '/releases')).uri).toBe(`/_kk/${CANARY}/index.html`)
    expect(go(none, '/releases')).toEqual(PASS)
  })
  it('T-06 _canary/now는 일곱 칸만 돌려준다. salt·미리 보기·앱 이름은 없다', () => {
    const o = options({ id: 'ab12cd34' })
    const st = state({ weight: 5, expires: NOW + 600, segments: ['qa'], fixed: { old: '9f8e7d6' }, previews: ['f0f0f0f'], salt: 'secret-salt', app: 'shop' })
    const r = go(st, '/_kk/_canary/now', {}, o)
    expect(r.kind).toBe('status')
    if (r.kind === 'status') {
      expect(JSON.parse(r.body)).toEqual({ c: CANARY, w: 500, e: NOW + 600, g: ['qa'], f: { old: '9f8e7d6' }, h: 'ab12cd34', r: 1 })
      expect(r.body).not.toContain('secret-salt')
      expect(r.body).not.toContain('f0f0f0f')
      expect(r.body).not.toContain('shop')
    }
    expect(statusBody(none, o)).toBe('{"c":null,"w":0,"e":null,"g":[],"f":{},"h":"ab12cd34","r":1}')
    // 만료된 카나리도 그대로 적는다. 그래야 자동 진행이 보고 정리한다
    expect(JSON.parse(statusBody(state({ expires: NOW - 1 }), o)).c).toBe(CANARY)
    // KVS를 못 읽었으면 null
    expect(go(null, '/_kk/_canary/now', {}, o)).toEqual({ kind: 'status', body: 'null' })
    // 끄면 다른 진행 기록처럼 403
    expect(go(st, '/_kk/_canary/now', {}, options({ now: false }))).toEqual({ kind: 'deny', status: 403 })
  })
})

describe('KVS 값 (V)', () => {
  it('V-01 쓰고 읽으면 같다', () => {
    for (const st of [
      state(),
      none,
      state({ weight: 0.5, expires: NOW + 1800, segments: ['qa'], fixed: { old: '9f8e7d6' }, previews: ['f0f0f0f'], rev: 42 }),
    ]) expect(parseState(serializeState(st))).toEqual(st)
    expect(JSON.parse(serializeState(state({ weight: 5 })))).toEqual({ v: 2, c: CANARY, w: 500, x: CANARY, p: [], e: null, a: 'shop', r: 1 })
  })
  it('V-02 읽을 수 없는 값은 통째로 버린다 (반쯤 읽고 카나리를 내보내지 않는다)', () => {
    const good = { v: 2, c: CANARY, w: 500, x: 's', p: [], e: null, a: 'shop', r: 1 }
    expect(parseState(good)).not.toBeNull()
    const bad: unknown[] = [
      null, 'not json {{{', 42, [], {},
      { ...good, v: 1 }, { ...good, v: 3 }, { ...good, v: '2' },
      (({ e, ...rest }) => rest)(good), { ...good, e: 'soon' }, { ...good, e: 0 }, { ...good, e: -5 },
      { ...good, c: 'UPPER' }, { ...good, c: 'root' }, { ...good, c: '' }, { ...good, c: 5 },
      // 옛 형식
      { v: 1, s: 'a1b2c3d', c: CANARY, w: 10000, x: 's', p: [] },
    ]
    for (const b of bad) expect(parseState(b), JSON.stringify(b)).toBeNull()
  })
  it('V-03 비율·목록의 타입이 틀리면 그 칸만 안전한 값으로 본다', () => {
    const st = parseState({ v: 2, c: CANARY, w: '50', x: 5, p: 'x', e: null, g: 'oops', f: [1, 2] })!
    expect(st).toMatchObject({ canary: CANARY, weight: 0, salt: '', previews: [], segments: [], fixed: {}, app: '', rev: 0 })
    expect(parseState({ v: 2, c: CANARY, w: 10001, x: 's', p: [], e: null })!.weight).toBe(0)
    expect(parseState({ v: 2, c: null, w: 5000, x: 's', p: [], e: null })!.weight).toBe(0)
  })
})

describe('응답 (S)', () => {
  const who = { cookies: {}, ip: '1.2.3.4', userAgent: 'x', acceptLanguage: 'ko' }
  it('S-01 카나리 화면: 헤더, 쿠키, no-cache', () => {
    const r = respond({ ...who, release: CANARY, channel: 'canary', segment: 'internal' }, opts, deps)
    expect(r).toMatchObject({ touched: true, release: CANARY, channel: 'canary', cacheControl: 'no-cache', segment: 'internal', pinned: false })
    expect(r.cookie?.name).toBe('__cv')
  })
  it('S-02 카나리 중의 루트 화면: release는 root, 캐시 헤더는 그대로', () => {
    const r = respond({ ...who, active: '1', root: '1', release: undefined, channel: undefined }, opts, deps)
    expect(r).toMatchObject({ touched: true, release: 'root', channel: 'stable', cacheControl: null, pinned: false })
    expect(respond({ ...who, active: '1', root: '1', pinned: '1', release: undefined, channel: undefined }, opts, deps).pinned).toBe(true)
  })
  it('S-03 카나리 중의 파일 요청: 쿠키만 심는다 (깊은 주소로 들어온 방문자도 쿠키를 받는다)', () => {
    const r = respond({ ...who, active: '1', release: undefined, channel: undefined }, opts, deps)
    expect(r).toMatchObject({ touched: true, release: null, channel: null, cacheControl: null })
    expect(r.cookie).not.toBeNull()
    expect(respond({ ...who, cookies: { __cv: 'visitor-00000001' }, active: '1', release: undefined, channel: undefined }, opts, deps).cookie).toBeNull()
  })
  it('S-04 이상한 대상 이름은 응답에 넣지 않는다', () => {
    expect(respond({ ...who, release: CANARY, channel: 'canary', segment: '"><script>' }, opts, deps).segment).toBeNull()
  })
})

describe('glob 비교 (정규식 없이)', () => {
  it('* 는 / 를 넘지 않고, ** 는 넘는다. 나머지 글자는 그대로', () => {
    const cases: [string, string, boolean][] = [
      ['/robots.txt', '/robots.txt', true], ['/robots.txt', '/robotsxtxt', false], ['/sitemap*.xml', '/sitemap-1.xml', true], ['/sitemap*.xml', '/a/sitemap.xml', false],
      ['/.well-known/**', '/.well-known/a/b', true], ['/.well-known/**', '/.well-known', false], ['/user/*', '/user/a.b', true], ['/user/*', '/user/a/b', false],
      ['/**/x.js', '/a/b/x.js', true], ['/a/*/c', '/a/b/c', true], ['/a/*/c', '/a/b/d/c', false], ['/a(b)+', '/a(b)+', true], ['*', '', true],
    ]
    for (const [p, s, want] of cases) expect(globMatch(p, s), `${p} ~ ${s}`).toBe(want)
  })
})
