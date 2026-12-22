import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { deploy, resolveReleaseId } from '../src/commands/deploy.js'
import { collectFiles, globToRegExp, verifyOutput } from '../src/commands/files.js'
import { list, prune } from '../src/commands/releases.js'
import { runAction } from '../src/commands/run.js'
import { status, tick, watch } from '../src/commands/tick.js'
import type { ChannelState } from '@kkanari/edge'
import { CANARY, MIN, STABLE, makeCtx, makeDist } from './helpers.js'

const idle: ChannelState = { stable: STABLE, canary: null, weight: 0, salt: STABLE, previews: [], segments: [], fixed: {} }
const at = (weight: number): ChannelState => ({ stable: STABLE, canary: CANARY, weight, salt: CANARY, previews: [], segments: [], fixed: {} })
const guard = {
  provider: { type: 'sentry', org: 'o', project: 'p' },
  rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
} as const

function ok<T>(r: { ok: true; data: T } | { ok: false; exitCode: number; message: string }): T {
  if (!r.ok) throw new Error(`종료 코드 ${r.exitCode}: ${r.message}`)
  return r.data
}

describe('배포 (D)', () => {
  it('D-01 빌드 결과를 올리고 canary를 시작한다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    const data = ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    expect(data).toMatchObject({ release: CANARY, uploaded: 5, skipped: 0 })
    expect(ctx.store.state).toEqual(at(5))
    expect(ctx.storage.metas.get(CANARY)).toMatchObject({ id: CANARY, files: 5, actor: 'tester' })
    expect(ctx.storage.rollout).toMatchObject({ canary: CANARY, phase: 'progressing', step: 0 })
    expect(ctx.notifier.types()).toEqual(['deployed'])
    expect(ctx.storage.mirror).toBe(STABLE) // stable은 그대로
  })
  it('D-02 빌드가 실패하면 아무것도 바꾸지 않는다', async () => {
    const ctx = makeCtx({ releases: [STABLE], config: { build: { command: 'exit 3', outDir: 'dist' } } })
    const { cwd } = makeDist(CANARY)
    const r = await deploy(ctx, { cwd, release: CANARY })
    expect(r).toMatchObject({ ok: false, exitCode: 1 })
    expect(ctx.store.writes).toBe(0)
    expect(ctx.storage.releases.has(CANARY)).toBe(false)
  })
  it('빌드 명령에 KKANARI_BASE와 KKANARI_RELEASE를 넘긴다', async () => {
    const ctx = makeCtx({
      releases: [STABLE],
      config: { build: { command: 'printf "%s %s" "$KKANARI_BASE" "$KKANARI_RELEASE" > dist/env.txt', outDir: 'dist' } },
    })
    const { cwd, outDir } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, release: CANARY }))
    const files = await collectFiles(outDir)
    expect(files.map((f) => f.path)).toContain('env.txt')
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(join(outDir, 'env.txt'), 'utf8')).toBe(`/releases/${CANARY}/ ${CANARY}`)
  })
  it('D-03 index.html이 없으면 종료 코드 2', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd, outDir } = makeDist(CANARY)
    rmSync(join(outDir, 'index.html'))
    const r = await deploy(ctx, { cwd, skipBuild: true, release: CANARY })
    expect(r).toMatchObject({ ok: false, exitCode: 2 })
    expect(ctx.storage.releases.has(CANARY)).toBe(false)
  })
  it('D-04 자산 주소가 릴리스 폴더를 가리키지 않으면 종료 코드 2와 원인 안내', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY, {
      'index.html': '<script type="module" src="/assets/main.js"></script><link rel="stylesheet" href="./assets/main.css">',
    })
    const r = await deploy(ctx, { cwd, skipBuild: true, release: CANARY })
    expect(r).toMatchObject({ ok: false, exitCode: 2 })
    if (!r.ok) {
      expect(r.message).toContain('/assets/main.js')
      expect(r.message).toContain('플러그인')
    }
    expect(ctx.store.writes).toBe(0)
  })
  it('D-04 외부 주소와 아이콘 링크는 문제 삼지 않는다', async () => {
    const { outDir } = makeDist(CANARY, {
      'index.html': `<script src="https://cdn.example.com/a.js"></script><script src="//x.com/b.js"></script><link rel="icon" href="/favicon.ico"><script src="/releases/${CANARY}/assets/main.js"></script><img src="/logo.png">`,
    })
    expect(await verifyOutput(outDir, await collectFiles(outDir), CANARY, 'releases')).toEqual({ ok: true })
  })
  it('D-05 업로드가 끊기면 트래픽은 그대로고, 다시 실행하면 이어서 끝낸다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    ctx.storage.failUploadAfter = 2
    const r = await deploy(ctx, { cwd, skipBuild: true, release: CANARY })
    expect(r).toMatchObject({ ok: false, exitCode: 1 })
    expect(ctx.store.writes).toBe(0)
    expect(await ctx.storage.getMeta(CANARY)).toBeNull() // 미완성

    ctx.storage.failUploadAfter = null
    const data = ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    expect(data).toMatchObject({ uploaded: 3, skipped: 2 })
    expect(ctx.store.state?.canary).toBe(CANARY)
  })
  it('D-06 진행 중에 다시 배포하면 빌드도 하지 않고 종료 코드 3', async () => {
    const ctx = makeCtx({ channel: at(25), config: { build: { command: 'exit 9', outDir: 'dist' } } })
    const { cwd } = makeDist('e5f6a7b')
    expect(await deploy(ctx, { cwd, release: 'e5f6a7b' })).toMatchObject({ ok: false, exitCode: 3 })
  })
  it('--if-busy: skip은 올리지 않고 성공, preview는 미리 보기로, replace는 교체 (외부 검토 9번)', async () => {
    const skip = makeCtx({ channel: at(25), config: { build: { command: 'exit 9', outDir: 'dist' } } })
    const { cwd } = makeDist('e5f6a7b')
    const r = ok(await deploy(skip, { cwd, release: 'e5f6a7b', ifBusy: 'skip' }))
    expect(r).toMatchObject({ busySkipped: CANARY, uploaded: 0, status: { canary: CANARY, weight: 25 } })
    expect(skip.store.writes).toBe(0)
    expect(skip.storage.releases.has('e5f6a7b')).toBe(false) // 빌드도 하지 않았다

    const preview = makeCtx({ channel: at(25) })
    ok(await deploy(preview, { cwd, skipBuild: true, release: 'e5f6a7b', ifBusy: 'preview' }))
    expect(preview.store.state).toMatchObject({ canary: CANARY, weight: 25, previews: ['e5f6a7b'] })

    const replace = makeCtx({ channel: at(25) })
    ok(await deploy(replace, { cwd, skipBuild: true, release: 'e5f6a7b', ifBusy: 'replace' }))
    expect(replace.store.state).toMatchObject({ canary: 'e5f6a7b', weight: 5 })

    expect(await deploy(makeCtx({ channel: at(25) }), { cwd, skipBuild: true, release: 'e5f6a7b', ifBusy: 'fail' })).toMatchObject({ ok: false, exitCode: 3 })
    // 진행 중인 canary가 없으면 평소처럼 배포한다
    const idleCtx = makeCtx({ releases: [STABLE] })
    ok(await deploy(idleCtx, { cwd, skipBuild: true, release: 'e5f6a7b', ifBusy: 'skip' }))
    expect(idleCtx.store.state?.canary).toBe('e5f6a7b')
  })
  it('알림 전송이 실패해도 명령은 끝까지 하고, 실패를 모아 둔다 (외부 검토 7번)', async () => {
    const { clearNotifyProblems, notifyProblems } = await import('../src/providers/notify.js')
    clearNotifyProblems()
    const ctx = makeCtx({ channel: at(25) })
    ctx.notifier.send = async () => {
      throw new Error('Slack 404')
    }
    const r = await runAction(ctx, { type: 'rollback', reason: '급함' })
    expect(r.ok).toBe(true)
    expect(ctx.store.state?.canary).toBeNull()
    expect(notifyProblems()).toEqual(['rolled-back 알림을 보내지 못했다: Slack 404'])
    clearNotifyProblems()
  })
  it('D-07 --replace는 기존 canary를 버리고 새 릴리스로 시작한다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    const { cwd } = makeDist('e5f6a7b')
    ok(await deploy(ctx, { cwd, skipBuild: true, release: 'e5f6a7b', replace: true }))
    expect(ctx.store.state).toMatchObject({ canary: 'e5f6a7b', weight: 5, salt: 'e5f6a7b' })
    expect(ctx.storage.releases.has(CANARY)).toBe(true) // 폴더는 남는다
  })
  it('D-08 같은 ID: 내용이 같으면 건너뛰고, 다르면 거부한다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd, outDir } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ok(await runAction(ctx, { type: 'rollback', reason: 'test' }))

    const same = ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    expect(same).toMatchObject({ uploaded: 0, skipped: 5 })
    ok(await runAction(ctx, { type: 'rollback', reason: 'test' }))

    writeFileSync(join(outDir, 'assets/main.js'), 'changed')
    const r = await deploy(ctx, { cwd, skipBuild: true, release: CANARY })
    expect(r).toMatchObject({ ok: false, exitCode: 3 })
    if (!r.ok) expect(r.message).toContain('assets/main.js')
    expect(ctx.store.state?.canary).toBeNull()
  })
  it('D-09 허용되지 않는 릴리스 ID', async () => {
    const ctx = makeCtx()
    for (const release of ['Has_Upper', '../x', 'a'.repeat(33), '_stable', '']) {
      const r = await deploy(ctx, { cwd: '/tmp', skipBuild: true, release })
      expect(r.ok, release).toBe(false)
      if (!r.ok) {
        expect(r.exitCode, release).toBe(2)
        expect(r.message, release).toContain('쓸 수 없다')
      }
    }
  })
  it('D-10 첫 배포는 바로 stable이 되고 미러도 만든다', async () => {
    const ctx = makeCtx({ channel: null, releases: [] })
    const { cwd } = makeDist(STABLE)
    const r = await deploy(ctx, { cwd, skipBuild: true, release: STABLE, weight: 100 })
    ok(r)
    expect(ctx.store.state).toEqual(idle)
    expect(ctx.storage.mirror).toBe(STABLE)
    expect(ctx.storage.rollout).toMatchObject({ phase: 'idle', previousStable: null })
  })
  it('D-13 상태가 없는데 stable 미러가 있으면 첫 배포로 처리하지 않는다 (카나리 없이 전체에 나가는 것을 막는다)', async () => {
    const ctx = makeCtx({ channel: null, releases: [STABLE] })
    ctx.storage.mirror = STABLE
    const { cwd } = makeDist(CANARY)
    const r = await deploy(ctx, { cwd, skipBuild: true, release: CANARY })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.exitCode).toBe(3)
      expect(r.message).toContain(`kkanari promote ${STABLE}`)
      expect(r.message).toContain('--first')
    }
    expect(ctx.store.raw).toBeNull()
    expect(ctx.storage.releases.has(CANARY)).toBe(false)
  })
  it('D-14 KVS 값이 손상돼도 같은 이유로 멈춘다. --first면 진행한다', async () => {
    const ctx = makeCtx({ channel: null, releases: [STABLE] })
    ctx.storage.mirror = STABLE
    ctx.store.raw = 'not json {{{'
    const { cwd } = makeDist(CANARY)
    const r = await deploy(ctx, { cwd, skipBuild: true, release: CANARY })
    expect(r.ok).toBe(false)
    expect(ctx.store.raw).toBe('not json {{{')
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY, first: true }))
    expect(ctx.store.state?.stable).toBe(CANARY)
  })
  it('D-15 손상된 상태는 promote로 복구한다', async () => {
    const ctx = makeCtx({ channel: null, releases: [STABLE] })
    ctx.storage.mirror = STABLE
    ctx.store.raw = '{"v":99,"s":"' + STABLE + '"}'
    expect(ctx.store.state).toBeNull()
    ok(await runAction(ctx, { type: 'promote', release: STABLE }))
    expect(ctx.store.state).toMatchObject({ stable: STABLE, canary: null })
  })
  it('D-12 exclude에 맞는 파일은 올리지 않는다', async () => {
    const ctx = makeCtx({ releases: [STABLE], config: { build: { command: 'true', outDir: 'dist', exclude: ['**/*.map'] } } })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    expect([...ctx.storage.releases.get(CANARY)!.keys()]).toEqual(['assets/main.css', 'assets/main.js', 'favicon.ico', 'index.html'])
  })
  it('glob', () => {
    expect(globToRegExp('**/*.map').test('assets/main.js.map')).toBe(true)
    expect(globToRegExp('**/*.map').test('main.js.map')).toBe(true)
    expect(globToRegExp('*.map').test('a/b/c.map')).toBe(true)
    expect(globToRegExp('assets/*.js').test('assets/a/b.js')).toBe(false)
    expect(globToRegExp('*.map').test('map.js')).toBe(false)
  })
  it('D-13 --dry-run은 아무것도 바꾸지 않는다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    ctx.dryRun = true
    const { cwd } = makeDist(CANARY)
    const data = ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    expect(data.status).toMatchObject({ canary: CANARY, weight: 5 }) // 계획은 보여 준다
    expect(ctx.store.state).toEqual(idle)
    expect(ctx.storage.releases.has(CANARY)).toBe(false)
    expect(ctx.storage.rollout).toBeNull()
    expect(ctx.notifier.events).toEqual([])
  })
  it('--preview는 올리기만 하고 트래픽을 주지 않는다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist('pr-42')
    ok(await deploy(ctx, { cwd, skipBuild: true, release: 'pr-42', preview: true }))
    expect(ctx.store.state).toEqual({ ...idle, previews: ['pr-42'] })
    expect(ctx.storage.rollout?.phase ?? 'idle').toBe('idle')
  })
})

