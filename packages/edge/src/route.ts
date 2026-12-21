/**
 * 엣지 판단 로직. CloudFront를 모르는 순수 함수만 둔다.
 *
 * 이 파일은 컴파일된 뒤 그대로 CloudFront Function에 붙여 넣어진다(scripts/bundle.mjs).
 * 그래서 문법을 보수적으로 쓴다: 구조 분해, 전개 연산자, 옵셔널 체이닝, for-of, 클래스 금지.
 * (cloudfront-js-2.0 문서가 지원을 명시하지 않은 문법들이다)
 * import는 타입만 허용한다.
 */
import type {
  Channel,
  ChannelState,
  EdgeDeps,
  EdgeOptions,
  ResponseInput,
  ResponseResult,
  RouteInput,
  RouteResult,
} from './types.js'

export const PROTO = 1
/** KVS 읽기에 실패했을 때 쓰는 폴더. promote 때마다 stable 릴리스를 복사해 둔다 */
export const STABLE_MIRROR = '_stable'
export const PIN_QUERY = '__canary'
/** weight 1% = 버킷 100칸 */
export const BUCKETS = 10000

var ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
var VID_RE = /^[A-Za-z0-9_-]{8,64}$/

/** `?__canary=` 값으로 따로 쓰는 단어. 릴리스 ID로 쓸 수 없다 */
export const RESERVED_IDS = ['off', 'canary', 'stable']

export function isReleaseId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v) && RESERVED_IDS.indexOf(v) < 0
}

export function isVisitorId(v: unknown): v is string {
  return typeof v === 'string' && VID_RE.test(v)
}

// ───────────────────────── KVS 값 ─────────────────────────

/**
 * KVS 값(JSON) → ChannelState. 형식이 틀리면 null을 돌려주고, 호출자는 stable 미러로 간다.
 * weight가 이상하면 0으로 본다 (모르면 stable).
 */
export function parseState(raw: unknown): ChannelState | null {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch (e) {
      return null
    }
  }
  if (!raw || typeof raw !== 'object') return null
  var r = raw as Record<string, unknown>
  if (!isReleaseId(r.s)) return null
  var canary = isReleaseId(r.c) && r.c !== r.s ? r.c : null
  var w = typeof r.w === 'number' && r.w >= 0 && r.w <= BUCKETS ? Math.floor(r.w) : 0
  var previews: string[] = []
  if (Array.isArray(r.p)) {
    for (var i = 0; i < r.p.length; i++) {
      if (isReleaseId(r.p[i])) previews.push(r.p[i])
    }
  }
  return {
    stable: r.s,
    canary: canary,
    weight: canary ? w / 100 : 0,
    salt: typeof r.x === 'string' && r.x ? r.x : r.s,
    previews: previews,
  }
}

export function serializeState(state: ChannelState): string {
  return JSON.stringify({
    v: 1,
    s: state.stable,
    c: state.canary,
    w: state.canary ? Math.round(state.weight * 100) : 0,
    x: state.salt,
    p: state.previews,
  })
}

// ───────────────────────── 해시와 버킷 ─────────────────────────

