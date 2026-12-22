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

/** 2: KVS에 켜진 대상(g)·고정 대상(f), 함수 옵션에 segments */
export const PROTO = 2
/** KVS 읽기에 실패했을 때 쓰는 폴더. promote 때마다 stable 릴리스를 복사해 둔다 */
export const STABLE_MIRROR = '_stable'
export const PIN_QUERY = '__canary'
/** weight 1% = 버킷 100칸 */
export const BUCKETS = 10000

var ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
var VID_RE = /^[A-Za-z0-9_-]{8,64}$/
var SEG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/

export function isSegmentName(v: unknown): v is string {
  return typeof v === 'string' && SEG_RE.test(v)
}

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
  // 형식 버전(v)이 1보다 크면 이 함수보다 새 형식이라 뜻을 잘못 읽을 수 있다. 읽지 않고 stable 미러로 간다
  if (typeof r.v === 'number' && r.v > 1) return null
  if (!isReleaseId(r.s)) return null
  var canary = isReleaseId(r.c) && r.c !== r.s ? r.c : null
  var w = typeof r.w === 'number' && r.w >= 0 && r.w <= BUCKETS ? Math.floor(r.w) : 0
  var previews: string[] = []
  if (Array.isArray(r.p)) {
    for (var i = 0; i < r.p.length; i++) {
      if (isReleaseId(r.p[i])) previews.push(r.p[i])
    }
  }
  var segments: string[] = []
  if (Array.isArray(r.g)) {
    for (var j = 0; j < r.g.length; j++) {
      if (isSegmentName(r.g[j]) && segments.indexOf(r.g[j]) < 0) segments.push(r.g[j])
    }
  }
  var fixed: Record<string, string> = {}
  if (r.f && typeof r.f === 'object' && !Array.isArray(r.f)) {
    var f = r.f as Record<string, unknown>
    var names = Object.keys(f)
    for (var k = 0; k < names.length; k++) {
      var n = names[k] as string
      if (isSegmentName(n) && isReleaseId(f[n])) fixed[n] = f[n] as string
    }
  }
  return {
    stable: r.s,
    canary: canary,
    weight: canary ? w / 100 : 0,
    salt: typeof r.x === 'string' && r.x ? r.x : r.s,
    previews: previews,
    segments: segments,
    fixed: fixed,
  }
}

export function serializeState(state: ChannelState): string {
  var out: Record<string, unknown> = {
    v: 1,
    s: state.stable,
    c: state.canary,
    w: state.canary ? Math.round(state.weight * 100) : 0,
    x: state.salt,
    p: state.previews,
  }
  // 대상 지정을 쓰지 않으면 값 모양이 예전과 같다 (KVS 값 한도 1KB도 아낀다)
  if (state.segments && state.segments.length) out.g = state.segments
  if (state.fixed && Object.keys(state.fixed).length) out.f = state.fixed
  return JSON.stringify(out)
}

// ───────────────────────── IP 대역 ─────────────────────────

// IP 해석에는 정규식을 쓰지 않는다. CloudFront Functions는 요청 하나의 정규식 실행량에 한도가 있고
// (RangeError: Regex execute instruction limit exceeded, 실측), 대역 수십 개를 정규식으로 읽으면 그 한도에 닿는다

/** 0-9로만 된 1~max자 문자열이면 그 값, 아니면 -1 */
function digits(s: string, max: number): number {
  if (!s || s.length > max) return -1
  var n = 0
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i)
    if (c < 48 || c > 57) return -1
    n = n * 10 + (c - 48)
  }
  return n
}

/** 16진수 1~4자면 그 값, 아니면 -1 */
function hex4(s: string): number {
  if (!s || s.length > 4) return -1
  var n = 0
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i)
    var v = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1
    if (v < 0) return -1
    n = n * 16 + v
  }
  return n
}

