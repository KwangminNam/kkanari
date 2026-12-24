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

/** 3: 버킷 루트가 기본이고 카나리만 도구 폴더에서 나간다. KVS 값 v2(만료 시각, 앱 이름, 쓰기 번호) */
export const PROTO = 3
/** 루트(사내 배포)에 고정했을 때 고정 쿠키에 넣는 값 */
export const ROOT_PIN = 'root'
/** "연 버전이 지금은 없다"는 표시. 고정 쿠키에 60초 동안 넣고, 앱 안 패널이 읽고 지운다 */
export const MISSING_PIN = '-'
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
export const RESERVED_IDS = ['off', 'canary', 'stable', 'root']

export function isReleaseId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v) && RESERVED_IDS.indexOf(v) < 0
}

export function isVisitorId(v: unknown): v is string {
  return typeof v === 'string' && VID_RE.test(v)
}

// ───────────────────────── KVS 값 ─────────────────────────

/**
 * KVS 값(JSON) → ChannelState. 읽을 수 없으면 null이고, 호출자는 모든 요청을 루트로 그대로 보낸다.
 * 형식 버전이 다르거나 만료 칸(e)이 없으면 값 전체를 버린다. 반쯤 읽고 카나리를 내보내는 것보다 안 내보내는 쪽이 안전하다.
 * weight가 이상하면 0으로 본다.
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
  if (r.v !== 2) return null
  if (r.e !== null && !(typeof r.e === 'number' && r.e > 0)) return null
  if (r.c !== null && !isReleaseId(r.c)) return null
  var canary = r.c as string | null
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
    canary: canary,
    weight: canary ? w / 100 : 0,
    salt: typeof r.x === 'string' ? r.x : '',
    previews: previews,
    segments: segments,
    fixed: fixed,
    expires: r.e as number | null,
    app: typeof r.a === 'string' ? r.a : '',
    rev: typeof r.r === 'number' ? r.r : 0,
  }
}

export function serializeState(state: ChannelState): string {
  var out: Record<string, unknown> = {
    v: 2,
    c: state.canary,
    w: state.canary ? Math.round(state.weight * 100) : 0,
    x: state.salt,
    p: state.previews,
    e: state.expires,
  }
  // 대상 지정을 쓰지 않으면 칸을 뺀다 (KVS 값 한도 1KB)
  if (state.segments && state.segments.length) out.g = state.segments
  if (state.fixed && Object.keys(state.fixed).length) out.f = state.fixed
  out.a = state.app
  out.r = state.rev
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

/**
 * 방문자 IP → 32비트 정수. IPv4와 IPv4 매핑 IPv6(::ffff:a.b.c.d)만 읽는다. 그 밖(IPv6)은 -1.
 * 대상 지정의 IP 조건은 IPv4만 받는다. IPv6 해석은 함수 크기 한도(10KB)에서 약 1KB를 차지했다.
 * IPv6 방문자는 IP 조건에 들지 않고 비율에 따라 버전을 받는다. 구분하려면 헤더·쿠키 조건을 쓴다
 */
function visitorV4(ip: string): number {
  if (typeof ip !== 'string' || !ip) return -1
  if (ip.indexOf(':') < 0) return v4Int(ip)
  var lower = ip.toLowerCase()
  return lower.indexOf('::ffff:') === 0 && lower.indexOf('.') > 0 ? v4Int(lower.slice(7)) : -1
}

/** '203.0.113.0/24'나 '203.0.113.7' → [시작, 끝] (정수). 형식이 틀리거나 IPv6면 null */
export function parseCidr(cidr: string): number[] | null {
  if (typeof cidr !== 'string') return null
  var slash = cidr.indexOf('/')
  var base = v4Int(slash >= 0 ? cidr.slice(0, slash) : cidr)
  var bits = slash >= 0 ? digits(cidr.slice(slash + 1), 2) : 32
  if (base < 0 || bits < 0 || bits > 32) return null
  var size = Math.pow(2, 32 - bits)
  var start = base - (base % size)
  return [start, start + size - 1]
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
  /** IP 조건을 처음 검사할 때 만든다 */
  v4: number[][] | null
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
    ips: d.ip || [],
    ua: ua,
    header: d.header && d.header.name ? { name: d.header.name.toLowerCase(), value: d.header.value } : null,
    cookie: d.cookie && d.cookie.name ? d.cookie : null,
  }
}

