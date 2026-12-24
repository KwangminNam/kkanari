/**
 * 테스트용 가짜 사이트. 실제 엣지 함수의 판단(`route`, `respond`)을 그대로 돌리고,
 * 파일은 가짜 S3(릴리스)와 `rootFiles`(사내 배포)에서 내려 준다.
 * CloudFront의 동작 가운데 결과에 영향을 주는 것만 흉내 낸다:
 * - 오리진이 400 이상을 주면 viewer-response가 돌지 않는다
 * - SPA 오류 응답(403 → 200 /index.html)
 * - 버킷 정책의 Deny (함수를 떼도 내부 파일이 보이지 않는지)
 */
import { createHash } from 'node:crypto'
import { parseState, respond, route, type EdgeOptions } from '@kkanari/edge'
import { toEdgeOptions, type ResolvedConfig } from '../core/config.js'
import type { Clock, SiteFetch, SiteResponse } from '../ports/index.js'
import type { MemoryChannelStore, MemoryReleaseStorage } from './index.js'

const deps = { sha256: (s: string) => createHash('sha256').update(s).digest('hex') }

export interface RootFile {
  body: string
  cacheControl?: string
}

export class FakeSite {
  /** 요청 함수와 응답 함수가 붙어 있는지 */
  attached = true
  /** SPA 오류 응답(403 → 200 /index.html)이 있는지 */
  spaFallback = true
  /** 버킷 정책이 `_canary/*`와 `_release.json`을 CloudFront에 거부하는지 */
  bucketDeny = true
  /** 함수에 넣은 옵션. 설정 파일과 어긋난 상황을 만들 때 바꾼다 */
  options: EdgeOptions
  /** 버킷 루트의 파일 (사내 배포) */
  rootFiles = new Map<string, RootFile>([
    ['/index.html', { body: '<!doctype html><title>root</title>', cacheControl: 'public,max-age=60' }],
    ['/assets/root.js', { body: 'console.log("root")', cacheControl: 'public,max-age=31536000,immutable' }],
    ['/favicon.ico', { body: 'ico', cacheControl: 'public,max-age=60' }],
  ])
  /** 도구 폴더 안의 내부 파일. 함수를 뗐고 버킷 Deny도 없으면 이것이 보인다 */
  internal = new Map<string, string>([['_canary/owner.json', '{"app":"shop"}']])
  requests: string[] = []
  /**
   * 배포의 CORS 응답 헤더 정책. simple은 CloudFront의 Managed-SimpleCORS처럼, 허용하지 않은 요청 헤더(브라우저가 붙이는 priority 등)가
   * 있으면 Access-Control-Allow-Origin을 붙이지 않는다(실측). full은 요청 헤더를 모두 허용한다
   */
  cors: 'none' | 'simple' | 'full' = 'none'
  /** 켜면 모든 요청이 실패한다 */
  down: Error | null = null

  constructor(
    config: ResolvedConfig,
    private readonly store: MemoryChannelStore,
    private readonly storage: MemoryReleaseStorage,
    private readonly clock: Clock,
    private readonly kvsKey = config.provider.key,
  ) {
    this.options = toEdgeOptions(config, 'test-secret')
  }

  /** S3에서 읽는다. 없으면 null (S3는 권한에 따라 403을 준다) */
  private origin(path: string): { body: Buffer; cacheControl: string | null } | null {
    const prefix = `/${this.options.prefix}/`
    if (path.indexOf(prefix) === 0) {
      const key = path.slice(prefix.length)
      const denied = /^_canary\//.test(key) || /\/_release\.json$/.test(key)
      if (denied && this.bucketDeny) return null
      const internal = this.internal.get(key)
      if (internal !== undefined) return { body: Buffer.from(internal), cacheControl: null }
      if (/\/_release\.json$/.test(key) && this.storage.metas.has(key.split('/')[0] as string)) return { body: Buffer.from('{}'), cacheControl: null }
      // 롤백이 첫 화면을 사내 배포의 것으로 덮어썼다
      if (/^[^/]+\/index\.html$/.test(key) && this.storage.restored.has(key.split('/')[0] as string)) {
        const root = this.rootFiles.get('/index.html')
        return root ? { body: Buffer.from(root.body), cacheControl: root.cacheControl ?? null } : null
      }
      const body = this.storage.bodies.get(key)
      return body ? { body, cacheControl: 'public, max-age=31536000, immutable' } : null
    }
    const file = this.rootFiles.get(path === '/' ? '/index.html' : path)
    return file ? { body: Buffer.from(file.body), cacheControl: file.cacheControl ?? null } : null
  }