describe('릴리스 ID 정하기', () => {
  const g = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' }).toString().trim()
  /** 커밋 하나가 있는 git 저장소 + 빌드 결과 폴더 */
  function repo(): { cwd: string; head: string } {
    const { cwd } = makeDist(CANARY)
    writeFileSync(join(cwd, '.gitignore'), 'node_modules\n')
    writeFileSync(join(cwd, 'app.ts'), 'export const v = 1\n')
    g(cwd, 'init', '-q')
    g(cwd, 'add', '-A')
    g(cwd, 'commit', '-qm', 'v1')
    return { cwd, head: g(cwd, 'rev-parse', '--short=7', 'HEAD') }
  }

  it('깨끗한 저장소면 커밋 해시 7자리', async () => {
    const ctx = makeCtx()
    const { cwd, head } = repo()
    expect(await resolveReleaseId(ctx, { cwd })).toEqual({ id: head, note: null })
  })
  it('커밋하지 않은 변경이 있으면 지문을 붙이고, 같은 변경이면 같은 ID', async () => {
    const ctx = makeCtx()
    const { cwd, head } = repo()
    writeFileSync(join(cwd, 'app.ts'), 'export const v = 2\n')
    const a = await resolveReleaseId(ctx, { cwd })
    expect(a.id).toMatch(new RegExp(`^${head}-[0-9a-f]{6}$`))
    expect(a.note).toContain('커밋하지 않은 변경')
    expect((await resolveReleaseId(ctx, { cwd })).id).toBe(a.id)

    // 변경이 다르면 ID도 다르다 (추적하지 않는 새 파일 포함)
    writeFileSync(join(cwd, 'new.ts'), 'x')
    const b = await resolveReleaseId(ctx, { cwd })
    expect(b.id).not.toBe(a.id)
    writeFileSync(join(cwd, 'new.ts'), 'y')
    expect((await resolveReleaseId(ctx, { cwd })).id).not.toBe(b.id)
  })
  it('모노레포: 앱 폴더 밖(다른 패키지)만 바뀌어도 변경으로 본다', async () => {
    const ctx = makeCtx()
    const root = mkdtempSync(join(tmpdir(), 'kkanari-mono-'))
    execFileSync('mkdir', ['-p', join(root, 'apps/web/dist'), join(root, 'packages/ui')])
    writeFileSync(join(root, 'packages/ui/button.ts'), 'export const b = 1\n')
    writeFileSync(join(root, 'apps/web/main.ts'), 'import "../../packages/ui/button"\n')
    g(root, 'init', '-q')
    g(root, 'add', '-A')
    g(root, 'commit', '-qm', 'v1')
    const app = join(root, 'apps/web')
    const head = g(root, 'rev-parse', '--short=7', 'HEAD')
    expect((await resolveReleaseId(ctx, { cwd: app })).id).toBe(head)

    writeFileSync(join(root, 'packages/ui/button.ts'), 'export const b = 2\n')
    expect((await resolveReleaseId(ctx, { cwd: app })).id).toMatch(new RegExp(`^${head}-[0-9a-f]{6}$`))
    // 앱의 빌드 결과 폴더만 바뀐 것은 여전히 깨끗하다
    g(root, 'checkout', '-q', '--', '.')
    writeFileSync(join(app, 'dist/index.html'), 'x')
    expect((await resolveReleaseId(ctx, { cwd: app })).id).toBe(head)
  })
  it('빌드 결과 폴더의 변화는 변경으로 치지 않는다', async () => {
    const ctx = makeCtx()
    const { cwd, head } = repo()
    writeFileSync(join(cwd, 'dist', 'index.html'), '<p>새로 빌드됨</p>')
    writeFileSync(join(cwd, 'dist', 'extra.js'), '1')
    expect((await resolveReleaseId(ctx, { cwd })).id).toBe(head)
  })
  it('git이 없거나 커밋이 없으면 시각으로 정한다', async () => {
    const ctx = makeCtx()
    const plain = mkdtempSync(join(tmpdir(), 'kkanari-nogit-'))
    const r = await resolveReleaseId(ctx, { cwd: plain })
    expect(r.id).toBe('r20261220-010000')
    expect(r.note).toContain('시각')
    g(plain, 'init', '-q')
    expect((await resolveReleaseId(ctx, { cwd: plain })).id).toBe('r20261220-010000')
  })
  it('고치고 커밋하지 않은 채 두 번 배포해도 된다 (예전에는 같은 ID로 거절됐다)', async () => {
    // 실제 빌드처럼 KKANARI_BASE로 자산 주소를 만든다
    const command =
      'mkdir -p dist/assets && printf \'<script type="module" src="%sassets/main.js"></script>\' "$KKANARI_BASE" > dist/index.html && cp app.ts dist/assets/main.js'
    const ctx = makeCtx({ releases: [STABLE], config: { build: { command, outDir: 'dist' } } })
    const { cwd, head } = repo()
    ok(await deploy(ctx, { cwd }))
    expect(ctx.store.state?.canary).toBe(head)
    ok(await runAction(ctx, { type: 'rollback', reason: '고친다' }))

    writeFileSync(join(cwd, 'app.ts'), 'export const v = 2\n')
    const second = ok(await deploy(ctx, { cwd }))
    expect(second.release).toMatch(new RegExp(`^${head}-[0-9a-f]{6}$`))
    expect(ctx.store.state?.canary).toBe(second.release)
    expect(ctx.log.lines.join('\n')).toContain('커밋하지 않은 변경')
  })
})