/** IPv4 → 32비트 정수. 아니면 -1 */
function v4Int(s: string): number {
  var p = s.split('.')
  if (p.length !== 4) return -1
  var n = 0
  for (var i = 0; i < 4; i++) {
    var d = digits(p[i] as string, 3)
    if (d < 0 || d > 255) return -1
    n = n * 256 + d
  }
  return n
}

/** 방문자 IP. IPv4(IPv4 매핑 IPv6 포함)는 정수로, IPv6는 16비트 묶음으로 */
interface Visitor {
  v4: number
  v6: number[] | null
}

function visitorOf(ip: string): Visitor {
  if (typeof ip !== 'string' || !ip) return { v4: -1, v6: null }
  if (ip.indexOf(':') < 0) return { v4: v4Int(ip), v6: null }
  var lower = ip.toLowerCase()
  if (lower.indexOf('::ffff:') === 0 && lower.indexOf('.') > 0) return { v4: v4Int(lower.slice(7)), v6: null }
  return { v4: -1, v6: parseIp(ip) }
}

/**
 * IP → 16비트 묶음 8개. IPv4는 IPv4 매핑 IPv6(::ffff:a.b.c.d)로 바꾼다.
 * CloudFront가 넘기지 않는 형식(영역 표기 %eth0, IPv6 안의 a.b.c.d)은 받지 않는다 (코드 크기 한도)
 */
export function parseIp(ip: string): number[] | null {
  if (typeof ip !== 'string' || !ip) return null
  if (ip.indexOf(':') < 0) {
    var n = v4Int(ip)
    return n < 0 ? null : [0, 0, 0, 0, 0, 0xffff, Math.floor(n / 65536), n % 65536]
  }
  var halves = ip.split('::')
  if (halves.length > 2) return null
  var head = halves[0] ? (halves[0] as string).split(':') : []
  var tail = halves.length === 2 && halves[1] ? (halves[1] as string).split(':') : []
  var fill = 8 - head.length - tail.length
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null
  var groups = head.slice()
  for (var z = 0; z < fill; z++) groups.push('0')
  groups = groups.concat(tail)
  var out: number[] = []
  for (var g = 0; g < 8; g++) {
    var v = hex4(groups[g] as string)
    if (v < 0) return null
    out.push(v)
  }
  return out
}

interface Net {
  a: number[]
  bits: number
}

/** '203.0.113.0/24', '2001:db8::/32'. 형식이 틀리면 null */
export function parseCidr(cidr: string): Net | null {
  if (typeof cidr !== 'string') return null
  var slash = cidr.indexOf('/')
  var addr = parseIp(slash >= 0 ? cidr.slice(0, slash) : cidr)
  if (!addr) return null
  var v4 = cidr.indexOf(':') < 0
  var max = v4 ? 32 : 128
  var bits = max
  if (slash >= 0) {
    bits = digits(cidr.slice(slash + 1), 3)
    if (bits < 0 || bits > max) return null
  }
  return { a: addr, bits: v4 ? bits + 96 : bits }
}

