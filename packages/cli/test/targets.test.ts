import { describe, expect, it } from 'vitest'
import { tick } from '../src/commands/tick.js'
import { A, B, HOUR, MIN, cli, makeCtx, makeDist, type TestCtx, justChanged, fastRolledBack } from './helpers.js'

const SITE = 'https://shop.example.com'
const SEGMENTS = {
  qa: { header: { name: 'x-qa', value: '1' } },
  partners: { cookie: { name: 'tier', value: 'partner' } },
}
const QA = { 'x-qa': '1' }

const make = (rollout: Record<string, unknown> = {}): TestCtx => makeCtx({ config: { segments: SEGMENTS, rollout: { lease: '24h', ...rollout } as never } })

/** 방문자가 화면을 열면 무엇을 받는지: 'root' 또는 릴리스 ID */
async function sees(ctx: TestCtx, headers: Record<string, string> = {}, path = '/'): Promise<string> {
  const res = await ctx.site.fetch(`${SITE}${path}`, headers)
  if (res.status !== 200) return `status ${res.status}`
  return res.headers['x-canary-release'] ?? 'root'
}

/** 올리기만 한다 (카나리를 시작하지 않는다) */
async function upload(ctx: TestCtx, id: string): Promise<void> {
  const r = await cli(ctx, `canary --preview --id ${id} --skip-build`, { cwd: makeDist(id).cwd })
  if (r.code !== 0) throw new Error(r.err)
  const rm = await cli(ctx, `preview rm ${id}`)
  if (rm.code !== 0) throw new Error(rm.err)
}

async function start(ctx: TestCtx, id: string, more = '--weight 0'): Promise<void> {
  const r = await cli(ctx, `canary --id ${id} --skip-build ${more}`, { cwd: makeDist(id).cwd })
  if (r.code !== 0) throw new Error(r.err)
}

const run = (ctx: TestCtx) => {
  const r = ctx.store.run
  if (r.kind !== 'run') throw new Error(`진행 상태가 없다: ${r.kind}`)
  return r.run
}