describe('비율 조정, 전환, 롤백 (O)', () => {
  it('O-07 promote: KVS를 한 번만 쓰고 미러를 새 stable로 맞춘다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    const data = ok(await runAction(ctx, { type: 'promote' }))
    expect(ctx.store.writes).toBe(1)
    expect(ctx.store.state).toEqual({ stable: CANARY, canary: null, weight: 0, salt: CANARY, previews: [], segments: [], fixed: {} })
    expect(ctx.storage.mirror).toBe(CANARY)
    expect(data.status).toMatchObject({ stable: CANARY, canary: null, phase: 'idle', previousStable: STABLE, mirror: CANARY })
    expect(ctx.notifier.types()).toEqual(['promoted'])
  })
  it('O-09·F-04 없는 릴리스나 미완성 릴리스로는 KVS를 바꾸지 않는다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    expect(await runAction(ctx, { type: 'promote', release: 'n0such' })).toMatchObject({ ok: false, exitCode: 3 })
    // canary 폴더가 사라진 상태에서 비율을 올리려 하면 막는다
    await ctx.storage.remove(CANARY)
    expect(await runAction(ctx, { type: 'set', weight: 50 })).toMatchObject({ ok: false, exitCode: 3 })
    expect(await runAction(ctx, { type: 'promote' })).toMatchObject({ ok: false, exitCode: 3 })
    expect(ctx.store.writes).toBe(0)
    // 롤백은 stable만 있으면 된다
    ok(await runAction(ctx, { type: 'rollback', reason: 'canary 폴더 없음' }))
    expect(ctx.store.state?.canary).toBeNull()
  })
  it('O-10~12 rollback은 폴더를 남기고, 두 번 해도 성공한다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    ok(await runAction(ctx, { type: 'rollback', reason: '수동' }))
    expect(ctx.store.state).toMatchObject({ canary: null, weight: 0, stable: STABLE })
    expect(ctx.storage.releases.has(CANARY)).toBe(true)
    const again = ok(await runAction(ctx, { type: 'rollback', reason: '수동' }))
    expect(again.noop).toBe(true)
    expect(ctx.store.writes).toBe(1)
    expect(ctx.notifier.types()).toEqual(['rolled-back'])
  })
  it('promote 뒤 revert로 직전 stable에 돌아간다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    ok(await runAction(ctx, { type: 'promote' }))
    ok(await runAction(ctx, { type: 'revert', reason: '결제 오류' }))
    expect(ctx.store.state).toMatchObject({ stable: STABLE, canary: null })
    expect(ctx.storage.mirror).toBe(STABLE)
    expect(ctx.notifier.types()).toEqual(['promoted', 'reverted'])
  })
  it('O-13 누가 언제 무엇을 했는지 남긴다', async () => {
    const ctx = makeCtx({ channel: at(5) })
    ok(await runAction(ctx, { type: 'set', weight: 30 }))
    ctx.clock.advance(MIN)
    ok(await runAction(ctx, { type: 'rollback', reason: '오류 급증' }))
    expect(ctx.storage.rollout!.history.map((h) => [h.action, h.release, h.weight, h.actor, h.reason])).toEqual([
      ['set', CANARY, 30, 'tester', undefined],
      ['rollback', CANARY, 0, 'tester', '오류 급증'],
    ])
  })
  it('미러 복사가 실패해도 전환은 반영되고 경고를 남긴다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    ctx.storage.failMirror = true
    const r = await runAction(ctx, { type: 'promote' })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.notes.join()).toContain('doctor --fix')
    expect(ctx.store.state?.stable).toBe(CANARY)
    const s = await status(ctx)
    if (s.ok) expect(s.notes.join()).toContain('미러')
  })
  it('늦게 끝난 미러 복사가 새 stable의 미러를 덮지 않는다 (외부 검토 12번)', async () => {
    const ctx = makeCtx({ channel: at(25), releases: [STABLE, CANARY, 'e5f6a7b'] })
    // CANARY를 올리는 미러 복사가 끝나기 전에, 다른 명령이 e5f6a7b를 stable로 올리고 미러까지 끝낸다
    ctx.storage.beforeMirrorDone = async () => {
      ok(await runAction(ctx, { type: 'promote', release: 'e5f6a7b' }))
    }
    ok(await runAction(ctx, { type: 'promote' }))
    expect(ctx.store.state?.stable).toBe('e5f6a7b')
    expect(ctx.storage.mirror).toBe('e5f6a7b')
    expect(ctx.storage.mirrorCalls).toEqual([CANARY, 'e5f6a7b', 'e5f6a7b'])
  })
  it('tick은 어긋난 미러를 맞춘다', async () => {
    const ctx = makeCtx()
    ctx.storage.mirror = 'old-one'
    const t = ok(await tick(ctx))
    expect(ctx.storage.mirror).toBe(STABLE)
    expect(t.status.mirror).toBe(STABLE)
    expect(ok(await tick(ctx)).status.mirror).toBe(STABLE)
    expect(ctx.storage.mirrorCalls).toEqual([STABLE]) // 맞으면 다시 복사하지 않는다
  })
  it('O-15·F-11 KVS만 쓰고 죽어도 다음 명령이 진행 상태를 KVS에 맞춘다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    await ctx.storage.writeRollout({ ...(await import('../src/core/state.js')).emptyRollout(), canary: CANARY, phase: 'progressing', step: 1 }, null)
    ctx.storage.crashOnWriteRollout = true
    await expect(runAction(ctx, { type: 'rollback', reason: 'x' })).rejects.toThrow('죽었다')
    // KVS는 롤백됐지만 진행 상태는 아직 진행 중이라고 적혀 있다
    expect(ctx.store.state?.canary).toBeNull()
    expect(ctx.storage.rollout?.phase).toBe('progressing')

    const s = ok(await status(ctx))
    expect(s.phase).toBe('idle')
    expect(s.drift).not.toBeNull()

    // 다음 tick은 아무것도 올리지 않고 진행 상태를 고친다
    ctx.clock.advance(600 * MIN)
    const t = ok(await tick(ctx))
    expect(t.did).toBe('none')
    expect(ctx.storage.rollout).toMatchObject({ phase: 'idle', canary: null })
    expect(ctx.store.state?.canary).toBeNull()
  })
})

