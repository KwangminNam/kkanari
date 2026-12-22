import { describe, expect, it } from 'vitest'
import {
  MAX_URI_PARTS,
  parseState,
  normalizeUri,
  STABLE_MIRROR,
  bucketOf,
  buildQuery,
  deriveVisitorId,
  globMatch,
  isReleaseId,
  parseCidr,
  parseState,
  respond,
  route,
  serializeState,
} from '../src/route.js'
import type { ChannelState, RouteInput, RouteResult } from '../src/types.js'
import { deps, input, options, state } from './helpers.js'

/** 항상 stable이 나오는 상태 */
const idle = state({ canary: null, weight: 0 })

function rewritten(r: RouteResult) {
  if (r.kind !== 'rewrite') throw new Error(`rewrite가 아니다: ${JSON.stringify(r)}`)
  return r
}

describe('주소 변환 (R)', () => {
  const spa = options()
  const R = 'a1b2c3d'
  const go = (uri: string, opts = spa) => route(input(uri), idle, opts, deps)

  it('R-01 spa: / → index.html', () => {
    expect(rewritten(go('/')).uri).toBe(`/releases/${R}/index.html`)
  })
  it('R-02 spa: 깊은 경로 → index.html', () => {
    expect(rewritten(go('/products/12')).uri).toBe(`/releases/${R}/index.html`)
  })
  it('R-03 spa: 확장자 있는 파일은 릴리스 폴더의 같은 경로', () => {
    expect(rewritten(go('/favicon.ico')).uri).toBe(`/releases/${R}/favicon.ico`)
  })
  it('R-04 릴리스 폴더의 자산은 그대로 통과', () => {
    expect(go(`/releases/${R}/assets/main.x7.js`)).toEqual({
      kind: 'pass',
      uri: `/releases/${R}/assets/main.x7.js`,
    })
  })
  it('R-05 다른 릴리스의 자산도 통과 (열려 있던 탭의 옛 조각)', () => {
    expect(go('/releases/0ldre1ease/assets/a.js').kind).toBe('pass')
  })
  it('R-06 진행 상태 파일은 403', () => {
    expect(go('/releases/_canary/state.json')).toEqual({ kind: 'deny', status: 403 })
    expect(go('/releases/_canary')).toEqual({ kind: 'deny', status: 403 })
  })
  it('R-08 점이 든 페이지 경로: 기본은 파일, pagePatterns에 맞으면 페이지', () => {
    expect(rewritten(go('/user/john.doe')).uri).toBe(`/releases/${R}/user/john.doe`)
    const opts = options({ pagePatterns: ['/user/*'] })
    expect(rewritten(go('/user/john.doe', opts)).uri).toBe(`/releases/${R}/index.html`)
    // 한 구간만 맞춘다
    expect(rewritten(go('/user/a/b.png', opts)).uri).toBe(`/releases/${R}/user/a/b.png`)
  })
  it('R-09 끝 슬래시', () => {
    expect(rewritten(go('/products/')).uri).toBe(`/releases/${R}/index.html`)
  })
  it('R-10 겹친 슬래시는 정리하고, 상위 폴더로 나가는 주소는 거절', () => {
    expect(rewritten(go('//products')).uri).toBe(`/releases/${R}/index.html`)
    expect(rewritten(go('//a//logo.png')).uri).toBe(`/releases/${R}/a/logo.png`)
    for (const bad of ['/a/../b', '/%2e%2e/x', '/a/%2E%2e/b.js', '/./x', '/a%2f..%2fb', '/a\\..\\b', '/x%00.js']) {
      expect(go(bad), bad).toEqual({ kind: 'deny', status: 400 })
    }
    // 릴리스 폴더를 거쳐 다른 곳으로 나가는 것도 막는다
    expect(go(`/releases/${R}/../_canary/state.json`)).toEqual({ kind: 'deny', status: 400 })
  })
  it('퍼센트 인코딩으로 차단을 우회하지 못한다 (실측: S3는 디코딩한 키로 찾는다)', () => {
    for (const bad of [
      '/releases/0ldre1ease/index%2Ehtml',
      '/releases/0ldre1ease/index.%68tml',
      '/releases/0ldre1ease/index.%48TML',
      '/releases/0ldre1ease/%69ndex.html',
      `/releases/${R}/_release%2ejson`,
      '/releases/%5Fstable/index.html',
      '/%72eleases/0ldre1ease/index.html',
    ]) {
      expect(go(bad), bad).toEqual({ kind: 'deny', status: 404 })
    }
    for (const bad of ['/releases/_canar%79/state.json', '/releases/%5fcanary/state.json', '/releases/%5Fcanary']) {
      expect(go(bad), bad).toEqual({ kind: 'deny', status: 403 })
    }
    // 풀 수 없는 인코딩은 거절
    expect(go('/releases/x/%E0%A4%A')).toEqual({ kind: 'deny', status: 400 })
    expect(go('/%ZZ')).toEqual({ kind: 'deny', status: 400 })
    // 인코딩된 정상 자산(한글 파일명)은 원래 주소 그대로 통과
    expect(go(`/releases/${R}/img/%ED%95%9C%EA%B8%80.png`)).toEqual({ kind: 'pass', uri: `/releases/${R}/img/%ED%95%9C%EA%B8%80.png` })
  })
  it('R-11 /releases 자체와 비슷한 이름', () => {
    expect(rewritten(go('/releasesX')).uri).toBe(`/releases/${R}/index.html`)
    expect(go('/releases').kind).toBe('deny')
    expect(go('/releases/').kind).toBe('deny')
  })
  it('R-12~14 static 모드', () => {
    const st = options({ routing: 'static' })
    expect(rewritten(go('/', st)).uri).toBe(`/releases/${R}/index.html`)
    expect(rewritten(go('/products', st)).uri).toBe(`/releases/${R}/products.html`)
    expect(rewritten(go('/products/', st)).uri).toBe(`/releases/${R}/products.html`)
    expect(rewritten(go('/_next/static/a.js', st)).uri).toBe(`/releases/${R}/_next/static/a.js`)

    const ts = options({ routing: 'static', trailingSlash: true })
    expect(rewritten(go('/products/', ts)).uri).toBe(`/releases/${R}/products/index.html`)
    expect(rewritten(go('/products', ts)).uri).toBe(`/releases/${R}/products/index.html`)
    expect(rewritten(go('/', ts)).uri).toBe(`/releases/${R}/index.html`)
  })
  it('R-15 static: 없는 페이지도 릴리스 폴더 안의 주소가 된다 (404는 오리진이 낸다)', () => {
    const st = options({ routing: 'static' })
    expect(rewritten(go('/nope', st)).uri).toBe(`/releases/${R}/nope.html`)
  })
  it('R-16 인코딩된 한글·공백 경로는 인코딩을 유지', () => {
    expect(rewritten(go('/img/%ED%95%9C%EA%B8%80%20a.png')).uri).toBe(
      `/releases/${R}/img/%ED%95%9C%EA%B8%80%20a.png`,
    )
  })
  it('R-18 prefix 변경', () => {
    const opts = options({ prefix: 'web/releases' })
    expect(rewritten(go('/x', opts)).uri).toBe(`/web/releases/${R}/index.html`)
    expect(go(`/web/releases/${R}/assets/a.js`, opts).kind).toBe('pass')
    expect(go('/web/releases/_canary/state.json', opts)).toEqual({ kind: 'deny', status: 403 })
    // 기본 접두어는 이제 평범한 페이지 경로다
    expect(rewritten(go('/releases/x', opts)).uri).toBe(`/web/releases/${R}/index.html`)
  })
  it('릴리스 폴더의 HTML·메타데이터는 직접 열 수 없다 (옛 버전 강제 로드 방지)', () => {
    expect(go('/releases/0ldre1ease/index.html')).toEqual({ kind: 'deny', status: 404 })
    expect(go('/releases/0ldre1ease/about.HTM')).toEqual({ kind: 'deny', status: 404 })
    expect(go(`/releases/${R}/_release.json`)).toEqual({ kind: 'deny', status: 404 })
    expect(go(`/releases/${STABLE_MIRROR}/index.html`)).toEqual({ kind: 'deny', status: 404 })
  })
})

