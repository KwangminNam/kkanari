import { describe, expect, it } from 'vitest'
import { validateConfig, toEdgeOptions, rootKeys, type CanaryConfig } from '../src/core/config.js'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { A, B, baseConfig, cli, makeCtx, makeDist, resolveConfig } from './helpers.js'

/** mode: 'files'. 남의 사이트가 불러 가는 고정 주소 파일(SDK)을 나눈다 */
const SDK = '/v1/payment.js'
const FILES = { routing: { mode: 'files' as const, files: [SDK] } }

function errorsOf(routing: Record<string, unknown>): string[] {
  const res = validateConfig({ ...baseConfig, routing } as CanaryConfig)
  return res.ok ? [] : res.errors.map((e) => e.path)
}

/** SDK의 빌드 결과 폴더. 화면(index.html)이 없다 */
function sdkDist(files: Record<string, string>): { cwd: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'kkanari-sdk-'))
  for (const [path, content] of Object.entries(files)) {
    const abs = join(cwd, 'dist', path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return { cwd }
}

/** 기존 파일이 버킷에 있고, 빌드 결과에 같은 경로로 새 파일이 있다 */
function setup(release: string, body = `console.log(${JSON.stringify(release)})`) {
  const ctx = makeCtx({ config: FILES })
  ctx.site.rootFiles.set(SDK, { body: 'console.log("old")', cacheControl: 'public,max-age=60' })
  const { cwd } = sdkDist({ 'v1/payment.js': body, 'v1/payment.js.map': '{}' })
  return { ctx, cwd }
}

const text = async (ctx: ReturnType<typeof makeCtx>, path: string, headers: Record<string, string> = {}) => {
  const res = await ctx.fetch(`https://shop.example.com${path}`, headers)
  return { status: res.status, body: res.body.toString('utf8'), headers: res.headers }
}

describe("설정: routing.mode 'files'", () => {
  it('FM-01 나눌 주소를 하나 이상 적어야 하고, 정확한 주소만 받는다', () => {
    expect(errorsOf({ mode: 'files', files: [SDK] })).toEqual([])
    expect(errorsOf({ mode: 'files' })).toEqual(['routing.files'])
    expect(errorsOf({ mode: 'files', files: [] })).toEqual(['routing.files'])
    for (const bad of ['v1/payment.js', '/v1/*.js', '/v1/payment.js?x=1', '/v1/', '/v1//payment.js', '/v1/../payment.js', '/a%2Fb.js', '/index.html', '/_kk/x/payment.js']) {
      expect(errorsOf({ mode: 'files', files: [bad] }), bad).toEqual(['routing.files[0]'])
    }
    expect(errorsOf({ mode: 'files', files: [SDK, SDK] })).toEqual(['routing.files'])
    expect(errorsOf({ mode: 'files', files: Array.from({ length: 11 }, (_, i) => `/v1/f${i}.js`) })).toEqual(['routing.files'])
  })
  it("FM-02 'spa'에서는 files를 쓸 수 없고, 'files'에서는 pagePatterns를 쓸 수 없다", () => {
    expect(errorsOf({ files: [SDK] })).toEqual(['routing.files'])
    expect(errorsOf({ mode: 'files', files: [SDK], pagePatterns: ['/user/*'] })).toEqual(['routing.pagePatterns'])
  })
  it('FM-02b 나눌 주소가 alwaysStable에 걸리면 거절한다. 그대로 두면 카나리가 한 명에게도 나가지 않는데 나간다고 한다', () => {
    expect(errorsOf({ mode: 'files', files: [SDK], alwaysStable: ['/v1/**'] })).toEqual(['routing.files[0]'])
    expect(errorsOf({ mode: 'files', files: [SDK, '/v2/x.js'], alwaysStable: ['/v2/*.js'] })).toEqual(['routing.files[1]'])
    expect(errorsOf({ mode: 'files', files: [SDK], alwaysStable: ['/robots.txt', '/v2/**'] })).toEqual([])
  })
  it("FM-03 함수 옵션에는 'files'일 때만 files가 들어가고, 사내 배포로 보는 파일은 그 주소들이다", () => {
    expect(toEdgeOptions(resolveConfig(), 's')).not.toHaveProperty('files')
    expect(rootKeys(resolveConfig())).toEqual(['index.html'])
    const c = resolveConfig(FILES)
    expect(toEdgeOptions(c, 's').files).toEqual([SDK])
    expect(rootKeys(c)).toEqual(['v1/payment.js'])
  })
})

describe('고정 주소 파일의 카나리 (가짜 사이트는 실제 엣지 함수를 돌린다)', () => {
  it('FM-10 시작하면 뽑힌 방문자만 그 주소에서 새 파일을 받는다. 화면과 다른 파일은 그대로다', async () => {
    const { ctx, cwd } = setup(A)
    const before = await text(ctx, SDK)
    expect(before.body).toBe('console.log("old")')
    expect(before.headers['set-cookie']).toBeUndefined()

    const r = await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
    expect(r.code).toBe(0)
    expect(r.last).toContain(`모두 카나리 ${A}를 본다`)

    const got = await text(ctx, SDK)
    expect(got.body).toBe(`console.log(${JSON.stringify(A)})`)
    expect(got.headers['x-canary-release']).toBe(A)
    expect(got.headers['cache-control']).toBe('no-cache')
    // 남의 사이트에서 불러 가는 응답이다. 쿠키를 붙이지 않는다
    expect(got.headers['set-cookie']).toBeUndefined()
    // 화면과 적지 않은 파일은 카나리가 100%여도 붙이기 전과 같다
    const page = await text(ctx, '/')
    expect(page.body).toContain('<title>root</title>')
    expect(page.headers['set-cookie']).toBeUndefined()
    expect(page.headers['x-canary-release']).toBeUndefined()
    expect((await text(ctx, '/assets/root.js')).headers['x-canary-release']).toBeUndefined()
  })

  it('FM-11 롤백하면 모두 기존 파일을 받는다', async () => {
    const { ctx, cwd } = setup(A)
    await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
    expect((await cli(ctx, `rollback ${A}`)).code).toBe(0)
    const got = await text(ctx, SDK)
    expect(got.body).toBe('console.log("old")')
    expect(got.headers['x-canary-release']).toBeUndefined()
  })

  it('FM-12 빌드 결과에 그 경로의 파일이 없으면 올리지 않는다. index.html은 없어도 된다', async () => {
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const { cwd } = makeDist(A) // v1/payment.js가 없다
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('v1/payment.js이 없다')
    expect(ctx.storage.releases.size).toBe(0)
  })

  it('FM-12b 적지 않은 JS·CSS가 빌드 결과에 있으면 올리지 않는다. 카나리 방문자만 그 파일을 못 받는다', async () => {
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const { cwd } = sdkDist({ 'v1/payment.js': 'import("./chunk-new.js")', 'v1/chunk-new.js': 'x', 'v1/payment.css': 'a{}' })
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(2)
    // ESM으로 나눈 빌드가 이렇게 만든다. 무엇이 무엇을 부르는지 적는다
    expect(r.err).toContain('도메인 없는 주소로 부른다: v1/payment.js → ./chunk-new.js')
    expect(r.err).toContain('inlineDynamicImports')
    // 부르는 곳을 찾지 못한 파일은 전처럼 알린다
    const other = sdkDist({ 'v1/payment.js': 'x', 'v1/payment.css': 'a{}' })
    const r2 = await cli(ctx, `canary --id ${A} --skip-build`, { cwd: other.cwd })
    expect(r2.code).toBe(2)
    expect(r2.err).toContain('routing.files에 적지 않은 JS·CSS가 빌드 결과에 있다: v1/payment.css')
    expect(r2.err).toContain('build.exclude')
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('FM-12d 조각을 나눠 불러오는 SDK: 적어 둔 파일이 조각을 카나리 폴더의 전체 주소로 부르면 통과한다 (어떤 도구로 만들었는지는 보지 않는다)', async () => {
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const base = `https://shop.example.com/_kk/${A}/`
    const { cwd } = sdkDist({ 'v1/payment.js': `const p=${JSON.stringify(base)};import(p+"v1/chunk-new.js")`, 'v1/chunk-new.js': 'export const x=1' })
    const r = await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
    expect(r.code).toBe(0)
    // 조각은 주소 그대로 나간다. 기존 파일을 받는 방문자는 조각을 부르지 않는다
    const chunk = await ctx.site.fetch(`${base}v1/chunk-new.js`)
    expect(chunk.status).toBe(200)
    expect(chunk.body.toString()).toBe('export const x=1')
    // 롤백한 뒤에도 열어 둔 화면은 자기 버전의 조각을 받는다
    expect((await cli(ctx, 'rollback')).code).toBe(0)
    expect((await ctx.site.fetch(`${base}v1/chunk-new.js`)).status).toBe(200)
  })
  it('FM-12h CSS가 상대 주소로 부르는 이미지·폰트도 막는다. 전체 주소로 쓰면 통과한다 (마지막 심사에서 찾은 것)', async () => {
    const CSS = '/v1/payment.css'
    const ctx = makeCtx({ config: { routing: { mode: 'files', files: [SDK, CSS] } } })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    ctx.site.rootFiles.set(CSS, { body: 'a{}' })
    for (const css of ['.pay{background:url(./logo-v3.svg)}', '.pay{background:url("logo-v3.svg")}', "@font-face{src:url('../v1/logo-v3.svg')}"]) {
      const { cwd } = sdkDist({ 'v1/payment.js': 'x', 'v1/payment.css': css, 'v1/logo-v3.svg': '<svg/>' })
      const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
      expect(r.code).toBe(2)
      expect(r.err).toContain('도메인 없는 주소로 부른다: v1/payment.css → ')
      expect(r.err).toContain('data:')
    }
    expect(ctx.storage.releases.size).toBe(0)
    // 빌드 결과에 없는 것을 가리키는 주소(기존 파일을 그대로 쓴다)와 data:, 전체 주소는 막지 않는다
    const ok = sdkDist({ 'v1/payment.js': 'x', 'v1/payment.css': `.a{background:url(./already-in-root.svg)}.b{background:url(data:image/png;base64,AA)}.c{background:url(https://shop.example.com/_kk/${A}/v1/logo-v3.svg)}`, 'v1/logo-v3.svg': '<svg/>' })
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd: ok.cwd })).code).toBe(0)
  })
  it('FM-12i 재심사에서 뚫린 변형: /로 시작하는 주소, ?v=가 붙은 주소, ./ 없는 주소도 빌드 결과의 파일을 가리키면 막는다', async () => {
    const CSS = '/v1/payment.css'
    const ctx = makeCtx({ config: { routing: { mode: 'files', files: [SDK, CSS] } } })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    ctx.site.rootFiles.set(CSS, { body: 'a{}' })
    const cases: [string, string, string, string][] = [
      ['x', '.a{background:url(/v1/logo-v3.svg)}', 'v1/logo-v3.svg', 'v1/payment.css → /v1/logo-v3.svg'],
      ['x', '.a{background:image-set("badge.png" 1x)}', 'v1/badge.png', 'v1/payment.css → badge.png'],
      ['new URL("./config.json?v=3", me)', 'a{}', 'v1/config.json', 'v1/payment.js → ./config.json'],
      ['new URL("/v1/abs.json", me)', 'a{}', 'v1/abs.json', 'v1/payment.js → /v1/abs.json'],
      ['new URL("locales/ko.json", me)', 'a{}', 'v1/locales/ko.json', 'v1/payment.js → locales/ko.json'],
      ['x', '.a{background:URL( "../v1/font.woff2#x" )}', 'v1/font.woff2', 'v1/payment.css → ../v1/font.woff2'],
    ]
    for (const [js, css, extra, shown] of cases) {
      const { cwd } = sdkDist({ 'v1/payment.js': js, 'v1/payment.css': css, [extra]: 'data' })
      const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
      expect(r.code, shown).toBe(2)
      expect(r.err).toContain(shown)
    }
    expect(ctx.storage.releases.size).toBe(0)
    // 전체 주소를 둘로 나눠 쓴 것(base + "heavy.js")도 막는다. 글자만으로는 ./ 없는 상대 주소와 구분할 수 없다. 한 덩어리로 쓰면 통과한다
    const joined = sdkDist({ 'v1/payment.js': `const b="https://shop.example.com/_kk/c3d4e5f/v1/";import(b+"heavy.js")`, 'v1/payment.css': 'a{}', 'v1/heavy.js': 'x' })
    expect((await cli(ctx, 'canary --preview --id c3d4e5f --skip-build', { cwd: joined.cwd })).code).toBe(2)
    const whole = sdkDist({ 'v1/payment.js': 'import("https://shop.example.com/_kk/c3d4e5f/v1/heavy.js")', 'v1/payment.css': 'a{}', 'v1/heavy.js': 'x' })
    expect((await cli(ctx, 'canary --preview --id c3d4e5f --skip-build', { cwd: whole.cwd })).code).toBe(0)
    // 빌드 결과에 없는 것을 가리키는 글자는 막지 않는다 (버전 문자열, 다른 사이트의 경로)
    const ok = sdkDist({ 'v1/payment.js': 'const v="2.1.0";fetch("/api/pay");const t="text/css"', 'v1/payment.css': 'a{}', 'v1/README.txt': 'doc' })
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd: ok.cwd })).code).toBe(0)
  })
  it('FM-12j 두 번째 재심사에서 뚫린 것: minify한 JS, 이스케이프와 퍼센트 인코딩, 내 사이트 맨 위의 전체 주소, 조각 안의 /로 시작하는 주소', async () => {
    const CSS = '/v1/payment.css'
    const ctx = makeCtx({ config: { routing: { mode: 'files', files: [SDK, CSS] } } })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    ctx.site.rootFiles.set(CSS, { body: 'a{}' })
    const base = `https://shop.example.com/_kk/${A}/`
    const cases: [string, Record<string, string>][] = [
      ['./config.json', { 'v1/payment.js': 'var a={label:"Pay now",url:"./config.json"}', 'v1/config.json': '{}' }],
      ['/v1/j33.json', { 'v1/payment.js': 'fetch("\\/v1\\/j33.json")', 'v1/j33.json': '{}' }],
      ['locales/ko.json', { 'v1/payment.js': `const b="${base}";new URL("locales/ko.json", me)`, 'v1/locales/ko.json': '{}' }],
      ['https://shop.example.com/v1/c13.svg', { 'v1/payment.css': 'a{background:url(https://shop.example.com/v1/c13.svg)}', 'v1/c13.svg': '<svg/>' }],
      ['/v1/abs.json', { 'v1/payment.js': `import("${base}v1/chunks/heavy.js")`, 'v1/chunks/heavy.js': 'fetch("/v1/abs.json")', 'v1/abs.json': '{}' }],
    ]
    for (const [shown, files] of cases) {
      const { cwd } = sdkDist({ 'v1/payment.js': 'x', 'v1/payment.css': 'a{}', ...files })
      const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
      expect(r.code, shown).toBe(2)
      expect(r.err, shown).toContain(shown)
    }
    // 조각 안의 상대 주소는 릴리스 폴더에서 풀리므로 막지 않는다. 전체 주소 한 덩어리도 맞다
    const ok = sdkDist({ 'v1/payment.js': `import("${base}v1/chunks/heavy.js");fetch("${base}v1/data.json")`, 'v1/payment.css': `a{background:url("${base}v1/logo.svg")}`, 'v1/chunks/heavy.js': 'import("./more.js");fetch("../data.json")', 'v1/chunks/more.js': 'x', 'v1/data.json': '{}', 'v1/logo.svg': '<svg/>' })
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd: ok.cwd })
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
  })

  it('FM-12l 세 번째 재심사에서 뚫린 것: 프로토콜 없는 내 사이트 주소, 릴리스 폴더의 HTML. 도구가 주석에 적는 LEGAL.txt는 막지 않는다', async () => {
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    for (const ref of ['//shop.example.com/v1/p2.json', 'http://shop.example.com/v1/p2.json']) {
      const { cwd } = sdkDist({ 'v1/payment.js': `fetch("${ref}")`, 'v1/p2.json': '{}' })
      const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
      expect(r.code, ref).toBe(2)
      expect(r.err).toContain(ref)
    }
    const page = sdkDist({ 'v1/payment.js': `f.src="https://shop.example.com/_kk/${A}/v1/pay-frame.html"`, 'v1/pay-frame.html': '<html></html>' })
    const blocked = await cli(ctx, `canary --id ${A} --skip-build`, { cwd: page.cwd })
    expect(blocked.code).toBe(2)
    expect(blocked.err).toContain('빌드 결과에 HTML이 있다: v1/pay-frame.html')
    const legal = sdkDist({ 'v1/payment.js': '/*! For license information please see payment.js.LEGAL.txt */x', 'v1/payment.js.LEGAL.txt': 'MIT', 'v1/payment.js.map': '{}' })
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd: legal.cwd })).code).toBe(0)
  })

  it('FM-12k 이름에 공백이나 한글이 있는 파일은 올리지 않는다. 릴리스 폴더에서 400으로 거절된다 (실제 CloudFront에서 찾은 것)', async () => {
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    for (const name of ['v1/card icons.svg', 'v1/약관.json']) {
      const { cwd } = sdkDist({ 'v1/payment.js': 'x', [name]: 'data' })
      const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
      expect(r.code).toBe(2)
      expect(r.err).toContain(`주소에서 %로 바뀌는 글자가 있다: ${name}`)
      expect(r.err).toContain('build.exclude')
    }
    expect(ctx.storage.releases.size).toBe(0)
  })
  it('FM-12e 조각을 도메인 없는 주소나 다른 릴리스의 주소로 부르면 막고, KKANARI_BASE를 쓰라고 알려 준다', async () => {
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    for (const body of [`import("/_kk/${A}/v1/chunk-new.js")`, `import("https://shop.example.com/_kk/${B}/v1/chunk-new.js")`]) {
      const { cwd } = sdkDist({ 'v1/payment.js': body, 'v1/chunk-new.js': 'x' })
      const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
      expect(r.code).toBe(2)
      expect(r.err).toContain(`KKANARI_BASE(https://shop.example.com/_kk/${A}/)`)
      expect(r.err).toContain('output.publicPath')
    }
    expect(ctx.storage.releases.size).toBe(0)
  })
  it('FM-12f siteUrl이 없으면 전체 주소를 만들 수 없다. 조각이 있으면 막고 siteUrl을 적으라고 한다', async () => {
    const ctx = makeCtx({ config: { ...FILES, provider: { ...baseConfig.provider, siteUrl: undefined } } })
    const { cwd } = sdkDist({ 'v1/payment.js': 'x', 'v1/c.js': 'x' })
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('provider.siteUrl')
  })
  it('FM-12g 빌드에는 전체 주소를 넘긴다 (spa는 전처럼 도메인 없는 주소)', async () => {
    const ctx = makeCtx({ config: { ...FILES, build: { command: 'node -e "require(\'fs\').mkdirSync(\'dist/v1\',{recursive:true});require(\'fs\').writeFileSync(\'dist/v1/payment.js\',process.env.KKANARI_BASE)"', outDir: 'dist' } } })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const cwd = mkdtempSync(join(tmpdir(), 'kkanari-sdk-'))
    const r = await cli(ctx, `canary --id ${A} --weight 100`, { cwd })
    expect(r.code).toBe(0)
    expect(ctx.storage.bodies.get(`${A}/v1/payment.js`)?.toString()).toBe(`https://shop.example.com/_kk/${A}/`)
  })
  it('FM-12c 쓰지 않는 파일을 build.exclude에 적으면 통과한다', async () => {
    const ctx = makeCtx({ config: { ...FILES, build: { ...baseConfig.build, exclude: ['v1/unused.js'] } } })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const { cwd } = sdkDist({ 'v1/payment.js': 'x', 'v1/unused.js': 'y' })
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd })).code).toBe(0)
  })
  it('FM-13 기존 파일이 버킷에 없으면 시작하지 않는다', async () => {
    const { ctx, cwd } = setup(A)
    ctx.storage.root = null
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain(`버킷에 ${SDK}이 없다`)
  })

  it('FM-14 미리 보기: 주소에 ?__canary=<id>를 붙인 요청만 그 버전을 받는다', async () => {
    const { ctx, cwd } = setup(B)
    expect((await cli(ctx, `canary --preview --id ${B} --skip-build`, { cwd })).code).toBe(0)
    expect((await text(ctx, SDK)).body).toBe('console.log("old")')
    const pv = await text(ctx, `${SDK}?__canary=${B}`)
    expect(pv.status).toBe(200)
    expect(pv.body).toBe(`console.log(${JSON.stringify(B)})`)
    expect(pv.headers['x-canary-channel']).toBe('preview')
    // 미리 보기를 끄면 그 주소는 404다. 기존 파일을 새 버전인 것처럼 주지 않는다
    expect((await cli(ctx, `preview rm ${B}`)).code).toBe(0)
    const gone = await ctx.fetch(`https://shop.example.com${SDK}?__canary=${B}`)
    expect(gone.status).toBe(404)
    expect((await ctx.fetch(`https://shop.example.com${SDK}?__canary=typo123`)).status).toBe(404)
    expect((await text(ctx, `${SDK}?__canary=stable`)).body).toBe('console.log("old")')
  })

  it('FM-15 finish는 그 주소의 기존 파일이 바뀐 뒤에만 끝낸다', async () => {
    const { ctx, cwd } = setup(A)
    await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
    const early = await cli(ctx, `finish ${A} --yes`)
    expect(early.code).toBe(3)
    expect(early.err).toContain(`${SDK}이 그대로다`)
    ctx.storage.deployRoot()
    expect((await cli(ctx, `finish ${A} --yes`)).code).toBe(0)
  })

  it('FM-16 doctor는 화면 대신 그 주소를 받아 본다', async () => {
    const { ctx, cwd } = setup(A)
    await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
    const r = await cli(ctx, 'doctor')
    expect(r.out + r.err).toContain(`카나리 ${A}의 ${SDK}을 받았다`)
    expect(r.out + r.err).not.toContain('깊은 주소')
  })

  it('FM-17 doctor는 CORS 헤더가 붙는지 본다. 브라우저가 붙이는 요청 헤더가 있을 때 빠지면 알린다 (실제 CloudFront에서 찾은 것)', async () => {
    const { ctx } = setup(A)
    // 헤더가 없다: <script src>로는 된다고 알려만 준다
    const none = await cli(ctx, 'doctor --json')
    expect(JSON.parse(none.out).findings.find((f: { id: string }) => f.id === 'site.cors')).toMatchObject({ level: 'info' })
    // Managed-SimpleCORS: Origin만 보내면 붙고, priority가 있으면 빠진다
    ctx.site.cors = 'simple'
    const simple = JSON.parse((await cli(ctx, 'doctor --json')).out).findings.find((f: { id: string }) => f.id === 'site.cors')
    expect(simple.level).toBe('warn')
    expect(simple.message).toContain('priority')
    expect(simple.fix).toContain('Managed-CORS-With-Preflight')
    // 요청 헤더를 허용하는 정책
    ctx.site.cors = 'full'
    expect(JSON.parse((await cli(ctx, 'doctor --json')).out).findings.find((f: { id: string }) => f.id === 'site.cors')).toMatchObject({ level: 'ok' })
  })

  it('FM-18 화면을 나누는 설치(spa)에서는 CORS를 보지 않는다', async () => {
    const ctx = makeCtx()
    const r = JSON.parse((await cli(ctx, 'doctor --json')).out)
    expect(r.findings.some((f: { id: string }) => f.id === 'site.cors')).toBe(false)
  })
})
