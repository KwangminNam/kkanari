import { describe, expect, it } from 'vitest'
import { withConfig } from '../src/cli.js'
import { A, B, cli, live, makeCtx, makeDist } from './helpers.js'

/** 안내된 명령은 그대로 쳐서 처음 뜻대로 된다 (알파 심사 A8, A11, A12) */

const meta = (id: string) => ({ id, app: 'shop', createdAt: new Date().toISOString(), actor: 't', files: 3, bytes: 3, digest: 'x' })
const guided = (text: string) => /kkanari canary [^\n]+/.exec(text.slice(text.indexOf('확인한 뒤')))?.[0] ?? null

describe('A8 --release도 사이트 주소로 받아 본 뒤에만 나간다', () => {
  it('G-01 파일을 못 받아 멈춘 뒤 안내된 명령을 그대로 치면, 원인을 고치기 전에는 또 멈춘다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    // 사이트가 릴리스 파일 대신 index.html을 준다 (오리진이 다른 버킷이거나 사내 배포가 폴더를 지웠다)
    const real = ctx.fetch
    let broken = true
    ctx.fetch = async (url, h) => (broken && url.includes(`/_kk/${A}/`) ? { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<!doctype html><html></html>') } : real(url, h))
    const first = await cli(ctx, `canary --id ${A} --skip-build --weight 50`, { cwd })
    expect(first.code).toBe(3)
    const again = guided(first.err)
    expect(again).toBe(`kkanari canary --release ${A} --weight 50`)
    const second = await cli(ctx, again!)
    expect(second.code).toBe(3)
    expect(second.err).toContain('사이트 주소로 받지 못했다')
    expect(ctx.store.channel!.canary).toBe(null)
    // 원인을 고치면 같은 명령으로 된다
    broken = false
    expect((await cli(ctx, again!)).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 50 })
  })
  it('G-02 JS와 CSS를 모두 본다. 하나만 깨져도 멈춘다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const real = ctx.fetch
    ctx.fetch = async (url, h) => (url.endsWith('/assets/main.css') ? { status: 403, headers: {}, body: Buffer.from('') } : real(url, h))
    const r = await cli(ctx, `canary --id ${A} --skip-build --weight 5`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain('main.css')
    expect(ctx.store.channel!.canary).toBe(null)
  })
})