describe('자동 진행과 자동 롤백 (T)', () => {
  it('9.2 평소 배포: 5% → 25% → 승인 대기 → 승인하면 stable', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))

    ctx.clock.advance(29 * MIN)
    expect(ok(await tick(ctx)).did).toBe('none')
    ctx.clock.advance(1 * MIN)
    expect(ok(await tick(ctx))).toMatchObject({ did: 'advanced', status: { weight: 25, step: 1 } })

    ctx.clock.advance(59 * MIN)
    expect(ok(await tick(ctx)).did).toBe('none')
    ctx.clock.advance(1 * MIN)
    expect(ok(await tick(ctx))).toMatchObject({ did: 'requested-approval', status: { phase: 'awaiting-approval', weight: 25 } })

    // T-03 tick이 또 돌아도 알림은 한 번
    ctx.clock.advance(5 * MIN)
    expect(ok(await tick(ctx)).did).toBe('none')
    expect(ctx.notifier.types()).toEqual(['deployed', 'weight-changed', 'awaiting-approval'])

    ok(await runAction(ctx, { type: 'approve' }))
    expect(ctx.store.state).toMatchObject({ stable: CANARY, canary: null })
    expect(ctx.storage.mirror).toBe(CANARY)
    expect(ctx.notifier.types().at(-1)).toBe('promoted')
  })
  it('guard 없이 시간만으로 올리면 알림에 그 사실을 밝힌다', async () => {
    const { describeEvent } = await import('../src/providers/notify.js')
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ctx.clock.advance(30 * MIN)
    const t = ok(await tick(ctx))
    expect(t.reason).toContain('오류율은 보지 않았다')
    const event = ctx.notifier.events.at(-1)!
    expect(event).toMatchObject({ type: 'weight-changed', unguarded: true })
    expect(describeEvent(event)).toContain('guard 없음')
  })
  it('T-06 마지막 단계가 승인 없는 100이면 tick이 stable로 올린다', async () => {
    const ctx = makeCtx({ releases: [STABLE], config: { rollout: { steps: [{ weight: 5, pause: '10m' }, { weight: 100 }] } } })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ctx.clock.advance(11 * MIN)
    const t = ok(await tick(ctx))
    expect(t.did).toBe('promoted')
    expect(ctx.store.state).toMatchObject({ stable: CANARY, canary: null })
    expect(ctx.storage.mirror).toBe(CANARY)
  })
  it('9.3·T-08 오류율이 높으면 자동 롤백하고 종료 코드 5', async () => {
    const ctx = makeCtx({ releases: [STABLE], config: { guard } })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ctx.clock.advance(10 * MIN)
    ctx.metrics.set(CANARY, 1000, 31).set(STABLE, 19000, 38)
    const r = await tick(ctx)
    expect(r).toMatchObject({ ok: false, exitCode: 5 })
    expect(ctx.store.state).toMatchObject({ stable: STABLE, canary: null, weight: 0 })
    expect(ctx.notifier.events.at(-1)).toMatchObject({ type: 'rolled-back', auto: true, release: CANARY })
    // 지표는 카나리 시작 이후 구간으로 조회한다
    expect(ctx.metrics.calls[0]!.since.toISOString()).toBe('2026-12-20T01:00:00.000Z')
    // T-19 롤백된 뒤의 tick은 조용하다
    expect(ok(await tick(ctx)).did).toBe('none')
  })
  it('T-09 onFail: pause면 비율은 두고 멈춘다', async () => {
    const ctx = makeCtx({ channel: at(5), config: { guard: { ...guard, onFail: 'pause' } } })
    ctx.metrics.set(CANARY, 1000, 31).set(STABLE, 19000, 38)
    expect(ok(await tick(ctx))).toMatchObject({ did: 'paused', status: { phase: 'paused', weight: 5 } })
    expect(ok(await tick(ctx)).did).toBe('none')
    expect(ctx.notifier.types()).toEqual(['paused'])
  })
  it('T-07 표본이 부족하면 대기 시간이 지나도 올리지 않는다', async () => {
    const ctx = makeCtx({ releases: [STABLE], config: { guard } })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ctx.clock.advance(120 * MIN)
    ctx.metrics.set(CANARY, 40, 0).set(STABLE, 19000, 38)
    expect(ok(await tick(ctx))).toMatchObject({ did: 'none', status: { weight: 5 } })
    ctx.metrics.set(CANARY, 400, 1)
    expect(ok(await tick(ctx))).toMatchObject({ did: 'advanced', status: { weight: 25 } })
  })
  it('T-12 지표 조회가 실패하면 보류하고, 3회 연속이면 알린다', async () => {
    const ctx = makeCtx({ channel: at(5), config: { guard } })
    ctx.metrics.fail(CANARY, 'Sentry 502')
    ctx.clock.advance(600 * MIN)
    for (let i = 1; i <= 4; i++) {
      expect(ok(await tick(ctx))).toMatchObject({ did: 'none', status: { weight: 5 } })
      expect(ctx.storage.rollout?.guardFailures).toBe(i)
    }
    expect(ctx.notifier.events).toEqual([
      { type: 'guard-unavailable', release: CANARY, consecutive: 3, error: 'Sentry 502' },
    ])
    // 다시 읽히면 횟수를 지운다
    ctx.metrics.set(CANARY, 500, 1).set(STABLE, 9000, 20)
    ok(await tick(ctx))
    expect(ctx.storage.rollout?.guardFailures).toBe(0)
  })
  it('newIssues: 드물게 나는 기존 오류는 stable의 과거 7일에 있으면 새 오류가 아니다 (외부 검토 8번)', async () => {
    const issuesGuard = { ...guard, rules: [{ metric: 'newIssues', max: 0 }] } as const
    const ctx = makeCtx({ channel: at(5), config: { guard: issuesGuard } })
    await ctx.storage.writeRollout({ ...(await import('../src/core/state.js')).emptyRollout(), canary: CANARY, phase: 'progressing', step: 0, startedAt: ctx.clock.now().toISOString(), stepStartedAt: ctx.clock.now().toISOString() }, null)
    const startedAt = ctx.clock.now().getTime()
    ctx.clock.advance(10 * MIN)
    ctx.metrics.custom = ({ release, since }) => {
      if (release === CANARY) return { samples: 500, errored: 2, issueIds: ['rare-old'] }
      // 카나리 구간에서는 stable에 그 오류가 없지만, 사흘 전에는 있었다
      return since.getTime() < startedAt ? { samples: 90000, errored: 100, issueIds: ['rare-old', 'common'] } : { samples: 1000, errored: 1, issueIds: ['common'] }
    }
    const t = ok(await tick(ctx))
    expect(t.did).not.toBe('rolled-back')
    expect(ctx.store.state?.canary).toBe(CANARY)
    // 기준 구간 조회는 카나리 시작 7일 전부터
    expect(ctx.metrics.calls.some((c) => c.release === STABLE && c.since.getTime() === startedAt - 7 * 24 * 60 * MIN)).toBe(true)

    // 정말 새 오류면 롤백한다
    ctx.metrics.custom = ({ release }) =>
      release === CANARY ? { samples: 500, errored: 2, issueIds: ['brand-new'] } : { samples: 90000, errored: 100, issueIds: ['rare-old'] }
    expect(await tick(ctx)).toMatchObject({ ok: false, exitCode: 5 })
  })
  it('canary 표본이 1시간 넘게 모이지 않으면 한 번 알린다 (외부 검토 18번)', async () => {
    const ctx = makeCtx({ channel: at(5), config: { guard } })
    await ctx.storage.writeRollout({ ...(await import('../src/core/state.js')).emptyRollout(), canary: CANARY, phase: 'progressing', step: 0, startedAt: ctx.clock.now().toISOString(), stepStartedAt: ctx.clock.now().toISOString() }, null)
    ctx.metrics.set(CANARY, 0, 0).set(STABLE, 5000, 10)
    for (let i = 0; i < 20; i++) {
      ok(await tick(ctx))
      ctx.clock.advance(5 * MIN)
    }
    const alerts = ctx.notifier.events.filter((e) => e.type === 'guard-insufficient')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ release: CANARY, canarySamples: 0, stableSamples: 5000 })
    const { describeEvent } = await import('../src/providers/notify.js')
    expect(describeEvent(alerts[0]!)).toContain('릴리스 ID가 지표 도구에 안 붙고')
    // 표본이 차면 상태를 지운다
    ctx.metrics.set(CANARY, 500, 1)
    ok(await tick(ctx))
    expect(ctx.storage.rollout?.insufficientSince).toBeNull()
  })
  it('T-13 멈춰 있어도 guard는 본다', async () => {
    const ctx = makeCtx({ channel: at(5), config: { guard } })
    ok(await runAction(ctx, { type: 'pause' }))
    ctx.metrics.set(CANARY, 1000, 200).set(STABLE, 19000, 38)
    expect(await tick(ctx)).toMatchObject({ ok: false, exitCode: 5 })
    expect(ctx.store.state?.canary).toBeNull()
  })
  it('T-15 수동 set 뒤에는 tick이 올리지 않는다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ok(await runAction(ctx, { type: 'set', weight: 40 }))
    ctx.clock.advance(24 * 60 * MIN)
    expect(ok(await tick(ctx))).toMatchObject({ did: 'none', status: { weight: 40 } })
  })
  it('T-17 tick 두 개가 동시에 돌면 한 단계만 올라간다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ctx.clock.advance(600 * MIN)
    // 첫 번째 tick이 KVS를 쓰기 직전에 두 번째 tick이 끼어들어 먼저 끝낸다
    let inner: unknown
    ctx.store.beforeWrite = async () => {
      inner = await tick(ctx)
    }
    const outer = ok(await tick(ctx))
    expect(inner).toMatchObject({ ok: true, data: { did: 'advanced' } })
    expect(outer.did).toBe('none')
    expect(ctx.store.state?.weight).toBe(25)
    expect(ctx.storage.rollout?.step).toBe(1)
    expect(ctx.notifier.types().filter((t) => t === 'weight-changed')).toHaveLength(1)
  })
  it('guard를 설정했는데 지표 공급자가 없으면 올리지 않는다 (실측에서 찾은 결함)', async () => {
    const ctx = makeCtx({ releases: [STABLE], config: { guard } })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    const noMetrics = { ...ctx, metrics: null }
    ctx.clock.advance(600 * MIN)
    const t = ok(await tick(noMetrics))
    expect(t).toMatchObject({ did: 'none', status: { weight: 5, guard: { status: 'unavailable' } } })
    expect(ctx.store.state?.canary).toBe(CANARY)
  })
  it('watch: 승인 대기에 들어갈 때까지 이어서 진행한다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    const r = ok(await watch(ctx, { intervalMs: MIN, timeoutMs: 6 * 60 * MIN, throughApproval: false }))
    expect(r.status).toMatchObject({ phase: 'awaiting-approval', weight: 25 })
    // 30분 + 60분을 1분 간격으로 기다렸다
    expect(ctx.clock.slept.length).toBe(90)
  })
  it('watch: 롤백되면 종료 코드 5, 시간이 다 되면 그만둔다', async () => {
    const ctx = makeCtx({ channel: at(5), config: { guard } })
    ctx.metrics.set(CANARY, 1000, 300).set(STABLE, 19000, 38)
    expect(await watch(ctx, { intervalMs: MIN, timeoutMs: 60 * MIN, throughApproval: false })).toMatchObject({ ok: false, exitCode: 5 })

    const slow = makeCtx({ channel: at(5) })
    await slow.storage.writeRollout({ ...(await import('../src/core/state.js')).emptyRollout(), canary: CANARY, phase: 'paused', resumePhase: 'progressing', step: 0 }, null)
    const r = await watch(slow, { intervalMs: 5 * MIN, timeoutMs: 20 * MIN, throughApproval: false })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.notes.join()).toContain('예약된 tick')
    expect(slow.clock.slept.length).toBe(4)
  })
})