describe('segment: 대상을 켜고 끈다', () => {
  it('S-01 켜면 그 대상은 비율과 상관없이 카나리를 보고, 다른 방문자는 그대로다', async () => {
    const ctx = make()
    await start(ctx, A)
    expect(await sees(ctx, QA)).toBe('root')
    const r = await cli(ctx, `segment on qa ${A}`)
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged(`방문자: 0% + 대상 qa가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`))
    expect(await sees(ctx, QA)).toBe(A)
    expect(await sees(ctx)).toBe('root')
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'segment', release: A, reason: 'qa 켬' })
  })
  it('S-02 끄면 그 대상도 추첨으로 돌아간다', async () => {
    const ctx = make()
    await start(ctx, A)
    await cli(ctx, 'segment on qa')
    const r = await cli(ctx, ['segment', 'off', 'qa', '--reason', '확인 끝'])
    expect(r.code).toBe(0)
    expect(await sees(ctx, QA)).toBe('root')
    expect(ctx.store.channel!.segments).toEqual([])
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'segment', reason: 'qa 끔. 확인 끝' })
  })
  it('S-03 설정에 없는 대상은 2로 끝나고 쓸 수 있는 이름을 알려 준다', async () => {
    const ctx = make()
    await start(ctx, A)
    const before = ctx.store.calls
    const r = await cli(ctx, 'segment on qaa')
    expect(r.code).toBe(2)
    expect(r.err).toContain("대상 'qaa'이 설정에 없다")
    expect(r.err).toContain('qa, partners')
    expect(ctx.store.channel!.segments).toEqual([])
    expect(ctx.store.log.slice(before).filter((l) => /write|update/i.test(String(l)))).toEqual([])
  })
  it('S-04 카나리가 없거나 유효 시간이 지났으면 3으로 끝난다', async () => {
    const ctx = make()
    expect((await cli(ctx, 'segment on qa')).code).toBe(3)
    await start(ctx, A)
    ctx.clock.advance(25 * HOUR)
    const r = await cli(ctx, 'segment on qa')
    expect(r.code).toBe(3)
    expect(r.err).toContain('유효 시간이 지나 꺼졌다')
    expect(ctx.store.channel!.segments).toEqual([])
  })
  it('S-05 이미 켜져 있으면 아무것도 쓰지 않는다', async () => {
    const ctx = make()
    await start(ctx, A)
    await cli(ctx, 'segment on qa')
    const rev = ctx.store.channel!.rev
    const r = await cli(ctx, 'segment on qa')
    expect(r.code).toBe(0)
    expect(r.out).toContain('이미 켜져 있다')
    expect(ctx.store.channel!.rev).toBe(rev)
  })
  it('S-06 승인 대기 중에 대상을 바꾸면 수동이 된다. 승인 대기로 남지 않는다 (6번 결함)', async () => {
    const ctx = make({ steps: [{ weight: 5, pause: '10m' }, { weight: 25, approval: true }] })
    await start(ctx, A, '')
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx)).did).toBe('await-approval')
    expect(run(ctx).phase).toBe('awaiting-approval')
    const r = await cli(ctx, `segment on qa ${A}`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('일정은 더 따르지 않는다')
    expect(run(ctx)).toMatchObject({ phase: 'progressing', step: null, resumePhase: null })
    // 그래서 approve는 "승인을 기다리는 단계가 없다"가 아니라 "일정을 따르는 중이 아니다"라고 말한다
    const ap = await cli(ctx, `approve ${A}`)
    expect(ap.code).toBe(3)
    expect(ap.err).toContain('일정을 따르는 중이 아니다')
  })
  it('S-07 멈춤 중에 대상을 바꿔도 멈춤은 그대로다', async () => {
    const ctx = make({ steps: [{ weight: 5, pause: '10m' }, { weight: 25 }] })
    await start(ctx, A, '')
    expect((await cli(ctx, `pause ${A}`)).code).toBe(0)
    expect((await cli(ctx, `segment on qa ${A}`)).code).toBe(0)
    expect(run(ctx)).toMatchObject({ phase: 'paused', step: null })
    ctx.clock.advance(11 * MIN)
    await tick(ctx)
    expect(ctx.store.channel).toMatchObject({ weight: 5, segments: ['qa'] })
  })
  it('S-08 CI에서는 어느 카나리인지 적어야 하고, 다른 카나리면 하지 않는다', async () => {
    const ctx = make()
    await start(ctx, A)
    const noId = await cli(ctx, 'segment on qa', { env: { CI: '1' } })
    expect(noId.code).toBe(2)
    expect(noId.err).toContain(`kkanari segment on qa <id>`)
    const wrong = await cli(ctx, `segment on qa ${B}`, { env: { CI: '1' } })
    expect(wrong.code).toBe(3)
    expect(ctx.store.channel!.segments).toEqual([])
    expect((await cli(ctx, `segment on qa ${A}`, { env: { CI: '1' } })).code).toBe(0)
  })
  it('S-09 롤백하면 켜 둔 대상도 사내 배포로 돌아간다', async () => {
    const ctx = make()
    await start(ctx, A)
    await cli(ctx, 'segment on qa')
    const r = await cli(ctx, 'rollback')
    expect(r.last).toBe(fastRolledBack('방문자: 모두 사내 배포를 본다 (앱 shop)', A))
    expect(await sees(ctx, QA)).toBe('root')
  })
  it('S-10 사용법이 틀리면 2로 끝난다', async () => {
    const ctx = make()
    for (const line of ['segment', 'segment qa', 'segment on', 'segment toggle qa', 'segment on qa a b']) {
      expect((await cli(ctx, line)).code, line).toBe(2)
    }
  })
})