  fetch: SiteFetch = async (url, headers = {}): Promise<SiteResponse> => {
    if (this.down) throw this.down
    this.requests.push(url)
    const u = new URL(url)
    const cookies: Record<string, string> = {}
    for (const part of (headers.cookie ?? '').split(';')) {
      const eq = part.indexOf('=')
      if (eq > 0) cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim()
    }
    const base = {
      cookies,
      ip: headers['x-test-ip'] ?? '203.0.113.7',
      userAgent: headers['user-agent'] ?? 'Mozilla/5.0 (Macintosh) Chrome/131.0',
      acceptLanguage: headers['accept-language'] ?? 'ko-KR',
    }
    let uri = u.pathname
    const internalHeaders: Record<string, string | undefined> = {}

    if (this.attached) {
      const raw = this.store.values.get(this.kvsKey)
      const state = raw === undefined ? null : parseState(raw)
      const result = route(
        { ...base, uri, pinQuery: u.searchParams.get('__canary') ?? undefined, headers, now: Math.floor(this.clock.now().getTime() / 1000) },
        state,
        this.options,
        deps,
      )
      if (result.kind === 'deny') return { status: result.status, headers: {}, body: Buffer.alloc(0) }
      if (result.kind === 'status') {
        return { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: Buffer.from(result.body) }
      }
      if (result.kind === 'redirect') {
        return { status: 302, headers: { location: result.uri, 'cache-control': 'no-store', 'set-cookie': `${this.options.cookie}_pin=${result.pin}` }, body: Buffer.alloc(0) }
      }
      if (result.kind === 'pass') {
        if (result.active) internalHeaders.active = '1'
        if (result.root) internalHeaders.root = '1'
        if (result.pinned) internalHeaders.pinned = '1'
      } else {
        uri = result.uri
        internalHeaders.release = result.release
        internalHeaders.channel = result.channel
        if (result.pinned) internalHeaders.pinned = '1'
        if (result.segment) internalHeaders.segment = result.segment
      }
    }

    const found = this.origin(uri)
    if (!found) {
      // 오리진이 403을 줬다. viewer-response는 돌지 않는다
      const fallback = this.spaFallback ? this.rootFiles.get('/index.html') : undefined
      if (fallback) {
        return { status: 200, headers: { 'content-type': 'text/html', ...(fallback.cacheControl ? { 'cache-control': fallback.cacheControl } : {}) }, body: Buffer.from(fallback.body) }
      }
      return { status: 403, headers: { 'content-type': 'application/xml' }, body: Buffer.from('<Error><Code>AccessDenied</Code></Error>') }
    }

    const out: Record<string, string> = { 'content-type': /\.(js|css|json|svg)$/.test(uri) ? 'application/octet-stream' : 'text/html' }
    if (found.cacheControl) out['cache-control'] = found.cacheControl
    if (headers.origin && (this.cors === 'full' || (this.cors === 'simple' && headers.priority === undefined))) out['access-control-allow-origin'] = '*'
    if (this.attached) {
      const r = respond({ ...base, release: internalHeaders.release, channel: internalHeaders.channel, ...internalHeaders }, this.options, deps)
      if (r.touched) {
        if (r.cacheControl) out['cache-control'] = r.cacheControl
        if (r.cookie) out['set-cookie'] = `${r.cookie.name}=${r.cookie.value}; ${r.cookie.attributes}`
        if (r.release && r.channel) {
          out['x-canary-release'] = r.release
          out['x-canary-channel'] = r.channel
        }
      }
    }
    return { status: 200, headers: out, body: found.body }
  }
}