/** FNV-1a 뒤에 murmur3 마무리 섞기. 비슷한 입력(연속 IP 등)도 고르게 퍼진다 */
export function hash32(str: string): number {
  var h = 0x811c9dc5
  for (var i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

/** 방문자 ID와 salt로 0~9999. `bucket < weight * 100`이면 canary */
export function bucketOf(visitorId: string, salt: string): number {
  return hash32(salt + ':' + visitorId) % BUCKETS
}

/**
 * 쿠키가 없는 방문자의 ID. IP·User-Agent·언어에서 **결정적으로** 만든다.
 * viewer-request와 viewer-response가 서로 값을 주고받지 않아도 같은 ID를 계산할 수 있고,
 * 첫 요청(쿠키 없음)과 다음 요청(쿠키 있음)의 버킷이 같아진다.
 * 설치별 비밀값을 섞어 쿠키 값에서 IP를 되짚을 수 없게 한다.
 */
export function deriveVisitorId(
  ip: string,
  userAgent: string,
  acceptLanguage: string,
  opts: EdgeOptions,
  deps: EdgeDeps,
): string {
  return 'd' + deps.sha256(opts.secret + '|' + ip + '|' + userAgent + '|' + acceptLanguage).slice(0, 21)
}

// ───────────────────────── 경로 ─────────────────────────

function globToRegExp(globs: string[]): RegExp | null {
  if (!globs || !globs.length) return null
  var parts: string[] = []
  for (var i = 0; i < globs.length; i++) {
    var g = (globs[i] as string).replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    g = g.replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')
    parts.push(g)
  }
  return new RegExp('^(?:' + parts.join('|') + ')$')
}

interface Compiled {
  page: RegExp | null
  stable: RegExp | null
}

/** glob 컴파일 결과를 옵션 객체에 붙여 둔다. 함수 인스턴스가 재사용되는 동안 한 번만 만든다 */
function compiled(opts: EdgeOptions): Compiled {
  var o = opts as EdgeOptions & { _c?: Compiled }
  if (!o._c) {
    o._c = { page: globToRegExp(opts.pagePatterns), stable: globToRegExp(opts.alwaysStable) }
  }
  return o._c
}

/**
 * 겹친 슬래시를 정리하고, 상위 폴더로 빠져나가려는 주소는 null(거절)을 돌려준다.
 * 인코딩은 풀지 않는다(S3 키와 그대로 대응해야 하므로). 인코딩된 슬래시·역슬래시·점 구간만 막는다.
 */
export function normalizeUri(uri: string): string | null {
  if (typeof uri !== 'string' || uri.charAt(0) !== '/') return null
  if (uri.indexOf('\\') >= 0) return null
  var lower = uri.toLowerCase()
  if (lower.indexOf('%2f') >= 0 || lower.indexOf('%5c') >= 0 || lower.indexOf('%00') >= 0) return null
  var segs = uri.split('/')
  var out: string[] = []
  for (var i = 1; i < segs.length; i++) {
    var seg = segs[i] as string
    if (seg === '') continue
    var plain = seg.toLowerCase().replace(/%2e/g, '.')
    if (plain === '.' || plain === '..') return null
    out.push(seg)
  }
  var res = '/' + out.join('/')
  if (out.length && uri.charAt(uri.length - 1) === '/') res += '/'
  return res
}

function lastSegment(uri: string): string {
  return uri.slice(uri.lastIndexOf('/') + 1)
}

/** 정규화된 주소 → 릴리스 폴더 안의 객체 주소 */
export function rewriteUri(uri: string, release: string, opts: EdgeOptions): string {
  var base = '/' + opts.prefix + '/' + release
  var c = compiled(opts)
  var isFile = lastSegment(uri).indexOf('.') >= 0 && !(c.page && c.page.test(uri))
  if (isFile) return base + uri
  if (opts.routing === 'spa') return base + '/index.html'
  var p = uri
  while (p.length > 1 && p.charAt(p.length - 1) === '/') p = p.slice(0, -1)
  if (p === '/') return base + '/index.html'
  return base + p + (opts.trailingSlash ? '/index.html' : '.html')
}

function isAllowedPin(id: string | undefined, state: ChannelState): id is string {
  if (!isReleaseId(id)) return false
  return id === state.stable || id === state.canary || state.previews.indexOf(id) >= 0
}

function isStableUserAgent(userAgent: string, opts: EdgeOptions): boolean {
  if (!opts.stableUserAgents.length) return false
  var ua = (userAgent || '').toLowerCase()
  for (var i = 0; i < opts.stableUserAgents.length; i++) {
    if (ua.indexOf(opts.stableUserAgents[i] as string) >= 0) return true
  }
  return false
}

// ───────────────────────── viewer-request ─────────────────────────

/**
 * 요청 → 어느 릴리스의 어느 주소.
 * `state`가 null이면(KVS 읽기 실패, 값 없음, 형식 오류) stable 미러 폴더로 보낸다.
 */
export function route(
  input: RouteInput,
  state: ChannelState | null,
  opts: EdgeOptions,
  deps: EdgeDeps,
): RouteResult {
  var uri = normalizeUri(input.uri)
  if (uri === null) return { kind: 'deny', status: 400 }

  // 검사는 인코딩을 푼 주소로 한다. S3는 키를 디코딩해 찾으므로 `index%2Ehtml`도 index.html을 돌려준다 (실측)
  var plain: string
  try {
    plain = decodeURIComponent(uri)
  } catch (e) {
    return { kind: 'deny', status: 400 }
  }

  var base = '/' + opts.prefix
  if (plain === base || plain.indexOf(base + '/') === 0) {
    // 진행 상태 파일은 밖에서 볼 수 없다
    if (plain.indexOf(base + '/_canary') === 0) return { kind: 'deny', status: 403 }
    // 릴리스 폴더 직접 요청은 자산만 통과시킨다.
    // HTML을 직접 열 수 있으면 보관 중인 옛 버전을 누구나 띄울 수 있다(강제 지정 허용 목록을 우회).
    var last = lastSegment(plain)
    if (plain === base || last === '' || last === '_release.json' || /\.html?$/i.test(last)) {
      return { kind: 'deny', status: 404 }
    }
    return { kind: 'pass', uri: uri }
  }

  if (!state) {
    return {
      kind: 'rewrite',
      uri: rewriteUri(uri, STABLE_MIRROR, opts),
      release: STABLE_MIRROR,
      channel: 'fallback',
      pinned: false,
      bucket: null,
    }
  }

  var q = input.pinQuery
  if (q === 'off') return { kind: 'redirect', pin: 'clear', uri: uri }
  // 이름 대신 역할로 고정한다. 앱 안 패널처럼 지금 canary의 ID를 모르는 쪽이 쓴다.
  // 쿠키에는 그 순간의 릴리스 ID가 들어가므로, 그 릴리스가 물러나면 고정도 저절로 풀린다
  if (q === 'canary' || q === 'stable') {
    var target = q === 'canary' ? state.canary : state.stable
    return target ? { kind: 'redirect', pin: target, uri: uri } : { kind: 'redirect', pin: 'clear', uri: uri }
  }
  if (isAllowedPin(q, state)) return { kind: 'redirect', pin: q, uri: uri }

  var release = state.stable
  var channel: Channel = 'stable'
  var pinned = false
  var bucket: number | null = null

  var pin = input.cookies[opts.cookie + '_pin']
  if (isAllowedPin(pin, state)) {
    release = pin
    pinned = true
    channel = pin === state.stable ? 'stable' : pin === state.canary ? 'canary' : 'preview'
  } else if (state.canary && state.weight > 0) {
    var c = compiled(opts)
    if (!(c.stable && c.stable.test(uri)) && !isStableUserAgent(input.userAgent, opts)) {
      var cookie = input.cookies[opts.cookie]
      var vid = isVisitorId(cookie)
        ? cookie
        : deriveVisitorId(input.ip, input.userAgent, input.acceptLanguage, opts, deps)
      bucket = bucketOf(vid, state.salt)
      if (bucket < Math.round(state.weight * 100)) {
        release = state.canary
        channel = 'canary'
      }
    }
  }

  return {
    kind: 'rewrite',
    uri: rewriteUri(uri, release, opts),
    release: release,
    channel: channel,
    pinned: pinned,
    bucket: bucket,
  }
}

/**
 * CloudFront의 querystring 객체에서 키 하나를 빼고 다시 문자열로 만든다.
 * 강제 지정 후 돌려보낼 주소에 쓴다.
 */
export function buildQuery(
  qs: Record<string, { value: string; multiValue?: { value: string }[] }> | undefined,
  omit: string,
): string {
  if (!qs) return ''
  var parts: string[] = []
  var keys = Object.keys(qs)
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i] as string
    if (k === omit) continue
    var item = qs[k] as { value: string; multiValue?: { value: string }[] }
    var values = item.multiValue && item.multiValue.length ? item.multiValue : [{ value: item.value }]
    for (var j = 0; j < values.length; j++) {
      var v = (values[j] as { value: string }).value
      parts.push(v === '' ? k : k + '=' + v)
    }
  }
  return parts.length ? '?' + parts.join('&') : ''
}