describe('버전 선택과 사용자 고정 (S)', () => {
  const opts = options()
  const pick = (st: ReturnType<typeof state>, patch = {}) =>
    rewritten(route(input('/', patch), st, opts, deps))

  /** 버킷이 정확히 n 미만/이상인 방문자 ID를 찾는다 */
  function vidWithBucket(pred: (b: number) => boolean, salt = 'c3d4e5f'): string {
    for (let i = 0; i < 100000; i++) {
      const vid = `visitor-${i}`
      if (pred(bucketOf(vid, salt))) return vid
    }
    throw new Error('못 찾음')
  }

  it('S-01 canary 없음 → 모두 stable', () => {
    for (let i = 0; i < 200; i++) {
      expect(pick(idle, { cookies: { __cv: `visitor-${i}` } }).release).toBe('a1b2c3d')
    }
  })
  it('S-02 weight 0 → 모두 stable', () => {
    for (let i = 0; i < 200; i++) {
      expect(pick(state({ weight: 0 }), { cookies: { __cv: `visitor-${i}` } }).channel).toBe('stable')
    }
  })
  it('S-03 weight 100 → 모두 canary', () => {
    for (let i = 0; i < 200; i++) {
      expect(pick(state({ weight: 100 }), { cookies: { __cv: `visitor-${i}` } }).release).toBe('c3d4e5f')
    }
  })
  it('S-04 같은 쿠키는 매번 같은 릴리스', () => {
    const first = pick(state(), { cookies: { __cv: 'k3f9x2aaaa' } }).release
    for (let i = 0; i < 100; i++) {
      expect(pick(state(), { cookies: { __cv: 'k3f9x2aaaa' }, ip: `10.0.0.${i}` }).release).toBe(first)
    }
  })
  it('S-05 weight를 올리면 canary 집합이 늘기만 한다', () => {
    const vids = Array.from({ length: 3000 }, (_, i) => `visitor-${i}`)
    let prev = new Set<string>()
    for (const weight of [5, 25, 50]) {
      const now = new Set(
        vids.filter((v) => pick(state({ weight }), { cookies: { __cv: v } }).channel === 'canary'),
      )
      for (const v of prev) expect(now.has(v)).toBe(true)
      expect(now.size).toBeGreaterThan(prev.size)
      prev = now
    }
  })
  it('S-06 weight를 내리면 낮은 버킷만 canary로 남는다', () => {
    const low = vidWithBucket((b) => b < 1000)
    const mid = vidWithBucket((b) => b >= 1000 && b < 5000)
    expect(pick(state({ weight: 50 }), { cookies: { __cv: mid } }).channel).toBe('canary')
    expect(pick(state({ weight: 10 }), { cookies: { __cv: mid } }).channel).toBe('stable')
    expect(pick(state({ weight: 10 }), { cookies: { __cv: low } }).channel).toBe('canary')
  })
  it('S-07 salt가 바뀌면 canary 집합이 새로 뽑힌다', () => {
    const vids = Array.from({ length: 20000 }, (_, i) => `visitor-${i}`)
    const a = new Set(vids.filter((v) => bucketOf(v, 'c3d4e5f') < 1000))
    const b = vids.filter((v) => bucketOf(v, 'e5f6a7b') < 1000)
    const overlap = b.filter((v) => a.has(v)).length / b.length
    // 독립이면 겹침은 약 10%
    expect(overlap).toBeGreaterThan(0.07)
    expect(overlap).toBeLessThan(0.13)
  })
  it('S-08 쿠키가 없으면 IP·UA에서 만든 ID로 정하고, 그 ID를 쿠키로 심는다', () => {
    const st = state({ weight: 50 })
    for (let i = 0; i < 300; i++) {
      const who = { ip: `198.51.100.${i % 250}`, userAgent: `UA-${i}` }
      const first = pick(st, who)
      expect(pick(st, who).release).toBe(first.release)

      const res = respond(
        { uri: '/', cookies: {}, acceptLanguage: 'ko-KR,ko;q=0.9', release: undefined, channel: undefined, ...who },
        opts,
        deps,
      )
      expect(res.cookie?.name).toBe('__cv')
      // 심어진 쿠키로 다시 와도 첫 요청과 같은 릴리스 (첫 방문 직후 버전이 뒤집히지 않는다)
      const second = pick(st, { ...who, cookies: { __cv: res.cookie!.value } })
      expect(second.release).toBe(first.release)
      expect(second.bucket).toBe(first.bucket)
    }
  })
  it('S-10 쿠키가 있으면 IP가 바뀌어도 유지', () => {
    const st = state({ weight: 50 })
    const a = pick(st, { cookies: { __cv: 'stickyvisitor1' }, ip: '1.1.1.1' })
    const b = pick(st, { cookies: { __cv: 'stickyvisitor1' }, ip: '2001:db8::1', userAgent: 'other' })
    expect(b.release).toBe(a.release)
  })
  it('S-11 비정상 쿠키 값은 무시하고 새로 만든다', () => {
    const st = state({ weight: 50 })
    const clean = pick(st)
    for (const bad of ['', 'short', 'x'.repeat(4096), 'a b c d e f g h', '<script>alert(1)</script>', '../../../etc']) {
      const r = pick(st, { cookies: { __cv: bad } })
      expect(r.bucket, bad).toBe(clean.bucket)
      const res = respond(
        { ...input('/'), cookies: { __cv: bad }, release: undefined, channel: undefined },
        opts,
        deps,
      )
      expect(res.cookie?.value).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    }
  })
  it('S-12 IPv6', () => {
    const st = state({ weight: 50 })
    const a = pick(st, { ip: '2001:db8:85a3::8a2e:370:7334' })
    expect(pick(st, { ip: '2001:db8:85a3::8a2e:370:7334' }).release).toBe(a.release)
  })
  it('S-13 ?__canary=<canary> → 쿠키를 심고 돌려보낸다. 이후 고정', () => {
    expect(route(input('/', { pinQuery: 'c3d4e5f' }), state({ weight: 0 }), opts, deps)).toEqual({
      kind: 'redirect',
      pin: 'c3d4e5f',
      uri: '/',
    })
    const r = pick(state({ weight: 0 }), { cookies: { __cv_pin: 'c3d4e5f' } })
    expect(r).toMatchObject({ release: 'c3d4e5f', channel: 'canary', pinned: true })
  })
  it('S-14 ?__canary=<stable> → stable 고정', () => {
    expect(route(input('/', { pinQuery: 'a1b2c3d' }), state(), opts, deps)).toEqual({
      kind: 'redirect',
      pin: 'a1b2c3d',
      uri: '/',
    })
    const r = pick(state({ weight: 100 }), { cookies: { __cv_pin: 'a1b2c3d' } })
    expect(r).toMatchObject({ release: 'a1b2c3d', channel: 'stable', pinned: true })
  })
  it('S-15 허용 목록 밖의 옛 릴리스는 무시', () => {
    expect(route(input('/', { pinQuery: '0ldre1ease' }), idle, opts, deps).kind).toBe('rewrite')
    expect(pick(idle, { cookies: { __cv_pin: '0ldre1ease' } })).toMatchObject({
      release: 'a1b2c3d',
      pinned: false,
    })
  })
  it('S-16 이상한 강제 지정 값은 무시', () => {
    for (const bad of ['../../etc', '<script>', 'A1B2C3D', 'x'.repeat(100), '_stable', '']) {
      const r = route(input('/', { pinQuery: bad }), state({ weight: 0 }), opts, deps)
      expect(r, bad).toMatchObject({ kind: 'rewrite', release: 'a1b2c3d' })
    }
  })
  it('S-17 ?__canary=off → 고정 해제', () => {
    expect(route(input('/x', { pinQuery: 'off' }), state(), opts, deps)).toEqual({
      kind: 'redirect',
      pin: 'clear',
      uri: '/x',
    })
  })
  it('P-01 ?__canary=canary·stable → 그 순간의 릴리스 ID로 고정한다 (앱 안 패널용)', () => {
    expect(route(input('/a', { pinQuery: 'canary' }), state({ weight: 5 }), opts, deps)).toEqual({
      kind: 'redirect',
      pin: 'c3d4e5f',
      uri: '/a',
    })
    expect(route(input('/a', { pinQuery: 'stable' }), state({ weight: 5 }), opts, deps)).toEqual({
      kind: 'redirect',
      pin: 'a1b2c3d',
      uri: '/a',
    })
  })
  it('P-02 canary가 없을 때 ?__canary=canary는 고정을 푼다', () => {
    expect(route(input('/', { pinQuery: 'canary' }), idle, opts, deps)).toEqual({ kind: 'redirect', pin: 'clear', uri: '/' })
  })
  it('P-03 canary·stable·off는 릴리스 ID가 될 수 없다', () => {
    for (const word of ['canary', 'stable', 'off']) expect(isReleaseId(word), word).toBe(false)
    expect(isReleaseId('canary-2')).toBe(true)
    // 쿠키에 역할 이름이 들어 있어도 고정으로 보지 않는다
    expect(pick(state({ weight: 0 }), { cookies: { __cv_pin: 'canary' } })).toMatchObject({ pinned: false })
  })
  it('S-18 고정해 둔 canary가 롤백되면 고정이 풀린다', () => {
    expect(pick(idle, { cookies: { __cv_pin: 'c3d4e5f' } })).toMatchObject({
      release: 'a1b2c3d',
      pinned: false,
    })
  })
  it('S-19 검색 봇은 항상 stable', () => {
    const st = state({ weight: 100 })
    expect(
      pick(st, { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }).channel,
    ).toBe('stable')
    expect(pick(st, { userAgent: 'Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)' }).channel).toBe('stable')
    for (const ua of [
      'Mozilla/5.0 (compatible; Daumoa/4.0; +https://tistory.com)',
      'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
      'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'TelegramBot (like TwitterBot)',
    ]) expect(pick(st, { userAgent: ua }).channel, ua).toBe('stable')
  })
  it('S-19b 다음 앱 안 브라우저(DaumApps)는 봇이 아니다 (목록의 daum에 걸려 카나리를 못 받았다)', () => {
    const st = state({ weight: 100 })
    const ua = 'Mozilla/5.0 (Linux; Android 14; SM-S921N) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.0.0 Mobile Safari/537.36 DaumApps/7.30.0 DaumDevice/mobile'
    expect(pick(st, { userAgent: ua }).channel).toBe('canary')
  })
  it('S-20 stableUserAgents를 비우면 봇도 분배 대상', () => {
    const r = rewritten(
      route(input('/', { userAgent: 'Googlebot/2.1' }), state({ weight: 100 }), options({ stableUserAgents: [] }), deps),
    )
    expect(r.channel).toBe('canary')
  })
  it('미리 보기 목록에 있는 릴리스는 강제 지정할 수 있다', () => {
    const st = state({ canary: null, weight: 0, previews: ['pr-123'] })
    expect(route(input('/', { pinQuery: 'pr-123' }), st, opts, deps)).toEqual({ kind: 'redirect', pin: 'pr-123', uri: '/' })
    expect(pick(st, { cookies: { __cv_pin: 'pr-123' } })).toMatchObject({
      release: 'pr-123',
      channel: 'preview',
      pinned: true,
    })
  })
  it('alwaysStable 경로는 weight 100이어도 stable에서 준다', () => {
    const st = state({ weight: 100 })
    const at = (uri: string) => rewritten(route(input(uri), st, opts, deps))
    expect(at('/robots.txt')).toMatchObject({ channel: 'stable', uri: '/releases/a1b2c3d/robots.txt' })
    expect(at('/sitemap-1.xml').channel).toBe('stable')
    expect(at('/.well-known/apple-app-site-association').channel).toBe('stable')
    expect(at('/logo.png').channel).toBe('canary')
  })
  it('소수 비율: 0.5%는 버킷 50칸', () => {
    const inside = vidWithBucket((b) => b < 50)
    const outside = vidWithBucket((b) => b >= 50 && b < 100)
    expect(pick(state({ weight: 0.5 }), { cookies: { __cv: inside } }).channel).toBe('canary')
    expect(pick(state({ weight: 0.5 }), { cookies: { __cv: outside } }).channel).toBe('stable')
  })
})