describe('--release: 버킷에서 파일이 빠진 릴리스는 내보내지 않는다 (실제 AWS에서 찾음)', () => {
  it('G-03 올릴 때 적어 둔 파일 수와 지금 있는 파일 수가 다르면 멈춘다', async () => {
    const ctx = makeCtx()
    expect((await cli(ctx, `canary --id ${A} --skip-build --weight 5`, { cwd: makeDist(A).cwd })).code).toBe(0)
    await cli(ctx, `rollback ${A}`)
    // 누가 JS 하나를 지웠다(사내 배포의 sync --delete 등). 있는 파일만 받아 보면 이것을 놓친다
    ctx.storage.releases.get(A)!.delete('assets/main.js')
    const r = await cli(ctx, `canary --release ${A} --weight 50`)
    expect(r.code).toBe(3)
    expect(r.err).toContain('파일 4개 중 3개만 있다')
    expect(r.last).toBe('방문자: 모두 사내 배포를 본다 (앱 shop)')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('G-04 fix와 preview add도 같은 릴리스를 거절한다', async () => {
    const ctx = makeCtx({ config: { segments: { qa: { header: { name: 'x-qa', value: '1' } } } } })
    expect((await cli(ctx, `canary --id ${A} --skip-build --weight 5`, { cwd: makeDist(A).cwd })).code).toBe(0)
    await cli(ctx, `rollback ${A}`)
    ctx.storage.releases.get(A)!.delete('assets/main.js')
    for (const cmd of [`fix qa ${A}`, `preview add ${A}`]) {
      const r = await cli(ctx, cmd)
      expect(r.code, cmd).toBe(3)
      expect(r.err, cmd).toContain('3개만 있다')
    }
  })
})

describe('A11 안내가 처음 준 옵션을 빠뜨리지 않는다', () => {
  it('G-10 내용이 달라 거절되면: 새 이름으로 올리는 안내에 --weight가 있다', async () => {
    const ctx = makeCtx()
    await cli(ctx, `canary --id ${A} --skip-build --weight 20`, { cwd: makeDist(A).cwd })
    await cli(ctx, `rollback ${A}`)
    const other = makeDist(A, { 'assets/main.js': 'console.log("changed")' })
    const r = await cli(ctx, `canary --id ${A} --skip-build --weight 20`, { cwd: other.cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain('kkanari canary --id <새 이름> --weight 20')
  })
  it('G-11 교체하려다 파일을 못 받으면: 안내에 --replace가 있고, 그대로 치면 교체된다', async () => {
    const ctx = makeCtx({ channel: live(B, 10) })
    const { cwd } = makeDist(A)
    const real = ctx.fetch
    let broken = true
    ctx.fetch = async (url, h) => (broken && url.includes(`/_kk/${A}/`) ? { status: 403, headers: {}, body: Buffer.from('') } : real(url, h))
    const first = await cli(ctx, `canary --id ${A} --skip-build --plan fast --replace`, { cwd })
    expect(first.code, first.err).toBe(2)
    const r = await cli(ctx, `canary --id ${A} --skip-build --weight 7 --replace`, { cwd })
    expect(r.code).toBe(3)
    const again = guided(r.err)
    expect(again).toBe(`kkanari canary --release ${A} --weight 7 --replace`)
    expect(r.last).toContain(`방문자: 아직 10%가 카나리 ${B}`)
    broken = false
    expect((await cli(ctx, again!)).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 7 })
  })
  it('G-12 없는 릴리스를 --release로 주면: 새로 올리는 안내에 --weight와 --replace가 있다', async () => {
    const r = await cli(makeCtx({ channel: live(B, 10) }), `canary --release ${A} --weight 3 --replace`)
    expect(r.code).toBe(3)
    expect(r.err).toContain(`kkanari canary --id ${A} --weight 3 --replace`)
  })
})

describe('A12 --config로 시작하면 안내에도 --config가 있다', () => {
  it('G-20 canary의 "다음" 안내', async () => {
    const ctx = makeCtx()
    const r = await cli(ctx, `canary --id ${A} --skip-build --weight 5 --config admin.config.ts`, { cwd: makeDist(A).cwd })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`kkanari --config admin.config.ts rollback ${A}`)
    expect(r.out).toContain(`kkanari --config admin.config.ts set <비율> ${A}`)
    expect(r.out).not.toMatch(/kkanari (rollback|set|finish) /)
  })
  it('G-21 안내된 명령은 그대로 쳐진다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const s = await cli(ctx, 'status --config admin.config.ts')
    const cmd = /kkanari --config admin\.config\.ts rollback \S+/.exec(s.out)![0]
    expect((await cli(ctx, cmd)).code).toBe(0)
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('G-22 오류의 안내, --json의 next, ID가 틀렸을 때의 안내에도 붙고 두 번 붙지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const wrong = await cli(ctx, `rollback ${B} --config admin.config.ts`)
    expect(wrong.err).toContain(`이 카나리를 끄려면: kkanari --config admin.config.ts rollback ${A}\n`)
    const j = JSON.parse((await cli(ctx, 'status --json --config admin.config.ts')).out)
    for (const cmd of j.next) expect(cmd).toMatch(/^kkanari --config admin\.config\.ts /)
  })
  it('G-23 문장 속의 명령에도 붙고, 공백이 든 경로는 따옴표로 감싼다', () => {
    expect(withConfig('끄려면 kkanari rollback을 쓴다', 'a.ts')).toBe('끄려면 kkanari --config a.ts rollback을 쓴다')
    expect(withConfig('kkanari status', 'my app/k.ts')).toBe("kkanari --config 'my app/k.ts' status")
    expect(withConfig('kkanari --help', 'a.ts')).toBe('kkanari --help')
    expect(withConfig('kkanari status', undefined)).toBe('kkanari status')
  })
  it('G-24 없는 명령 kkanari init을 권하지 않는다', async () => {
    const { loadConfig, findConfigPath } = await import('../src/load-config.js')
    let message = ''
    try {
      await loadConfig(findConfigPath('/nonexistent-kkanari', undefined))
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toContain('설정 파일')
    expect(message).not.toContain('kkanari init')
  })
})
