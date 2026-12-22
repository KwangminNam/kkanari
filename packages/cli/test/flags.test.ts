import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { BOOLEAN_FLAGS, COMMAND_FLAGS, checkFlags, nearest } from '../src/flags.js'

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))

function run(args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('node', [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_NO_WARNINGS: '1' } })
    return { code: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string }
    return { code: err.status, stdout: err.stdout, stderr: err.stderr }
  }
}

describe('옵션 검사 (F)', () => {
  it('F-01 모르는 옵션은 거절하고 비슷한 이름을 알려 준다', () => {
    const m = checkFlags('rollback', { dryrun: true })
    expect(m).toContain('--dryrun')
    expect(m).toContain('--dry-run')
    expect(m).toContain('아무것도 바꾸지 않았다')
    expect(checkFlags('finish', { 'dry_run': true })).toContain('--dry-run')
    expect(checkFlags('canary', { wieght: '5' })).toContain('--weight')
    expect(checkFlags('canary', { 'skipbuild': true })).toContain('--skip-build')
  })
  it('F-02 다른 명령의 옵션이면 어느 명령 것인지 알려 준다', () => {
    const m = checkFlags('set', { reason: 'x' })
    expect(m).toContain('rollback')
    expect(checkFlags('status', { weight: '5' })).toContain('canary')
  })
  it('F-03 받는 옵션은 통과한다', () => {
    expect(checkFlags('canary', { weight: '5', release: 'abc1234', 'skip-build': true, replace: true, json: true })).toBeNull()
    expect(checkFlags('finish', { 'dry-run': true, yes: true, config: 'a.ts', force: true })).toBeNull()
    expect(checkFlags('rollback', { reason: '오류', force: true })).toBeNull()
    expect(checkFlags('history', { limit: '10' })).toBeNull()
  })
  it('F-04 값이 필요한 옵션에 값이 없거나 비었으면 거절한다', () => {
    expect(checkFlags('canary', { release: true })).toContain('값이 필요하다')
    expect(checkFlags('canary', { release: '' })).toContain('값이 필요하다')
    expect(checkFlags('rollback', { reason: '  ' })).toContain('값이 필요하다')
    expect(checkFlags('status', { config: true })).toContain('값이 필요하다')
  })
  it('F-05 값을 받지 않는 옵션에 값을 주면 거절한다', () => {
    expect(checkFlags('canary', { replace: 'no' })).toContain('값을 받지 않는다')
    expect(checkFlags('rollback', { 'dry-run': 'false' })).toContain('값을 받지 않는다')
  })
  it('F-06 모르는 명령은 판단하지 않는다 (명령 이름 오류가 먼저다)', () => {
    expect(checkFlags('nope', { whatever: true })).toBeNull()
  })
  it('F-07 비슷한 이름 찾기는 너무 다르면 권하지 않는다', () => {
    expect(nearest('dryrun', ['dry-run', 'json'])).toBe('dry-run')
    expect(nearest('forse', ['force', 'print'])).toBe('force')
    expect(nearest('banana', ['dry-run', 'json', 'yes'])).toBeNull()
  })
  it('F-08 실행되는 명령은 모두 옵션 목록이 있다 (새 명령을 넣고 목록을 빠뜨리면 검사 없이 실행된다)', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8')
    const names = [...src.matchAll(/^ {6}case '([a-z]+)': \{/gm)].map((m) => m[1] as string)
    expect(names.sort()).toEqual(Object.keys(COMMAND_FLAGS).sort())
  })
  it('F-09 소스가 읽는 옵션은 모두 목록에 있다 (읽기만 하고 목록에 없으면 늘 거절된다)', () => {
    const known = new Set([...BOOLEAN_FLAGS, 'config', ...Object.values(COMMAND_FLAGS).flatMap((s) => s.value)])
    const src = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8')
    const used = [
      ...[...src.matchAll(/(?<![\/])flags\.([a-zA-Z]+)\b/g)].map((m) => m[1] as string),
      ...[...src.matchAll(/flags\['([a-z-]+)'\]/g)].map((m) => m[1] as string),
    ]
    expect(used.length).toBeGreaterThan(8)
    for (const n of used) expect(known.has(n), `--${n}`).toBe(true)
  })
})

describe('옵션 오타로는 아무 일도 일어나지 않는다 (실제 실행 파일)', () => {
  // 설정 파일이 없는 폴더에서 돌린다. 옵션 검사가 설정 읽기보다 먼저여야 종료 코드 2와 이 메시지가 나온다
  const cases: string[][] = [
    ['rollback', '--dryrun'],
    ['finish', '--dryrun'],
    ['rollback', '--dry_run'],
    ['canary', '--wieght', '100'],
    ['set', '100', '--force'],
    ['finish', '--yse'],
  ]
  for (const args of cases) {
    it(`F-10 kkanari ${args.join(' ')} → 종료 코드 2`, () => {
      const r = run(args)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('없는 옵션이다')
      expect(r.stderr).toContain('아무것도 바꾸지 않았다')
    })
  }
  it('F-11 --json이면 같은 내용을 JSON으로 준다', () => {
    const r = run(['rollback', '--dryrun', '--json'])
    expect(r.code).toBe(2)
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exitCode: 2 })
  })
  it('F-12 도움말과 모르는 명령은 그대로다', () => {
    expect(run(['--help']).code).toBe(0)
    const r = run(['nope', '--x'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('모르는 명령')
  })
})