function inNet(addr: number[], net: Net): boolean {
  var left = net.bits
  for (var i = 0; i < 8 && left > 0; i++) {
    var take = left >= 16 ? 16 : left
    var mask = (0xffff << (16 - take)) & 0xffff
    if (((addr[i] as number) & mask) !== ((net.a[i] as number) & mask)) return false
    left -= 16
  }
  return true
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

/**
 * glob 비교. `*`는 '/'를 뺀 아무 글자, `**`는 '/'를 포함한 아무 글자, 나머지는 그대로.
 * 정규식으로 바꾸지 않는다. 바꾸는 과정과 큰 정규식 실행이 요청마다 CloudFront의 정규식 실행량 한도를 먹는다 (실측)
 */
export function globMatch(p: string, s: string, pi?: number, si?: number): boolean {
  var i = pi || 0
  var j = si || 0
  while (i < p.length) {
    var c = p.charAt(i)
    if (c === '*') {
      var deep = p.charAt(i + 1) === '*'
      var next = i + (deep ? 2 : 1)
      if (next === p.length) return deep || s.indexOf('/', j) < 0
      for (var k = j; k <= s.length; k++) {
        if (globMatch(p, s, next, k)) return true
        if (!deep && s.charAt(k) === '/') return false
      }
      return false
    }
    if (j >= s.length || s.charAt(j) !== c) return false
    i++
    j++
  }
  return j === s.length
}

function matchAny(globs: string[], s: string): boolean {
  for (var i = 0; i < globs.length; i++) if (globMatch(globs[i] as string, s)) return true
  return false
}

interface CompiledSegment {
  /** 방문자 IP 종류에 맞는 것만 처음 쓸 때 만든다 */
  v4: number[][] | null
  v6: Net[] | null
  ips: string[]
  ua: RegExp | null
  header: { name: string; value: string } | null
  cookie: { name: string; value: string } | null
}

interface Compiled {
  /** 해석한 대상. null은 정의에 없음 */
  seg: Record<string, CompiledSegment | null>
}

/**
 * 대상 하나를 해석한다. 요청에서 실제로 검사하는 대상만 부른다.
 * CloudFront Functions는 요청마다 새로 시작하고 실행량 한도가 있어서(실측: 대상 10개를 모두 해석하면
 * RangeError: Instruction limit exceeded), 정의 전체를 미리 해석하지 않는다
 */
function compileSegment(opts: EdgeOptions, name: string): CompiledSegment | null {
  var d = opts.segments ? opts.segments[name] : undefined
  if (!d) return null
  var ua: RegExp | null = null
  if (d.userAgent) {
    try {
      ua = new RegExp(d.userAgent, 'i')
    } catch (e) {
      ua = null
    }
  }
  return {
    v4: null,
    v6: null,
    ips: d.ip || [],
    ua: ua,
    header: d.header && d.header.name ? { name: d.header.name.toLowerCase(), value: d.header.value } : null,
    cookie: d.cookie && d.cookie.name ? d.cookie : null,
  }
}

/** IPv4 대역 → [시작, 끝] (정수). IPv6 대역은 건너뛴다 */
function v4Ranges(ips: string[]): number[][] {
  var out: number[][] = []
  for (var i = 0; i < ips.length; i++) {
    var c = ips[i] as string
    if (c.indexOf(':') >= 0) continue
    var slash = c.indexOf('/')
    var base = v4Int(slash >= 0 ? c.slice(0, slash) : c)
    var bits = slash >= 0 ? digits(c.slice(slash + 1), 2) : 32
    if (base < 0 || bits < 0 || bits > 32) continue
    var size = Math.pow(2, 32 - bits)
    var start = base - (base % size)
    out.push([start, start + size - 1])
  }
  return out
}

function v6Nets(ips: string[]): Net[] {
  var out: Net[] = []
  for (var i = 0; i < ips.length; i++) {
    if ((ips[i] as string).indexOf(':') < 0) continue
    var n = parseCidr(ips[i] as string)
    if (n) out.push(n)
  }
  return out
}

/** glob 컴파일 결과를 옵션 객체에 붙여 둔다. 함수 인스턴스가 재사용되는 동안 한 번만 만든다 */
function compiled(opts: EdgeOptions): Compiled {
  var o = opts as EdgeOptions & { _c?: Compiled }
  if (!o._c) {
    o._c = { seg: {} }
  }
  return o._c
}

/** 주소를 '/'로 나눈 조각 수 상한. 실패 지점(400)의 1/4 아래로 둔다 */
export var MAX_URI_PARTS = 80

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
  // 구간이 많으면 아래 반복만으로 CloudFront 실행량 한도를 넘어 503이 난다 (실측: 200은 통과, 400은 실패).
  // 누구나 5xx를 만들 수 있으면 오류율 지표가 흔들리므로 먼저 400으로 거절한다
  if (segs.length > MAX_URI_PARTS) return null
  var out: string[] = []
  for (var i = 1; i < segs.length; i++) {
    var seg = segs[i] as string
    if (seg === '') continue
    if (seg === '.' || seg === '..') return null
    // 인코딩된 점 구간(%2e, .%2E, %2e%2e)은 6글자 이하다. 구간마다 정규식을 돌리면
    // 깊은 주소(100단계 안팎)에서 CloudFront 실행량 한도를 넘어 503이 난다 (실측)
    if (seg.length <= 6 && seg.indexOf('%') >= 0) {
      var plain = seg.toLowerCase().split('%2e').join('.')
      if (plain === '.' || plain === '..') return null
    }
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
  var isFile = lastSegment(uri).indexOf('.') >= 0 && !matchAny(opts.pagePatterns || [], uri)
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

/** 요청이 대상에 드는지. 조건 중 하나라도 맞으면 든다. addr는 요청마다 한 번만 계산해 넘긴다 */
function inSegment(name: string, input: RouteInput, addr: Visitor, opts: EdgeOptions): boolean {
  var cache = compiled(opts).seg
  if (!(name in cache)) cache[name] = compileSegment(opts, name)
  var s = cache[name]
  if (!s) return false
  if (s.ips.length) {
    if (addr.v4 >= 0) {
      if (!s.v4) s.v4 = v4Ranges(s.ips)
      for (var i = 0; i < s.v4.length; i++) {
        var r = s.v4[i] as number[]
        if (addr.v4 >= (r[0] as number) && addr.v4 <= (r[1] as number)) return true
      }
    } else if (addr.v6) {
      if (!s.v6) s.v6 = v6Nets(s.ips)
      for (var k = 0; k < s.v6.length; k++) if (inNet(addr.v6, s.v6[k] as Net)) return true
    }
  }
  if (s.ua && s.ua.test(input.userAgent || '')) return true
  if (s.header && input.headers && input.headers[s.header.name] === s.header.value) return true
  if (s.cookie && input.cookies[s.cookie.name] === s.cookie.value) return true
  return false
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
      segment: null,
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
  var segment: string | null = null
  // IP는 대상이 있을 때만 해석한다
  var addr: Visitor | undefined

  var pin = input.cookies[opts.cookie + '_pin']
  if (isAllowedPin(pin, state)) {
    // 1. 개인 고정이 가장 우선
    release = pin
    pinned = true
    channel = pin === state.stable ? 'stable' : pin === state.canary ? 'canary' : 'preview'
  } else {
    // 2. 고정 대상: 카나리와 상관없이 항상 그 릴리스
    var fixedMap = state.fixed || {}
    var fixedNames = Object.keys(fixedMap)
    for (var i = 0; i < fixedNames.length; i++) {
      var fname = fixedNames[i] as string
      if (addr === undefined) addr = visitorOf(input.ip)
      if (inSegment(fname, input, addr, opts)) {
        release = fixedMap[fname] as string
        segment = fname
        channel = release === state.stable ? 'stable' : release === state.canary ? 'canary' : 'fixed'
        break
      }
    }
    if (segment === null && state.canary) {
      // 3. 항상 stable인 경로·봇은 대상이어도 stable
      if (!matchAny(opts.alwaysStable || [], uri) && !isStableUserAgent(input.userAgent, opts)) {
        // 4. 켜진 대상은 비율과 상관없이 canary
        var active = state.segments || []
        for (var s = 0; s < active.length; s++) {
          var sname = active[s] as string
          if (addr === undefined) addr = visitorOf(input.ip)
          if (inSegment(sname, input, addr, opts)) {
            release = state.canary
            channel = 'canary'
            segment = sname
            break
          }
        }
        // 5. 버킷
        if (segment === null && state.weight > 0) {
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
    }
  }

  return {
    kind: 'rewrite',
    uri: rewriteUri(uri, release, opts),
    release: release,
    channel: channel,
    pinned: pinned,
    bucket: bucket,
    segment: segment,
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
    segment: input.segment && isSegmentName(input.segment) ? input.segment : null,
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