describe('동시 실행 (X)', () => {
  it('X-01 동시에 set 두 번: 둘 다 순서대로 반영된다', async () => {
    const ctx = makeCtx({ channel: at(25) })
    ctx.store.beforeWrite = async () => {
      ok(await runAction(ctx, { type: 'set', weight: 30 }))
    }
    ok(await runAction(ctx, { type: 'set', weight: 50 }))
    expect(ctx.store.state?.weight).toBe(50)
    expect(ctx.storage.rollout!.history.map((h) => h.weight)).toEqual([30, 50])
  })
  it('X-02 promote 중에 rollback이 먼저 끝나면 promote는 충돌', async () => {
    const ctx = makeCtx({ channel: at(25) })
    ctx.store.beforeWrite = async () => {
      ok(await runAction(ctx, { type: 'rollback', reason: '먼저' }))
    }
    expect(await runAction(ctx, { type: 'promote' })).toMatchObject({ ok: false, exitCode: 3 })
    expect(ctx.store.state).toEqual({ stable: STABLE, canary: null, weight: 0, salt: CANARY, previews: [], segments: [], fixed: {} })
    expect(ctx.storage.mirror).toBe(STABLE)
  })
  it('X-04 CI 두 개가 동시에 배포하면 하나만 canary가 된다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const a = makeDist(CANARY)
    const b = makeDist('e5f6a7b')
    let second: unknown
    ctx.store.beforeWrite = async () => {
      second = await deploy(ctx, { cwd: b.cwd, skipBuild: true, release: 'e5f6a7b' })
    }
    const first = await deploy(ctx, { cwd: a.cwd, skipBuild: true, release: CANARY })
    expect(second).toMatchObject({ ok: true })
    expect(first).toMatchObject({ ok: false, exitCode: 3 })
    expect(ctx.store.state?.canary).toBe('e5f6a7b')
    expect(ctx.storage.releases.has(CANARY)).toBe(true) // 올라간 폴더는 남는다
  })
  it('X-05 tick과 수동 set이 겹치면 수동 명령이 이긴다', async () => {
    const ctx = makeCtx({ releases: [STABLE] })
    const { cwd } = makeDist(CANARY)
    ok(await deploy(ctx, { cwd, skipBuild: true, release: CANARY }))
    ctx.clock.advance(600 * MIN)
    ctx.store.beforeWrite = async () => {
      ok(await runAction(ctx, { type: 'set', weight: 10 }))
    }
    expect(ok(await tick(ctx)).did).toBe('none')
    expect(ctx.store.state?.weight).toBe(10)
    expect(ok(await tick(ctx)).did).toBe('none')
  })
  it('계속 겹치면 종료 코드 4', async () => {
    const ctx = makeCtx({ channel: at(25) })
    const collide = async () => {
      ctx.store.beforeWrite = collide
      const { state, version } = await ctx.store.read()
      const hook = ctx.store.beforeWrite
      ctx.store.beforeWrite = null
      await ctx.store.write({ ...state!, weight: state!.weight === 25 ? 26 : 25 }, version)
      ctx.store.beforeWrite = hook
    }
    ctx.store.beforeWrite = collide
    expect(await runAction(ctx, { type: 'set', weight: 50 })).toMatchObject({ ok: false, exitCode: 4 })
  })
})