describe('실패 시 stable (F)', () => {
  const opts = options()
  it('F-01·F-02 상태를 못 읽으면 stable 미러 폴더', () => {
    expect(route(input('/products'), null, opts, deps)).toMatchObject({
      kind: 'rewrite',
      uri: `/releases/${STABLE_MIRROR}/index.html`,
      channel: 'fallback',
    })
    // 이때도 자산 통과와 차단 규칙은 같다
    expect(route(input('/releases/a1b2c3d/a.js'), null, opts, deps).kind).toBe('pass')
    expect(route(input('/releases/_canary/state.json'), null, opts, deps).kind).toBe('deny')
    // 강제 지정은 무시
    expect(route(input('/', { pinQuery: 'c3d4e5f' }), null, opts, deps).kind).toBe('rewrite')
  })
  it('F-02 KVS 값 형식이 틀리면 null', () => {
    for (const bad of [null, undefined, '', 'abc', '{', 42, [], {}, { s: '' }, { s: 'BAD ID' }, { s: '_stable' }]) {
      expect(parseState(bad), JSON.stringify(bad)).toBeNull()
    }
  })
  it('F-03 weight가 이상하면 0으로 본다', () => {
    for (const w of ['abc', '', null, -1, 10001, NaN, {}]) {
      expect(parseState({ s: 'a1b2c3d', c: 'c3d4e5f', w, x: 'c3d4e5f' })?.weight, String(w)).toBe(0)
    }
  })
  it('canary가 stable과 같거나 형식이 틀리면 없는 것으로 본다', () => {
    expect(parseState({ s: 'a1b2c3d', c: 'a1b2c3d', w: 5000 })).toMatchObject({ canary: null, weight: 0 })
    expect(parseState({ s: 'a1b2c3d', c: 'none', w: 5000 })?.canary).toBe('none') // 형식상 유효한 ID
    expect(parseState({ s: 'a1b2c3d', c: '../x', w: 5000 })).toMatchObject({ canary: null, weight: 0 })
  })
  it('직렬화와 파싱은 서로 되돌린다', () => {
    const st = state({ weight: 12.5, previews: ['pr-1', 'pr-2'] })
    expect(parseState(serializeState(st))).toEqual(st)
    expect(parseState(JSON.parse(serializeState(st)))).toEqual(st)
    expect(parseState(serializeState(idle))).toEqual(idle)
  })
})