/** 대역 목록 → [시작, 끝] 목록. 읽지 못하는 것은 건너뛴다 */
function v4Ranges(ips: string[]): number[][] {
  var out: number[][] = []
  for (var i = 0; i < ips.length; i++) {
    var r = parseCidr(ips[i] as string)
    if (r) out.push(r)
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

/** 도구 폴더로 들어오는 주소를 풀 때의 조각 수 상한. 많으면 반복만으로 CloudFront 실행량 한도를 넘는다 (실측: 200은 통과, 400은 503) */
export var MAX_URI_PARTS = 80

/**
 * 주소가 도구 폴더(`/<prefix>/…`)를 가리키는지 본다.
 * - false: 폴더 밖. 주소를 **그대로** 통과시킨다. 붙이기 전과 같아야 하므로 인코딩이나 깊이를 이유로 거절하지 않는다
 * - string: 폴더 안. 적힌 그대로의 주소다
 * - null: 인코딩이나 `.`·`..`·겹친 슬래시로 돌아서 들어오려는 주소. 거절한다.
 *   S3는 키를 디코딩해 찾으므로 `index%2Ehtml`도 index.html을 돌려준다 (실측)
 */
export function toolPath(uri: string, prefix: string): string | null | false {
  var plain = uri
  if (uri.indexOf('%') >= 0) {
    try {
      plain = decodeURIComponent(uri)
    } catch (e) {
      // 풀 수 없는 주소는 S3에서도 도구 파일의 키가 될 수 없다
      return false
    }
  }
  if (plain.indexOf(prefix) < 0) return false
  var segs = plain.split('/')
  if (segs.length > MAX_URI_PARTS) return null
  var out: string[] = []
  for (var i = 1; i < segs.length; i++) {
    var seg = segs[i] as string
    if (seg === '..') out.pop()
    else if (seg !== '' && seg !== '.') out.push(seg)
  }
  if (out[0] !== prefix) return false
  var canon = '/' + out.join('/')
  return uri === canon || uri === canon + '/' ? uri : null
}

function lastSegment(uri: string): string {
  return uri.slice(uri.lastIndexOf('/') + 1)
}

function endsWith(s: string, tail: string): boolean {
  return s.length >= tail.length && s.lastIndexOf(tail) === s.length - tail.length
}

/** 요청이 대상에 드는지. 조건 중 하나라도 맞으면 든다. addr는 요청마다 한 번만 계산해 넘긴다 */
function inSegment(name: string, input: RouteInput, addr: number, opts: EdgeOptions): boolean {
  var cache = compiled(opts).seg
  if (!(name in cache)) cache[name] = compileSegment(opts, name)
  var s = cache[name]
  if (!s) return false
  if (s.ips.length && addr >= 0) {
    if (!s.v4) s.v4 = v4Ranges(s.ips)
    for (var i = 0; i < s.v4.length; i++) {
      var r = s.v4[i] as number[]
      if (addr >= (r[0] as number) && addr <= (r[1] as number)) return true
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

/**
 * `/<prefix>/_canary/now`의 본문. 화면(ui)과 스케줄러가 KVS API 대신 읽는다. salt·미리 보기·앱 이름은 넣지 않는다.
 * `r`은 쓰기 번호다. 읽는 쪽은 이 번호가 지난번에 KVS API로 읽은 것과 같으면 다시 읽지 않는다 (API는 1,000번에 $1다)
 */
export function statusBody(state: ChannelState | null, opts: EdgeOptions): string {
  if (!state) return 'null'
  return JSON.stringify({
    c: state.canary,
    w: Math.round(state.weight * 100),
    e: state.expires,
    g: state.segments,
    f: state.fixed,
    h: opts.id,
    r: state.rev,
  })
}

// ───────────────────────── viewer-request ─────────────────────────

function pass(active: boolean, root: boolean, pinned: boolean): RouteResult {
  return { kind: 'pass', active: active, root: root, pinned: pinned }
}

/**
 * 요청 → 그대로 둘지, 어느 릴리스의 화면으로 보낼지.
 *
 * 기본은 버킷 루트(사내 배포)다. **카나리가 없으면 주소·쿠키·헤더를 바꾸지 않는다.**
 * 카나리로 정해진 **화면 요청만** `/<prefix>/<id>/index.html`로 바꾼다. 파일 요청은 주소에 적힌 그대로 둔다.
 * 카나리 빌드의 자산 주소는 `/<prefix>/<id>/assets/…`라서 그대로 나가고,
 * 카나리 전에 열어 둔 탭의 `/assets/…` 요청은 계속 루트에서 나간다.
 * `state`가 null이면(KVS 읽기 실패, 값 없음, 형식 오류) 모두 루트로 간다.
 */
export function route(
  input: RouteInput,
  state: ChannelState | null,
  opts: EdgeOptions,
  deps: EdgeDeps,
): RouteResult {
  var uri = input.uri

  // 1. 도구 폴더
  var tool = toolPath(uri, opts.prefix)
  if (tool === null) return { kind: 'deny', status: 400 }
  if (tool !== false) {
    var rest = tool.slice(opts.prefix.length + 1)
    if (rest === '/_canary/now' && opts.now) return { kind: 'status', body: statusBody(state, opts) }
    // 진행 기록은 밖에서 볼 수 없다
    if (rest.indexOf('/_canary') === 0) return { kind: 'deny', status: 403 }
    // 자산만 통과시킨다. HTML을 직접 열 수 있으면 보관 중인 옛 버전을 누구나 띄울 수 있다(강제 지정 허용 목록을 우회)
    var last = lastSegment(tool).toLowerCase()
    if (last === '' || rest === '' || last === '_release.json' || endsWith(last, '.html') || endsWith(last, '.htm')) {
      return { kind: 'deny', status: 404 }
    }
    return pass(false, false, false)
  }

  // 2. 상태를 모르면 루트
  if (!state) return pass(false, false, false)

  // 3. 만료된 카나리는 없는 것으로 본다. 자동 진행이 죽어 연장이 끊기면 여기서 저절로 꺼진다
  var canary = state.canary
  if (canary && state.expires !== null && input.now >= state.expires) canary = null
  var previews = state.previews
  var allowed = function (id: string | undefined): id is string {
    return isReleaseId(id) && (id === canary || previews.indexOf(id) >= 0)
  }
  // 돌려보낼 주소. 앞의 겹친 슬래시를 하나로 줄인다
  var back = uri
  while (back.charAt(1) === '/') back = back.slice(1)

  // 4. 강제 지정
  var q = input.pinQuery
  // 고정 주소 파일을 나누는 설치(mode: 'files'). 적힌 주소만 나누고 나머지는 붙이기 전과 같게 둔다.
  // 남의 사이트가 불러 가는 파일이라 쿠키가 오지 않는다. 리다이렉트와 고정 쿠키를 쓰지 않고, 쿼리는 그 요청에만 적용한다
  var fm = !!(opts.files && opts.files.length)
  if (fm) {
    if ((opts.files as string[]).indexOf(uri) < 0) return pass(false, false, false)
    if (q !== undefined) {
      // stable·off는 기존 파일. 그 밖에 없는 버전(끝났거나, 오타거나, 아직 퍼지지 않았다)은 404를 준다.
      // 말없이 기존 파일을 주면 옛 SDK를 새 버전인 줄 알고 확인하게 된다. 이 방식에는 화면의 패널 같은 알림이 없다
      if (q === 'stable' || q === 'off') return pass(!!canary, !!canary, false)
      var want = q === 'canary' ? canary : allowed(q) ? q : null
      if (!want) return { kind: 'deny', status: 404 }
      return { kind: 'rewrite', uri: '/' + opts.prefix + '/' + want + uri, release: want, channel: want === canary ? 'canary' : 'preview', pinned: true, bucket: null, segment: null }
    }
  } else if (q !== undefined) {
    if (q === 'off') return { kind: 'redirect', pin: 'clear', uri: back }
    if (q === 'stable') return { kind: 'redirect', pin: ROOT_PIN, uri: back }
    var target = q === 'canary' ? canary : allowed(q) ? q : null
    return { kind: 'redirect', pin: target || 'missing', uri: back }
  }

  // 5. 파일과 항상 루트인 경로는 주소 그대로
  var isFile = !fm && lastSegment(uri).indexOf('.') >= 0 && !matchAny(opts.pagePatterns || [], uri)
  if (isFile || matchAny(opts.alwaysStable || [], uri)) return pass(!!canary, false, false)

  // 6. 화면: 개인 고정 → 고정 대상 → 봇 → 켜진 대상 → 비율
  var pin = fm ? undefined : input.cookies[opts.cookie + '_pin']
  if (pin === ROOT_PIN) return pass(!!canary, !!canary, !!canary)
  var release: string | null = null
  var channel: Channel = 'canary'
  var pinned = false
  var bucket: number | null = null
  var segment: string | null = null
  var addr: number | undefined

  if (allowed(pin)) {
    release = pin
    pinned = true
    if (pin !== canary) channel = 'preview'
  } else if (isReleaseId(pin)) {
    // 고정해 둔 버전이 끝났다. 말없이 루트를 주지 않고 표시를 남긴다 (고정 쿠키가 있는 사람에게만)
    return { kind: 'redirect', pin: 'missing', uri: back }
  } else {
    var fixedMap = state.fixed
    var fixedNames = Object.keys(fixedMap)
    for (var i = 0; i < fixedNames.length; i++) {
      var fname = fixedNames[i] as string
      if (addr === undefined) addr = visitorV4(input.ip)
      if (inSegment(fname, input, addr, opts)) {
        release = fixedMap[fname] as string
        segment = fname
        if (release !== canary) channel = 'fixed'
        break
      }
    }
    if (release === null) {
      if (!canary) return pass(false, false, false)
      if (isStableUserAgent(input.userAgent, opts)) return pass(true, true, false)
      var active = state.segments
      for (var s = 0; s < active.length; s++) {
        var sname = active[s] as string
        if (addr === undefined) addr = visitorV4(input.ip)
        if (inSegment(sname, input, addr, opts)) {
          release = canary
          segment = sname
          break
        }
      }
      if (release === null) {
        if (state.weight > 0) {
          var cookie = input.cookies[opts.cookie]
          var vid = isVisitorId(cookie)
            ? cookie
            : deriveVisitorId(input.ip, input.userAgent, input.acceptLanguage, opts, deps)
          bucket = bucketOf(vid, state.salt)
          if (bucket < Math.round(state.weight * 100)) release = canary
        }
        if (release === null) return pass(true, true, false)
      }
    }
  }

  return {
    kind: 'rewrite',
    uri: '/' + opts.prefix + '/' + release + (fm ? uri : '/index.html'),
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
 * 응답에 붙일 것을 정한다. KVS를 읽지 않고 viewer-request가 요청에 붙인 내부 헤더만 본다
 * (요청자가 보낸 `x-canary-*`는 viewer-request가 먼저 지운다).
 * 내부 헤더가 하나도 없으면 응답을 건드리지 않는다. 카나리가 없을 때는 붙이기 전과 같아야 한다.
 * 방문자 쿠키 값은 viewer-request와 같은 식으로 **다시 계산**한다. 전달받지 않는다.
 */
export function respond(input: ResponseInput, opts: EdgeOptions, deps: EdgeDeps): ResponseResult {
  var out: ResponseResult = {
    touched: false,
    cookie: null,
    cacheControl: null,
    release: null,
    channel: null,
    pinned: input.pinned === '1',
    segment: input.segment && isSegmentName(input.segment) ? input.segment : null,
  }
  if (input.release && input.channel) {
    out.release = input.release
    out.channel = input.channel
    // 보이는 주소(/products)에는 버전이 없다. 브라우저가 오래 캐시하면 롤백이 반영되지 않으므로 매번 엣지에 확인하게 한다
    out.cacheControl = 'no-cache'
  } else if (input.root) {
    out.release = ROOT_PIN
    out.channel = 'stable'
  } else if (!input.active) {
    return out
  }
  out.touched = true
  // 고정 주소 파일에는 쿠키를 붙이지 않는다. 남의 사이트에서 불러 가는 응답이라 붙여도 돌아오지 않는다
  if (!(opts.files && opts.files.length) && !isVisitorId(input.cookies[opts.cookie])) {
    out.cookie = {
      name: opts.cookie,
      value: deriveVisitorId(input.ip, input.userAgent, input.acceptLanguage, opts, deps),
      attributes: 'Path=/; Max-Age=' + opts.maxAgeDays * 86400 + '; Secure; HttpOnly; SameSite=Lax',
    }
  }
  return out
}