describe('fix: 대상을 릴리스에 고정한다', () => {
  it('F-01 카나리가 없어도 그 대상은 고정한 릴리스를 본다. 마지막 줄이 그렇게 말한다', async () => {
    const ctx = make()
    await upload(ctx, B)
    const r = await cli(ctx, `fix qa ${B}`)
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged(`방문자: 모두 사내 배포를 본다. 예외: 고정된 대상 qa → ${B} (앱 shop)`))
    expect(r.out).toContain('kkanari unfix qa')
    expect(await sees(ctx, QA)).toBe(B)
    expect(await sees(ctx)).toBe('root')
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'fix', release: B, reason: 'qa' })
  })
  it('F-02 없는 릴리스, 다른 앱의 릴리스, 없는 대상에는 고정하지 않는다', async () => {
    const ctx = make()
    const missing = await cli(ctx, `fix qa ${B}`)
    expect(missing.code).toBe(3)
    expect(missing.err).toContain(`릴리스 ${B}가 없거나`)
    await upload(ctx, B)
    ctx.storage.metas.get(B)!.app = 'other'
    expect((await cli(ctx, `fix qa ${B}`)).code).toBe(3)
    ctx.storage.metas.get(B)!.app = 'shop'
    const unknown = await cli(ctx, `fix nobody ${B}`)
    expect(unknown.code).toBe(2)
    expect(unknown.err).toContain('qa, partners')
    expect(ctx.store.channel!.fixed).toEqual({})
  })
  it('F-03 카나리 중에 고정해도 진행 상태(일정, 단계)는 그대로이고 자동 진행이 이어진다', async () => {
    const ctx = make({ steps: [{ weight: 5, pause: '10m' }, { weight: 25 }] })
    await upload(ctx, B)
    await start(ctx, A, '')
    const before = run(ctx)
    expect((await cli(ctx, `fix qa ${B}`)).code).toBe(0)
    expect(run(ctx)).toMatchObject({ step: before.step, stepAt: before.stepAt, planName: 'default', phase: 'progressing' })
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 5, expires: ctx.store.channel!.expires })
    expect(await sees(ctx, QA)).toBe(B)
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
    expect(ctx.store.channel).toMatchObject({ weight: 25, fixed: { qa: B } })
  })
  it('F-04 다른 릴리스의 카나리를 롤백해도 고정은 남고, 마지막 줄에 적힌다', async () => {
    const ctx = make()
    await upload(ctx, B)
    await cli(ctx, `fix qa ${B}`)
    await start(ctx, A, '--weight 10')
    const r = await cli(ctx, 'rollback')
    expect(r.last).toBe(fastRolledBack(`방문자: 모두 사내 배포를 본다. 예외: 고정된 대상 qa → ${B} (앱 shop)`, A))
    expect(await sees(ctx, QA)).toBe(B)
  })
  it('F-05 같은 릴리스의 카나리를 롤백하면 고정도 풀린다 (문제의 릴리스를 계속 보지 않게)', async () => {
    const ctx = make()
    await start(ctx, A, '--weight 10')
    expect((await cli(ctx, `fix qa ${A}`)).code).toBe(0)
    const r = await cli(ctx, 'rollback')
    expect(r.out).toContain('대상 고정을 풀었다: qa')
    expect(r.last).toBe(fastRolledBack('방문자: 모두 사내 배포를 본다 (앱 shop)', A))
    expect(await sees(ctx, QA)).toBe('root')
  })
  it('F-06 유효 시간이 지나도 고정은 남는다', async () => {
    const ctx = make()
    await upload(ctx, B)
    await start(ctx, A, '--weight 10')
    await cli(ctx, `fix qa ${B}`)
    ctx.clock.advance(25 * HOUR)
    expect(await sees(ctx, QA)).toBe(B)
    expect((await cli(ctx, 'status')).last).toContain(`예외: 고정된 대상 qa → ${B}`)
  })
  it('F-07 unfix로 푼다. 고정돼 있지 않으면 아무것도 쓰지 않는다', async () => {
    const ctx = make()
    await upload(ctx, B)
    await cli(ctx, `fix qa ${B}`)
    const r = await cli(ctx, 'unfix qa')
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    expect(await sees(ctx, QA)).toBe('root')
    const rev = ctx.store.channel!.rev
    const again = await cli(ctx, 'unfix qa')
    expect(again.code).toBe(0)
    expect(again.out).toContain('고정돼 있지 않다')
    expect(ctx.store.channel!.rev).toBe(rev)
  })
  it('F-08 안내된 unfix 명령을 그대로 치면 풀린다 (R5)', async () => {
    const ctx = make()
    await upload(ctx, B)
    const r = await cli(ctx, `fix qa ${B}`)
    const cmd = /kkanari unfix \S+/.exec(r.out)![0]
    expect((await cli(ctx, cmd)).code).toBe(0)
    expect(ctx.store.channel!.fixed).toEqual({})
  })
})