describe('viewer-response', () => {
  const opts = options()
  const base = { ...input('/'), release: undefined, channel: undefined }

  it('엣지가 주소를 바꾼 응답은 브라우저가 매번 확인하게 한다 (원본 요청이 보이는 경우)', () => {
    for (const uri of ['/', '/products/12', '/favicon.ico', '/logo.png']) {
      expect(respond({ ...base, uri }, opts, deps).cacheControl, uri).toBe('no-cache')
    }
  })
  it('같은 판단이 바뀐 요청이 보이는 경우에도 성립한다', () => {
    const r = respond(
      { ...base, uri: '/releases/c3d4e5f/index.html', release: 'c3d4e5f', channel: 'canary' },
      opts,
      deps,
    )
    expect(r).toMatchObject({ rewritten: true, cacheControl: 'no-cache', release: 'c3d4e5f', channel: 'canary' })
    expect(r.cookie).not.toBeNull()
  })
  it('릴리스 폴더의 자산을 직접 요청한 응답은 건드리지 않는다', () => {
    const r = respond({ ...base, uri: '/releases/c3d4e5f/assets/main.js' }, opts, deps)
    expect(r).toEqual({ rewritten: false, cookie: null, cacheControl: null, release: null, channel: null, pinned: false, segment: null })
  })
  it('P-04 강제 지정으로 나간 응답인지 알려 준다', () => {
    const hit = { ...base, uri: '/releases/c3d4e5f/index.html', release: 'c3d4e5f', channel: 'canary' }
    expect(respond({ ...hit, pinned: '1' }, opts, deps).pinned).toBe(true)
    expect(respond(hit, opts, deps).pinned).toBe(false)
  })
  it('Sec-11 쿠키 속성', () => {
    const r = respond(base, opts, deps)
    expect(r.cookie?.attributes).toBe('Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax')
  })
  it('쿠키가 이미 있으면 다시 심지 않는다', () => {
    expect(respond({ ...base, cookies: { __cv: 'existing-visitor' } }, opts, deps).cookie).toBeNull()
  })
  it('Sec-04 쿠키 값에 요청 값이 그대로 실리지 않고, 비밀값 없이는 재현되지 않는다', () => {
    const who = ['203.0.113.7', 'UA<script>', 'ko'] as const
    const a = deriveVisitorId(...who, opts, deps)
    const b = deriveVisitorId(...who, options({ secret: 'another' }), deps)
    expect(a).toMatch(/^d[0-9a-f]{21}$/)
    expect(a).not.toBe(b)
    expect(a).not.toContain('203')
  })
})

