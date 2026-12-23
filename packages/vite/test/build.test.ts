/**
 * 예제 앱을 실제로 빌드해서 "빌드 결과 + 엣지 판단 로직"이 맞물리는지 본다 (B).
 * CloudFront와 S3 대신, 빌드 결과 폴더를 릴리스 폴더로 삼아 route()가 돌려준 주소의 파일이 있는지 확인한다.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'vite'
import { beforeAll, describe, expect, it } from 'vitest'
import { collectFiles, verifyOutput } from '../../cli/src/commands/files.js'
import { defaultEdgeOptions } from '../../edge/src/build.js'
import { route } from '../../edge/src/route.js'
import type { ChannelState } from '../../edge/src/types.js'
import { canary } from '../src/index.js'

const root = resolve(__dirname, '../../../examples/vite-app')
const runtimeSrc = resolve(__dirname, '../../runtime/src/index.ts')
const RELEASE = 'c3d4e5f'
const BASE = `/_kk/${RELEASE}/`

async function buildExample(options: Parameters<typeof canary>[0]): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), 'kkanari-build-'))
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [canary(options)],
    resolve: { alias: { '@kkanari/runtime': runtimeSrc } },
    build: { outDir, emptyOutDir: true },
  })
  return outDir
}

function walk(dir: string, rel = ''): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(dir, join(rel, e.name)) : [join(rel, e.name)],
  )
}

describe('Vite 플러그인으로 빌드한 결과 (B)', () => {
  let outDir: string
  let html: string
  let files: string[]

  beforeAll(async () => {
    outDir = await buildExample({ base: BASE, release: RELEASE })
    html = readFileSync(join(outDir, 'index.html'), 'utf8')
    files = walk(outDir)
  })

  it('B-01 HTML의 스크립트·스타일 주소가 릴리스 폴더로 시작하고, 배포 전 검사를 통과한다', async () => {
    const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!)
    expect(urls.length).toBeGreaterThanOrEqual(3)
    for (const url of urls) expect(url.startsWith(BASE), url).toBe(true)
    expect(await verifyOutput(outDir, await collectFiles(outDir), RELEASE, '_kk')).toEqual({ ok: true })
  })

  it('B-02 동적 import로 나뉜 조각도 릴리스 폴더에서 받는다', () => {
    const entry = files.find((f) => /^assets\/index-.*\.js$/.test(f))!
    const lazy = files.find((f) => /^assets\/lazy-.*\.js$/.test(f))
    expect(lazy, '조각이 나뉘지 않았다').toBeDefined()
    const code = readFileSync(join(outDir, entry), 'utf8')
    // 조각 주소는 base를 붙여 만든다
    expect(code).toContain(BASE)
    expect(code).toContain(lazy!.replace('assets/', ''))
  })

  it('B-03 CSS의 url()도 릴리스 폴더를 가리킨다', () => {
    const css = files.filter((f) => f.endsWith('.css')).map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n')
    const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]!.replace(/["']/g, ''))
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) expect(url.startsWith(BASE) || url.startsWith('data:'), url).toBe(true)
  })

  it('B-13 릴리스 ID가 번들과 meta 태그에 들어간다', () => {
    expect(html).toContain(`<meta name="kkanari-release" content="${RELEASE}">`)
    const js = files.filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n')
    expect(js).toContain(`"${RELEASE}"`)
    expect(js).not.toContain('__KKANARI_RELEASE__')
  })

  it('B-04·B-06 엣지 판단 로직을 거친 주소에 실제 파일이 있다', () => {
    const state: ChannelState = { canary: RELEASE, weight: 100, salt: RELEASE, previews: [], segments: [], fixed: {}, expires: null, app: 'shop', rev: 1 }
    const opts = defaultEdgeOptions('secret')
    const deps = { sha256: (s: string) => createHash('sha256').update(s).digest('hex') }
    /** 브라우저가 요청한 주소 → 빌드 결과 폴더 안의 파일 경로. 릴리스 폴더로 가지 않으면(버킷 루트) null */
    const serve = (uri: string): string | null => {
      const r = route(
        { uri, pinQuery: undefined, cookies: { __cv: 'visitor-0001' }, ip: '203.0.113.1', userAgent: 'Chrome', acceptLanguage: 'ko', now: 1_800_000_000 },
        state,
        opts,
        deps,
      )
      const target = r.kind === 'rewrite' ? r.uri : r.kind === 'pass' ? uri : null
      if (!target || !target.startsWith(BASE)) return null
      const file = join(outDir, target.slice(BASE.length))
      return existsSync(file) ? file : null
    }

    // 직접 진입과 새로고침
    for (const page of ['/', '/products/12', '/deep/nested/route/']) {
      expect(serve(page), page).toBe(join(outDir, 'index.html'))
    }
    // HTML이 가리키는 모든 자산은 릴리스 폴더의 주소이고 그대로 통과한다
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) expect(serve(m[1]!), m[1]).not.toBeNull()
    // 버전 없는 주소(/favicon.svg, /robots.txt)는 버킷 루트의 것이다. 릴리스 폴더로 보내지 않는다
    expect(serve('/favicon.svg')).toBeNull()
    expect(serve('/robots.txt')).toBeNull()
  })

  it('B-12 환경변수가 없으면(로컬 개발) base를 건드리지 않고 release는 local', async () => {
    const local = await buildExample({})
    const localHtml = readFileSync(join(local, 'index.html'), 'utf8')
    expect(localHtml).toContain('src="/assets/')
    expect(localHtml).toContain('content="local"')
    // 플러그인이 빠진 빌드는 배포 전 검사에서 걸린다 (D-04)
    const verified = await verifyOutput(local, await collectFiles(local), RELEASE, '_kk')
    expect(verified.ok).toBe(false)
  })

  it('panel 옵션이 없으면 패널 파일도 스크립트도 넣지 않는다', () => {
    expect(files.some((f) => f.startsWith('kkanari/'))).toBe(false)
    expect(html).not.toContain('kkanari/loader.js')
  })

  it('P-05 panel: true → 로더를 <script src>로 부르고, 패널 파일이 릴리스 폴더에 함께 들어간다', async () => {
    const out = await buildExample({ base: BASE, release: RELEASE, panel: true })
    const panelHtml = readFileSync(join(out, 'index.html'), 'utf8')
    // 파일 이름에 내용의 해시가 들어간다. 사내 배포가 정적 파일을 오래 캐시해도, 패널 코드가 바뀌면 새 이름으로 받는다
    const src = new RegExp(`<script type="module" src="${BASE}(kkanari/loader\\.[0-9a-f]{8}\\.js)"></script>`).exec(panelHtml)
    expect(src).not.toBeNull()
    const loaderFile = src![1] as string
    // CSP가 인라인 스크립트를 막는 앱에서도 동작하도록 인라인 스크립트가 없다
    expect(panelHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
    const loader = readFileSync(join(out, loaderFile), 'utf8')
    // 모든 방문자가 받는 파일. 패널 본체는 켤 때만 받는다
    expect(Buffer.byteLength(loader)).toBeLessThanOrEqual(1024)
    const panelFile = /\.\/(panel\.[0-9a-f]{8}\.js)/.exec(loader)
    expect(panelFile).not.toBeNull()
    expect(loader).not.toContain('kkanari-panel')
    expect(existsSync(join(out, 'kkanari', panelFile![1] as string))).toBe(true)
    expect(existsSync(join(out, 'kkanari/loader.js'))).toBe(false)
    // 배포 전 검사도 통과하고, 엣지는 패널 파일을 릴리스 폴더에서 그대로 준다
    expect(await verifyOutput(out, await collectFiles(out), RELEASE, '_kk')).toEqual({ ok: true })
    const deps = { sha256: (s: string) => createHash('sha256').update(s).digest('hex') }
    const r = route(
      { uri: `${BASE}kkanari/${panelFile![1] as string}`, pinQuery: undefined, cookies: {}, ip: '1.1.1.1', userAgent: 'x', acceptLanguage: 'ko', now: 1_800_000_000 },
      null,
      defaultEdgeOptions('secret'),
      deps,
    )
    expect(r).toEqual({ kind: 'pass', active: false, root: false, pinned: false })
  })

  it('vite.config의 base가 KKANARI_BASE와 다르면 빌드를 멈춘다', () => {
    const plugin = canary({ base: BASE, release: RELEASE })
    const config = plugin.config as (c: { base?: string }) => unknown
    expect(() => config({ base: '/app/' })).toThrow('KKANARI_BASE')
    expect(config({ base: '/' })).toMatchObject({ base: BASE })
    expect(config({})).toMatchObject({ base: BASE, define: { __KKANARI_RELEASE__: `"${RELEASE}"` } })
  })
})