describe('preview: 링크를 연 사람만 본다', () => {
  /** 링크를 열어 받은 고정 쿠키 */
  async function open(ctx: TestCtx, id: string): Promise<Record<string, string>> {
    const res = await ctx.site.fetch(`${SITE}/?__canary=${id}`)
    expect(res.status).toBe(302)
    return { cookie: String(res.headers['set-cookie']).split(';')[0] as string }
  }

  it('V-01 canary --preview는 올리기만 한다. 링크를 연 사람만 보고 다른 방문자는 그대로다', async () => {
    const ctx = make()
    const r = await cli(ctx, `canary --preview --id ${A} --skip-build`, { cwd: makeDist(A).cwd })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`미리 보기 링크: ${SITE}/?__canary=${A}`)
    expect(r.out).toContain(`${SITE}/?__canary=stable`)
    expect(r.last).toBe(justChanged(`방문자: 모두 사내 배포를 본다. 예외: 미리 보기 링크 ${A} (앱 shop)`))
    expect(ctx.store.channel).toMatchObject({ canary: null, weight: 0, previews: [A] })
    expect(ctx.store.run.kind).toBe('empty')
    const pinned = await open(ctx, A)
    expect(await sees(ctx, pinned)).toBe(A)
    expect(await sees(ctx, pinned, '/orders/3')).toBe(A)
    expect(await sees(ctx)).toBe('root')
  })
  it('V-02 --preview는 --weight, --plan, --replace, --watch와 함께 쓸 수 없다', async () => {
    const ctx = make({ plans: { fast: [{ weight: 20 }] } })
    for (const more of ['--weight 5', '--plan fast', '--replace', '--watch']) {
      const r = await cli(ctx, `canary --preview --id ${A} --skip-build ${more}`, { cwd: makeDist(A).cwd })
      expect(r.code, more).toBe(2)
    }
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.store.calls).toBe(0)
  })
  it('V-03 카나리가 나가는 중에도 미리 보기를 올릴 수 있고, 카나리의 진행 상태는 그대로다', async () => {
    const ctx = make({ steps: [{ weight: 5, pause: '10m' }, { weight: 25 }] })
    await start(ctx, A, '')
    const before = run(ctx)
    const r = await cli(ctx, `canary --preview --id ${B} --skip-build`, { cwd: makeDist(B).cwd })
    expect(r.code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 5, previews: [B] })
    expect(run(ctx)).toMatchObject({ canary: A, step: before.step, stepAt: before.stepAt, planName: 'default' })
    expect(await sees(ctx, await open(ctx, B))).toBe(B)
  })
  it('V-04 preview rm 뒤에는 링크를 열어 둔 사람이 말없이 옛 버전을 보지 않는다 ("지금 없다" 표시를 받는다)', async () => {
    const ctx = make()
    await cli(ctx, `canary --preview --id ${A} --skip-build`, { cwd: makeDist(A).cwd })
    const pinned = await open(ctx, A)
    const r = await cli(ctx, ['preview', 'rm', A, '--reason', '확인 끝'])
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    const res = await ctx.site.fetch(`${SITE}/`, pinned)
    expect(res.status).toBe(302)
    expect(res.headers['set-cookie']).toContain('missing')
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'preview-rm', release: A, reason: '확인 끝' })
  })
  it('V-05 카나리 링크로 고정한 사람은 롤백 뒤 그 버전을 계속 보지 않는다 (M1)', async () => {
    const ctx = make()
    await start(ctx, A, '--weight 10')
    const pinned = await open(ctx, A)
    expect(await sees(ctx, pinned)).toBe(A)
    await cli(ctx, 'rollback')
    expect((await ctx.site.fetch(`${SITE}/`, pinned)).status).toBe(302)
  })
  it('V-06 꺼진 카나리의 릴리스가 미리 보기로 남아 있으면 롤백이 그것도 끈다', async () => {
    const ctx = make()
    await start(ctx, A, '--weight 10')
    ctx.clock.advance(25 * HOUR)
    expect((await cli(ctx, `preview add ${A}`)).code).toBe(0)
    const r = await cli(ctx, 'rollback')
    expect(r.out).toContain('미리 보기 링크도 껐다')
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    expect(ctx.store.channel!.previews).toEqual([])
  })
  it('V-07 미리 보기는 10개까지다. 넘으면 지금 있는 것과 지우는 명령을 알려 준다', async () => {
    const ctx = make()
    for (let i = 0; i < 10; i++) {
      const id = `pv${i}`
      expect((await cli(ctx, `canary --preview --id ${id} --skip-build`, { cwd: makeDist(id).cwd })).code).toBe(0)
    }
    const r = await cli(ctx, `canary --preview --id ${A} --skip-build`, { cwd: makeDist(A).cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain('10개까지')
    expect(r.err).toContain('kkanari preview rm')
    // 한도는 올리기 전에 본다
    expect(ctx.storage.metas.has(A)).toBe(false)
  })
  it('V-08 preview add는 올라가 있는 이 앱의 릴리스만 받는다', async () => {
    const ctx = make()
    expect((await cli(ctx, `preview add ${B}`)).code).toBe(3)
    await upload(ctx, B)
    const r = await cli(ctx, `preview add ${B}`)
    expect(r.code).toBe(0)
    expect(r.out).toContain(`${SITE}/?__canary=${B}`)
    const rev = ctx.store.channel!.rev
    expect((await cli(ctx, `preview add ${B}`)).out).toContain('이미 미리 보기다')
    expect(ctx.store.channel!.rev).toBe(rev)
  })
  it('V-09 미리 보기 릴리스를 카나리로 시작하면 미리 보기 목록에서 빠지고, 링크를 열어 둔 사람은 계속 본다', async () => {
    const ctx = make()
    await cli(ctx, `canary --preview --id ${A} --skip-build`, { cwd: makeDist(A).cwd })
    const pinned = await open(ctx, A)
    expect((await cli(ctx, `canary --release ${A} --weight 0`)).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, previews: [] })
    expect(await sees(ctx, pinned)).toBe(A)
    expect(await sees(ctx)).toBe('root')
  })
  it('V-10 사용법이 틀리면 2로 끝난다', async () => {
    const ctx = make()
    for (const line of ['preview', `preview ${A}`, 'preview rm', `preview del ${A}`, 'fix qa', 'unfix', `unfix qa ${A}`]) {
      expect((await cli(ctx, line)).code, line).toBe(2)
    }
  })
})

describe('기록', () => {
  it('H-01 history에 대상·고정·미리 보기가 사람이 읽는 말로 나온다', async () => {
    const ctx = make()
    await upload(ctx, B)
    await start(ctx, A)
    await cli(ctx, 'segment on qa')
    await cli(ctx, `fix partners ${B}`)
    await cli(ctx, 'unfix partners')
    const out = (await cli(ctx, 'history')).out
    for (const word of ['미리 보기', '미리 보기 끔', '대상', 'qa 켬', '고정', '고정 풂', 'partners']) expect(out, word).toContain(word)
  })
})