describe('buildQuery', () => {
  it('R-07 __canary만 빼고 나머지 쿼리는 보존', () => {
    expect(
      buildQuery(
        { sort: { value: 'price' }, __canary: { value: 'c3d4e5f' }, page: { value: '2' } },
        '__canary',
      ),
    ).toBe('?sort=price&page=2')
  })
  it('값 없는 키, 여러 값, 빈 쿼리', () => {
    expect(buildQuery({ flag: { value: '' } }, '__canary')).toBe('?flag')
    expect(buildQuery({ a: { value: '1', multiValue: [{ value: '1' }, { value: '2' }] } }, 'x')).toBe('?a=1&a=2')
    expect(buildQuery({ __canary: { value: 'off' } }, '__canary')).toBe('')
    expect(buildQuery(undefined, '__canary')).toBe('')
  })
})

describe('대상 지정 (G)', () => {
  const opts = options({
    segments: {
      internal: { ip: ['203.0.113.0/24', '2001:db8:aa::/48'] },
      'app-old': { userAgent: 'MyApp/[0-5]\\.' },
      qa: { header: { name: 'X-QA', value: 'yes' }, cookie: { name: 'qa', value: '1' } },
    },
  })
  const office = { ip: '203.0.113.50' }
  const outside = { ip: '198.51.100.9', cookies: { __cv: 'visitor-0001' } }
  const go = (st: ChannelState, patch: Partial<RouteInput>) => rewritten(route(input('/', patch), st, opts, deps))

  it('G-01 켜진 대상은 비율 0이어도 canary', () => {
    const st = state({ weight: 0, segments: ['internal'] })
    expect(go(st, office)).toMatchObject({ release: 'c3d4e5f', channel: 'canary', segment: 'internal', bucket: null })
    expect(go(st, outside)).toMatchObject({ release: 'a1b2c3d', channel: 'stable', segment: null })
  })
  it('G-02 켜진 대상 밖은 지금처럼 버킷으로 나눈다', () => {
    const st = state({ weight: 100, segments: ['internal'] })
    expect(go(st, outside)).toMatchObject({ channel: 'canary', segment: null })
    expect(go(st, outside).bucket).not.toBeNull()
  })
  it('G-03 canary가 없으면 켜진 대상은 의미가 없다', () => {
    expect(go(state({ canary: null, weight: 0, segments: ['internal'] }), office)).toMatchObject({ channel: 'stable', segment: null })
  })
  it('G-04 IPv4 CIDR 경계. IPv6 방문자는 IP 조건에 들지 않는다', () => {
    const st = state({ weight: 0, segments: ['internal'] })
    for (const [ip, hit] of [
      ['203.0.113.0', true],
      ['203.0.113.255', true],
      ['203.0.114.0', false],
      ['203.0.112.255', false],
      ['::ffff:203.0.113.7', true],
      ['::FFFF:203.0.113.7', true],
      ['::ffff:203.0.114.7', false],
      ['2001:db8:aa:1::5', false],
      ['::1', false],
      ['::ffff:cb00:7107', false],
      ['not-an-ip', false],
      ['', false],
    ] as const) {
      expect(go(st, { ip }).segment, ip).toBe(hit ? 'internal' : null)
    }
  })
  it('G-05 User-Agent 정규식, 헤더, 쿠키 조건 (하나만 맞아도 된다)', () => {
    const st = state({ weight: 0, segments: ['app-old', 'qa'] })
    expect(go(st, { ...outside, userAgent: 'MyApp/5.2 (iOS)' }).segment).toBe('app-old')
    expect(go(st, { ...outside, userAgent: 'MyApp/6.0 (iOS)' }).segment).toBeNull()
    expect(go(st, { ...outside, headers: { 'x-qa': 'yes' } }).segment).toBe('qa')
    expect(go(st, { ...outside, headers: { 'x-qa': 'no' } }).segment).toBeNull()
    expect(go(st, { ...outside, cookies: { qa: '1' } }).segment).toBe('qa')
  })
  it('G-06 고정 대상은 카나리와 상관없이 그 릴리스. 켜진 대상보다 먼저', () => {
    const st = state({ weight: 50, segments: ['app-old'], fixed: { 'app-old': '0ldre1ease' } })
    expect(go(st, { ...outside, userAgent: 'MyApp/5.2' })).toMatchObject({
      release: '0ldre1ease',
      channel: 'fixed',
      segment: 'app-old',
      uri: '/releases/0ldre1ease/index.html',
    })
    expect(go(state({ canary: null, weight: 0, fixed: { 'app-old': 'a1b2c3d' } }), { userAgent: 'MyApp/5.2' })).toMatchObject({
      channel: 'stable',
      segment: 'app-old',
    })
  })
  it('G-07 개인 고정이 가장 먼저다', () => {
    const st = state({ weight: 0, segments: ['internal'], fixed: { internal: '0ldre1ease' } })
    expect(go(st, { ...office, cookies: { __cv_pin: 'a1b2c3d' } })).toMatchObject({ release: 'a1b2c3d', pinned: true, segment: null })
  })
  it('G-08 항상 stable인 경로·봇은 켜진 대상이어도 stable', () => {
    const st = state({ weight: 0, segments: ['internal'] })
    expect(rewritten(route(input('/robots.txt', office), st, opts, deps)).channel).toBe('stable')
    expect(go(st, { ...office, userAgent: 'Googlebot/2.1' }).channel).toBe('stable')
  })
  it('G-09 정의에 없는 대상 이름이 KVS에 있으면 무시한다', () => {
    expect(go(state({ weight: 0, segments: ['ghost'], fixed: { ghost: '0ldre1ease' } }), office)).toMatchObject({ channel: 'stable' })
  })
  it('G-10 KVS 값: 대상이 없으면 예전 모양 그대로, 있으면 g·f', () => {
    expect(JSON.parse(serializeState(state()))).not.toHaveProperty('g')
    const st = state({ segments: ['internal'], fixed: { 'app-old': '0ldre1ease' } })
    const raw = JSON.parse(serializeState(st))
    expect(raw).toMatchObject({ g: ['internal'], f: { 'app-old': '0ldre1ease' } })
    expect(parseState(raw)).toEqual(st)
    // 이상한 값은 버린다
    expect(parseState({ ...raw, g: ['../x', 'ok', 'ok'], f: { 'Bad Name': 'a1b2c3d', good: '<x>' } })).toMatchObject({ segments: ['ok'], fixed: {} })
  })
  it('G-11 parseCidr는 IPv4 대역을 [시작, 끝]으로 읽고, IPv6와 틀린 형식은 거절한다', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual([10 * 2 ** 24, 11 * 2 ** 24 - 1])
    expect(parseCidr('203.0.113.77/24')).toEqual(parseCidr('203.0.113.0/24'))
    expect(parseCidr('1.2.3.4')).toEqual([0x01020304, 0x01020304])
    expect(parseCidr('0.0.0.0/0')).toEqual([0, 2 ** 32 - 1])
    expect(parseCidr('255.255.255.255/32')).toEqual([2 ** 32 - 1, 2 ** 32 - 1])
    for (const bad of ['10.0.0.0/33', '10.0.0.0/', '10.0.0.0/8/8', '1.2.3', '1.2.3.256', '1.2.3.4.5', ' 1.2.3.4', '1.2.3.x/8', '', '2001:db8::/32', '::1', '::ffff:1.2.3.4']) {
      expect(parseCidr(bad), bad).toBeNull()
    }
  })
  it('G-12 응답 헤더로 대상 이름을 알려 준다', () => {
    const r = respond({ ...input('/'), uri: '/releases/c3d4e5f/index.html', release: 'c3d4e5f', channel: 'canary', segment: 'internal' }, opts, deps)
    expect(r.segment).toBe('internal')
  })
})