describe('목록과 정리', () => {
  const DAY = 24 * 60 * MIN
  it('list는 최근 것부터, 역할을 표시한다', async () => {
    const ctx = makeCtx({ channel: { ...at(5), previews: ['pr-1'] }, releases: [] })
    ctx.storage.seed(STABLE, '2026-12-10T00:00:00Z').seed(CANARY, '2026-12-19T00:00:00Z').seed('pr-1', '2026-12-18T00:00:00Z')
    ctx.storage.releases.set('ha1f', new Map())
    const rows = ok(await list(ctx))
    expect(rows.map((r) => [r.id, r.role.join(), r.complete])).toEqual([
      ['ha1f', '', false],
      [CANARY, 'canary', true],
      ['pr-1', 'preview', true],
      [STABLE, 'stable', true],
    ])
  })
  it('E-04·F-05 prune은 쓰이는 릴리스와 최근에 쓰였던 릴리스를 지우지 않는다', async () => {
    const ctx = makeCtx({ channel: { ...at(5), previews: ['pr-1'] }, releases: [], config: { retention: { keep: 2, minAgeDays: 7 } } })
    const now = ctx.clock.now().getTime()
    const ago = (days: number) => new Date(now - days * DAY).toISOString()
    ctx.storage
      .seed(STABLE, ago(40))
      .seed(CANARY, ago(0))
      .seed('pr-1', ago(30))
      .seed('prev-stable', ago(50))
      .seed('recent-rollback', ago(20)) // 3일 전에 canary였다가 롤백됨
      .seed('old-1', ago(60))
      .seed('old-2', ago(70))
      .seed('newish', ago(1))
    ctx.storage.releases.set('uploading', new Map())
    ctx.storage.modified.set('uploading', ago(0.1))
    ctx.storage.releases.set('abandoned', new Map())
    ctx.storage.modified.set('abandoned', ago(3))
    await ctx.storage.writeRollout(
      {
        ...(await import('../src/core/state.js')).emptyRollout(),
        canary: CANARY,
        phase: 'progressing',
        previousStable: 'prev-stable',
        history: [
          { at: ago(30), action: 'deploy', release: 'old-1', weight: 5, actor: 'x' },
          { at: ago(3), action: 'rollback', release: 'recent-rollback', weight: 0, actor: 'x' },
        ],
      },
      null,
    )

    ctx.dryRun = true
    const dry = ok(await prune(ctx))
    expect(dry.removed.sort()).toEqual(['abandoned', 'old-1', 'old-2'])
    expect(ctx.storage.releases.size).toBe(10)

    ctx.dryRun = false
    const res = ok(await prune(ctx))
    expect(res.removed.sort()).toEqual(['abandoned', 'old-1', 'old-2'])
    expect(Object.fromEntries(res.kept.map((k) => [k.id, k.why]))).toMatchObject({
      [STABLE]: 'stable',
      [CANARY]: 'canary',
      'pr-1': '미리 보기',
      'prev-stable': '직전 stable',
      'recent-rollback': '최근 7일 안에 쓰였다',
      newish: '최근 2개',
      uploading: '업로드 중일 수 있다',
    })
    expect(ctx.storage.releases.has(STABLE)).toBe(true)
  })
  it('오래 stable이던 릴리스도 물러난 뒤 minAgeDays 동안은 지우지 않는다 (외부 검토 3번)', async () => {
    const DAY = 24 * 60 * MIN
    const ctx = makeCtx({ channel: null, releases: [] })
    const start = ctx.clock.now().getTime()
    const at = (days: number) => new Date(start + days * DAY).toISOString()
    ctx.storage.seed('rel-a', at(0)).seed('rel-b', at(19)).seed('rel-c', at(20))

    ok(await runAction(ctx, { type: 'promote', release: 'rel-a' })) // 0일: A가 stable
    ctx.clock.advance(20 * DAY)
    ok(await runAction(ctx, { type: 'promote', release: 'rel-b' })) // 20일: B
    ctx.clock.advance(1 * DAY)
    ok(await runAction(ctx, { type: 'promote', release: 'rel-c' })) // 21일: C. 직전 stable은 B
    // PR 미리 보기 등으로 최근 릴리스가 keep(10)개를 넘게 쌓인다
    for (let i = 0; i < 12; i++) ctx.storage.seed(`pr-${i}`, at(21))

    const res = ok(await prune(ctx))
    expect(res.kept.find((k) => k.id === 'rel-a')?.why).toBe('최근 7일 안에 쓰였다')
    expect(res.removed).not.toContain('rel-a')
    expect(ctx.storage.rollout!.history.filter((h) => h.action === 'retired').map((h) => h.release)).toEqual(['rel-a', 'rel-b'])

    // 7일이 더 지나면 지운다
    ctx.clock.advance(8 * DAY)
    expect(ok(await prune(ctx)).removed).toContain('rel-a')
  })
  it('KVS를 못 읽으면 prune은 아무것도 지우지 않는다', async () => {
    const ctx = makeCtx({ channel: null })
    expect(await prune(ctx)).toMatchObject({ ok: false, exitCode: 3 })
    expect(ctx.storage.releases.size).toBe(2)
  })
})
