import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { A, baseConfig, cli, makeCtx } from './helpers.js'
// @ts-expect-error 예제의 빌드 스크립트다 (타입 없음)
import { build } from '../../../examples/bundlers/build.mjs'

/**
 * 계획 8-2: 빌드 도구를 가리지 않는다. 어떤 도구로 만들었는지가 아니라 빌드 결과를 보고 판단한다.
 * examples/bundlers의 같은 소스를 도구 넷으로 실제로 빌드해 가짜 사이트(실제 엣지 함수)에 내보낸다.
 */
const TOOLS = ['vite', 'webpack', 'rollup', 'esbuild'] as const
const SITE = baseConfig.provider.siteUrl as string
const SDK = '/v1/payment.js'
const FILES = { routing: { mode: 'files' as const, files: [SDK] } }

const walk = (dir: string, rel = ''): string[] => readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, join(rel, e.name)) : [join(rel, e.name)]))

async function built(tool: string, kind: string, base: string): Promise<{ cwd: string; files: string[] }> {
  const cwd = mkdtempSync(join(tmpdir(), `kk-${tool}-`))
  await build(tool, kind, join(cwd, 'dist'), base)
  return { cwd, files: walk(join(cwd, 'dist')).sort() }
}

describe('화면(spa): 도구 넷 모두 KKANARI_BASE만 쓰면 된다', () => {
  for (const tool of TOOLS) {
    it(`BT-spa ${tool}: 카나리가 시작되고, 화면과 조각이 릴리스 폴더에서 온다`, async () => {
      const base = `/_kk/${A}/`
      const { cwd, files } = await built(tool, 'spa', base)
      expect(files).toContain('index.html')
      const ctx = makeCtx()
      const r = await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
      expect(r.err).toBe('')
      expect(r.code).toBe(0)
      // 방문자가 받는 화면의 스크립트는 모두 릴리스 폴더를 가리킨다
      const page = await ctx.site.fetch(`${SITE}/`)
      const scripts = [...page.body.toString().matchAll(/<script[^>]*\ssrc=(?:"([^"]+)"|([^\s>]+))/g)].map((m) => (m[1] ?? m[2]) as string)
      expect(scripts.length).toBeGreaterThan(0)
      for (const src of scripts) {
        expect(src.startsWith(base)).toBe(true)
        expect((await ctx.site.fetch(`${SITE}${src}`)).status).toBe(200)
      }
      // 나중에 불러오는 조각도 릴리스 폴더에 있다
      const lazy = files.filter((f) => f.endsWith('.js') && !scripts.some((s) => s.endsWith(f)))
      for (const f of lazy) expect((await ctx.site.fetch(`${SITE}${base}${f}`)).status).toBe(200)
      // 조각이 있는 빌드는 조각을 릴리스 폴더에서 찾는다: 전체 경로(webpack)이거나 시작 파일 기준 상대 주소(ESM)
      if (lazy.length && tool === 'webpack') expect(readFileSync(join(cwd, 'dist', scripts[0]!.slice(base.length)), 'utf8')).toContain(base)
    }, 60_000)
  }
})

describe('고정 주소 파일(files): 파일 하나짜리 SDK는 도구 넷 모두 된다', () => {
  for (const tool of TOOLS) {
    it(`BT-single ${tool}`, async () => {
      const { cwd, files } = await built(tool, 'sdk-single', `${SITE}/_kk/${A}/`)
      expect(files).toEqual(['v1/payment.js'])
      const ctx = makeCtx({ config: FILES })
      ctx.site.rootFiles.set(SDK, { body: 'old' })
      const r = await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
      expect(r.err).toBe('')
      expect(r.code).toBe(0)
      const got = await ctx.site.fetch(`${SITE}${SDK}`)
      expect(got.headers['x-canary-release']).toBe(A)
      expect(got.body.toString()).toContain('2.0.0')
    }, 60_000)
  }
})

describe('고정 주소 파일(files): 조각을 나누는 SDK', () => {
  for (const tool of ['webpack', 'esbuild'] as const) it(`BT-chunk ${tool}: publicPath에 KKANARI_BASE를 주면 조각을 카나리 폴더의 전체 주소로 부른다. 통과한다`, async () => {
    const base = `${SITE}/_kk/${A}/`
    const { cwd, files } = await built(tool, 'sdk', base)
    const chunks = files.filter((f) => f.startsWith('v1/chunks/'))
    expect(chunks.length).toBe(1)
    expect(readFileSync(join(cwd, 'dist/v1/payment.js'), 'utf8')).toContain(base)
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const r = await cli(ctx, `canary --id ${A} --weight 100 --skip-build`, { cwd })
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    // 조각은 주소 그대로 나가고, 버킷 맨 위에는 없다
    expect((await ctx.site.fetch(`${base}${chunks[0]}`)).body.toString()).toContain('paid')
    expect((await ctx.site.fetch(`${SITE}/${chunks[0]}`)).body.toString()).not.toContain('paid')
  }, 60_000)

  it('BT-chunk webpack: publicPath를 주지 않으면(도메인 없는 주소) 막는다', async () => {
    const { cwd } = await built('webpack', 'sdk', '/')
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('output.publicPath')
    expect(ctx.storage.releases.size).toBe(0)
  }, 60_000)

  it('BT-chunk esbuild: publicPath를 주지 않으면 상대 주소가 된다. 막는다', async () => {
    const { cwd } = await built('esbuild', 'sdk', '')
    const ctx = makeCtx({ config: FILES })
    ctx.site.rootFiles.set(SDK, { body: 'old' })
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain('적어 둔 파일이 조각을 상대 주소로 부른다')
  }, 60_000)

  for (const tool of ['vite', 'rollup'] as const) {
    it(`BT-chunk ${tool}: ESM으로 나눈 조각은 상대 주소로 불린다. 카나리 방문자에게만 깨지므로 시작하기 전에 막는다`, async () => {
      const { cwd, files } = await built(tool, 'sdk', `${SITE}/_kk/${A}/`)
      expect(files.some((f) => f.startsWith('v1/chunks/'))).toBe(true)
      const ctx = makeCtx({ config: FILES })
      ctx.site.rootFiles.set(SDK, { body: 'old' })
      const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
      expect(r.code).toBe(2)
      expect(r.err).toContain('적어 둔 파일이 조각을 상대 주소로 부른다: v1/payment.js → ./chunks/')
      expect(ctx.storage.releases.size).toBe(0)
      expect(ctx.store.channel?.canary ?? null).toBeNull()
    }, 60_000)
  }
})