describe('glob 비교 (정규식 없이)', () => {
  it('* 는 / 를 넘지 않고, ** 는 넘는다. 나머지 글자는 그대로', () => {
    const cases: [string, string, boolean][] = [
      ['/robots.txt', '/robots.txt', true],
      ['/robots.txt', '/robotsxtxt', false],
      ['/sitemap*.xml', '/sitemap-1.xml', true],
      ['/sitemap*.xml', '/sitemap/1.xml', false],
      ['/.well-known/**', '/.well-known/a/b/c', true],
      ['/.well-known/**', '/.well-known/', true],
      ['/.well-known/**', '/.well-knownx', false],
      ['/user/*', '/user/12', true],
      ['/user/*', '/user/12/edit', false],
      ['/@*', '/@kwangmin', true],
      ['/a?b', '/a?b', true],
      ['/a?b', '/axb', false],
      ['/a(b)', '/a(b)', true],
      ['/**/x', '/x', false],
      ['/**/x', '/a/b/x', true],
      ['*', '', true],
    ]
    for (const [p, s, want] of cases) expect(globMatch(p, s), `${p} ~ ${s}`).toBe(want)
  })
})


describe('깊은 주소와 상태 버전 (실제 CloudFront에서 찾은 것)', () => {
  it('U-01 조각이 상한을 넘는 주소는 거절한다 (깊은 주소가 실행량 한도를 넘어 503이 났다, 실측)', () => {
    const deep = (n: number) => '/' + Array.from({ length: n }, () => 'a').join('/')
    expect(normalizeUri(deep(MAX_URI_PARTS - 1))).not.toBeNull()
    expect(normalizeUri(deep(MAX_URI_PARTS))).toBeNull()
    expect(normalizeUri(deep(3000))).toBeNull()
    expect(normalizeUri('/' + '/'.repeat(4000) + 'x')).toBeNull()
    expect(route(input({ uri: deep(500) }), state(), options(), deps).kind).toBe('deny')
    // 길기만 하고 얕은 주소는 통과한다
    expect(normalizeUri('/' + 'a'.repeat(6000))).toBe('/' + 'a'.repeat(6000))
  })
  it('U-02 인코딩된 점 구간은 모든 조합을 막는다 (정규식 없이)', () => {
    const dots = ['.', '..', '%2e', '%2E', '%2e%2e', '%2E%2e', '.%2e', '%2e.', '.%2E', '%2E.']
    for (const d of dots) {
      expect(normalizeUri(`/a/${d}/b`), d).toBeNull()
      expect(normalizeUri(`/${d}`), d).toBeNull()
    }
    // 점 구간이 아닌 것은 그대로
    for (const ok of ['...', '.a', 'a.', '%2e%2e%2e', '%2ea', '.well-known', '%20']) {
      expect(normalizeUri(`/a/${ok}/b`), ok).toBe(`/a/${ok}/b`)
    }
  })
  it('U-03 형식 버전이 더 높은 상태는 읽지 않는다 (stable 미러로 간다)', () => {
    expect(parseState({ v: 1, s: 'aaa1111' })).not.toBeNull()
    expect(parseState({ s: 'aaa1111' })).not.toBeNull()
    expect(parseState({ v: 2, s: 'aaa1111', c: 'bbb2222', w: 10000 })).toBeNull()
    expect(parseState('{"v":99,"s":"aaa1111","c":"bbb2222","w":10000}')).toBeNull()
  })
})