// ───────────────────────── viewer-response ─────────────────────────

/**
 * 응답에 붙일 것을 정한다.
 *
 * viewer-response가 보는 요청이 "원본"인지 "viewer-request가 바꾼 것"인지 AWS 문서에 명시가 없다.
 * 그래서 어느 쪽이어도 맞게 동작하도록 한다.
 * - 주소가 릴리스 폴더 밖이거나(원본이 보임) 릴리스 헤더가 있으면(바뀐 것이 보임) "엣지가 주소를 바꾼 응답"이다.
 * - 방문자 쿠키 값은 viewer-request와 같은 식으로 **다시 계산**한다. 전달받지 않는다.
 */
export function respond(input: ResponseInput, opts: EdgeOptions, deps: EdgeDeps): ResponseResult {
  var base = '/' + opts.prefix + '/'
  var rewritten = !!input.release || input.uri.indexOf(base) !== 0
  var out: ResponseResult = {
    rewritten: rewritten,
    cookie: null,
    cacheControl: null,
    release: input.release || null,
    channel: input.channel || null,
    pinned: input.pinned === '1',
  }
  if (!rewritten) return out

  // 보이는 주소(/products, /favicon.ico)에는 버전이 없다.
  // 브라우저가 오래 캐시하면 롤백·전환이 반영되지 않으므로 매번 엣지에 확인하게 한다.
  out.cacheControl = 'no-cache'

  if (!isVisitorId(input.cookies[opts.cookie])) {
    out.cookie = {
      name: opts.cookie,
      value: deriveVisitorId(input.ip, input.userAgent, input.acceptLanguage, opts, deps),
      attributes:
        'Path=/; Max-Age=' + opts.maxAgeDays * 86400 + '; Secure; HttpOnly; SameSite=Lax',
    }
  }
  return out
}
