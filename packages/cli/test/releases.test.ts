import { serializeState, type ChannelState } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import { A, B, T0, cli, makeCtx, makeDist, type TestCtx } from './helpers.js'

const DAY = 86_400_000
const SEGMENTS = { qa: { header: { name: 'x-qa', value: '1' } } }

/** 남이 KVS 값을 바꿨다 */
const overwrite = (ctx: TestCtx, patch: Partial<ChannelState>) => ctx.store.values.set(ctx.config.provider.key, serializeState({ ...ctx.store.channel!, ...patch }))

const make = (retention = { keep: 2, minAgeDays: 7 }): TestCtx => makeCtx({ config: { segments: SEGMENTS, retention, rollout: { lease: '24h' } as never } })

/** 올리기만 한다. 이력에도 남지 않게 미리 보기 기록을 지운다 */
async function upload(ctx: TestCtx, id: string, daysAgo: number): Promise<void> {
  const r = await cli(ctx, `canary --preview --id ${id} --skip-build`, { cwd: makeDist(id).cwd })
  if (r.code !== 0) throw new Error(r.err)
  const rm = await cli(ctx, `preview rm ${id}`)
  if (rm.code !== 0) throw new Error(rm.err)
  ctx.storage.metas.get(id)!.createdAt = new Date(T0.getTime() - daysAgo * DAY).toISOString()
  ctx.storage.history = ctx.storage.history.filter((h) => h.release !== id)
}

/** 오래된 것 넷(old1이 가장 오래됨)과 최근 것 둘 */
async function stocked(retention?: { keep: number; minAgeDays: number }): Promise<TestCtx> {
  const ctx = make(retention)
  await upload(ctx, 'old1', 40)
  await upload(ctx, 'old2', 30)
  await upload(ctx, 'old3', 20)
  await upload(ctx, 'old4', 10)
  await upload(ctx, 'new1', 2)
  await upload(ctx, 'new2', 1)
  ctx.storage.deleted.length = 0
  return ctx
}

describe('list', () => {
  it('RL-01 올라가 있는 릴리스를 최근 것부터, 어디에 쓰이는지와 함께 보여 준다', async () => {
    const ctx = await stocked()
    await cli(ctx, 'canary --release new2 --weight 5')
    await cli(ctx, 'preview add old3')
    await cli(ctx, 'fix qa old4')
    const r = await cli(ctx, 'list')
    expect(r.code).toBe(0)
    const lines = r.out.trim().split('\n')
    expect(lines.slice(0, 6).map((l) => l.split(/\s+/)[0])).toEqual(['new2', 'new1', 'old4', 'old3', 'old2', 'old1'])
    expect(lines[0]).toContain('카나리')
    expect(lines[2]).toContain('대상 고정')
    expect(lines[3]).toContain('미리 보기')
    expect(lines[6]).toMatch(/^릴리스 6개, /)
  })
  it('RL-02 릴리스 정보가 없는 폴더는 따로 적는다', async () => {
    const ctx = await stocked()
    ctx.storage.releases.set('half', new Map([['index.html', 'x']]))
    const r = await cli(ctx, 'list')
    expect(r.out).toContain('릴리스 정보가 없는 폴더')
    expect(r.out).toContain('half')
  })
  it('RL-03 KVS를 읽지 못해도 목록은 보여 주고, 쓰임을 모른다고 말한다', async () => {
    const ctx = await stocked()
    ctx.store.read = async () => { throw new Error('KVS 응답 없음') }
    const r = await cli(ctx, 'list')
    expect(r.code).toBe(0)
    expect(r.out).toContain('어느 릴리스가 쓰이고 있는지는 표시하지 않았다')
    expect(r.out).toContain('old1')
  })
  it('RL-04 --json', async () => {
    const ctx = await stocked()
    const j = JSON.parse((await cli(ctx, 'list --json')).out)
    expect(j.releases).toHaveLength(6)
    expect(j.releases[0]).toMatchObject({ id: 'new2', use: [] })
  })
  it('RL-05 아무것도 없으면 그렇다고 말한다', async () => {
    expect((await cli(make(), 'list')).out).toContain('올라가 있는 릴리스가 없다')
  })
})

describe('prune: 무엇을 지우나', () => {
  it('RP-01 최근 keep개와 minAgeDays 안의 것은 남기고 나머지를 지운다', async () => {
    const ctx = await stocked()
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(0)
    // 최근 2개는 new2, new1. old4는 10일 전이라 7일 기준을 넘었다
    expect(ctx.storage.deleted.sort()).toEqual(['old1', 'old2', 'old3', 'old4'])
    expect([...ctx.storage.metas.keys()].sort()).toEqual(['new1', 'new2'])
    expect(r.out).toContain('지웠다: 릴리스 4개')
    expect(r.last).toBe('방문자: 이 명령으로 바뀌지 않는다 (앱 shop)')
  })
  it('RP-02 카나리, 꺼진 카나리, 미리 보기, 고정된 릴리스는 오래됐어도 지우지 않는다', async () => {
    const ctx = await stocked()
    await cli(ctx, 'preview add old1')
    await cli(ctx, 'fix qa old2')
    await cli(ctx, 'canary --release old3 --weight 5')
    // 이 명령들이 남긴 이력 때문에 남는 것이 아님을 보이려고 이력을 지운다
    ctx.storage.history = []
    const r = await cli(ctx, 'prune --yes')
    expect(ctx.storage.deleted).toEqual(['old4'])
    expect(r.out).toContain('남김: 지금 쓰이고 있다 3개')

    // 유효 시간이 지나 꺼진 카나리도 남긴다. status가 그 릴리스로 다시 시작하라고 안내한다
    ctx.clock.advance(2 * DAY)
    ctx.storage.history = []
    await cli(ctx, 'prune --yes')
    expect(ctx.storage.metas.has('old3')).toBe(true)
  })
  it('RP-03 최근에 쓰인 릴리스는 올린 지 오래됐어도 남긴다 (열어 둔 탭이 조각을 더 받는다)', async () => {
    const ctx = await stocked()
    await cli(ctx, 'canary --release old1 --weight 5')
    await cli(ctx, 'rollback')
    ctx.clock.advance(3 * DAY)
    await cli(ctx, 'prune --yes')
    expect(ctx.storage.metas.has('old1')).toBe(true)
    expect(ctx.storage.deleted).not.toContain('old1')
    // 기준(7일)이 지나면 지운다
    ctx.clock.advance(5 * DAY)
    await cli(ctx, 'prune --yes')
    expect(ctx.storage.deleted).toContain('old1')
  })
  it('RP-04 다른 앱이 올린 릴리스와 릴리스 정보가 없는 폴더는 지우지 않고 알린다', async () => {
    const ctx = await stocked()
    ctx.storage.metas.get('old1')!.app = 'other'
    ctx.storage.releases.set('half', new Map([['index.html', 'x']]))
    const r = await cli(ctx, 'prune --yes')
    expect(ctx.storage.deleted).not.toContain('old1')
    expect(ctx.storage.deleted).not.toContain('half')
    expect(r.out).toContain('남김: 다른 앱이 올렸다 1개 (old1)')
    expect(r.out).toContain('남김: 릴리스 정보가 없는 폴더 1개 (half)')
  })
  it('RP-05 올린 날짜를 읽을 수 없는 릴리스는 지우지 않는다', async () => {
    const ctx = await stocked()
    ctx.storage.metas.get('old1')!.createdAt = '모름'
    await cli(ctx, 'prune --yes')
    expect(ctx.storage.deleted).not.toContain('old1')
  })
  it('RP-06 지울 것이 없으면 그렇다고 말하고 0으로 끝난다 (--yes 없이도)', async () => {
    const ctx = await stocked({ keep: 10, minAgeDays: 7 })
    const r = await cli(ctx, 'prune')
    expect(r.code).toBe(0)
    expect(r.out).toContain('지울 릴리스가 없다')
    expect(ctx.storage.deleted).toEqual([])
  })
})

describe('prune: 확실하지 않으면 아무것도 지우지 않는다', () => {
  it('RP-10 --yes 없이는 지우지 않는다. 지울 것을 보여 주고 2로 끝난다', async () => {
    const ctx = await stocked()
    const r = await cli(ctx, 'prune')
    expect(r.code).toBe(2)
    expect(r.err).toContain('지울 릴리스 4개')
    expect(r.err).toContain('kkanari prune --yes')
    expect(ctx.storage.deleted).toEqual([])
  })
  it('RP-11 --dry-run은 --yes가 있어도 지우지 않는다', async () => {
    const ctx = await stocked()
    const r = await cli(ctx, 'prune --dry-run --yes')
    expect(r.code).toBe(0)
    expect(r.out).toContain('지울 릴리스 4개')
    expect(r.out).toContain('--dry-run: 지우지 않았다')
    expect(ctx.storage.deleted).toEqual([])
    const j = JSON.parse((await cli(ctx, 'prune --dry-run --json')).out)
    expect(j.wouldDelete.sort()).toEqual(['old1', 'old2', 'old3', 'old4'])
    expect(j.deleted).toEqual([])
  })
  it('RP-12 터미널에서 아니라고 답하면 지우지 않는다', async () => {
    const ctx = await stocked()
    const r = await cli(ctx, 'prune', { interactive: true, confirm: async () => false })
    expect(r.code).toBe(3)
    expect(ctx.storage.deleted).toEqual([])
    const yes = await cli(ctx, 'prune', { interactive: true, confirm: async () => true })
    expect(yes.code).toBe(0)
    expect(ctx.storage.deleted).toHaveLength(4)
  })
  it('RP-13 KVS를 읽지 못하면 지우지 않는다 (무엇이 쓰이는지 모른다)', async () => {
    const ctx = await stocked()
    ctx.store.read = async () => { throw new Error('KVS 응답 없음') }
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(1)
    expect(r.err).toContain('아무것도 지우지 않았다')
    expect(ctx.storage.deleted).toEqual([])
  })
  it('RP-14 KVS 값이 깨졌거나 없으면 지우지 않는다', async () => {
    const ctx = await stocked()
    ctx.store.values.set(ctx.config.provider.key, '{깨짐')
    expect((await cli(ctx, 'prune --yes')).code).toBe(1)
    ctx.store.values.delete(ctx.config.provider.key)
    expect((await cli(ctx, 'prune --yes')).code).toBe(1)
    expect(ctx.storage.deleted).toEqual([])
  })
  it('RP-15 이력을 읽지 못하면 지우지 않는다 (최근에 쓰였는지 모른다)', async () => {
    const ctx = await stocked()
    ctx.storage.failHistoryRead = new Error('AccessDenied')
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(1)
    expect(r.err).toContain('이력을 읽지 못해')
    expect(ctx.storage.deleted).toEqual([])
  })
  it('RP-16 폴더의 주인이나 KVS 키가 다른 앱의 것이면 지우지 않는다', async () => {
    const ctx = await stocked()
    ctx.storage.owner = 'other'
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(3)
    expect(r.err).toContain("앱 'other'이 쓰고 있다")
    ctx.storage.owner = 'shop'
    overwrite(ctx, { app: 'other' })
    expect((await cli(ctx, 'prune --yes')).code).toBe(3)
    expect(ctx.storage.deleted).toEqual([])
  })
  it('RP-17 계획을 세운 뒤 누가 그 릴리스로 카나리를 시작했으면 그것은 지우지 않는다', async () => {
    const ctx = await stocked()
    const read = ctx.store.read.bind(ctx.store)
    let reads = 0
    ctx.store.read = async () => {
      // 두 번째 읽기(지우기 직전) 전에 다른 사람이 old2를 미리 보기로 올렸다
      if (++reads === 2) overwrite(ctx, { previews: ['old2'] })
      return read()
    }
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(0)
    expect(ctx.storage.deleted.sort()).toEqual(['old1', 'old3', 'old4'])
    expect(r.out).toContain('old2는 그새 쓰이기 시작해 지우지 않았다')
  })
  it('RP-18 하나를 지우지 못해도 나머지는 지우고, 못 지운 것을 말하고 1로 끝난다', async () => {
    const ctx = await stocked()
    const del = ctx.storage.deleteRelease.bind(ctx.storage)
    ctx.storage.deleteRelease = async (id) => {
      if (id === 'old2') throw new Error('AccessDenied')
      return del(id)
    }
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(1)
    expect(ctx.storage.deleted.sort()).toEqual(['old1', 'old3', 'old4'])
    expect(r.out).toContain('지우지 못했다: old2 (AccessDenied)')
  })
  it('RP-19 지운 뒤에도 방문자가 보는 것은 그대로다', async () => {
    const ctx = await stocked()
    await cli(ctx, `canary --id ${A} --skip-build --weight 100`, { cwd: makeDist(A).cwd })
    await cli(ctx, 'prune --yes')
    const res = await ctx.site.fetch('https://shop.example.com/')
    expect(res.headers['x-canary-release']).toBe(A)
    expect((await ctx.site.fetch(`https://shop.example.com/_kk/${A}/assets/main.js`)).status).toBe(200)
    void B
  })
})

/** 계획 12번: 폴더 수를 사용자가 신경 쓰지 않게 한다 */
describe('finish 뒤의 정리 안내', () => {
  async function finished(ctx: TestCtx): Promise<Awaited<ReturnType<typeof cli>>> {
    expect((await cli(ctx, 'canary --release new2 --weight 5')).code).toBe(0)
    ctx.storage.deployRoot()
    return cli(ctx, 'finish --yes')
  }
  it('RH-01 지울 수 있는 릴리스가 있으면 수와 명령을 한 줄로 알린다. KVS API는 더 부르지 않는다', async () => {
    const ctx = await stocked()
    expect((await cli(ctx, 'canary --release new2 --weight 5')).code).toBe(0)
    ctx.storage.deployRoot()
    const plain = makeCtx()
    const before = ctx.store.calls
    const r = await cli(ctx, 'finish --yes')
    expect(r.code).toBe(0)
    expect(r.out + r.err).toContain('지울 수 있는 옛 릴리스가 4개 있다. 무엇을 지우는지 보려면: kkanari prune')
    // 안내가 없는 finish와 호출 수가 같다
    await cli(plain, `canary --id ${A} --skip-build --weight 5`, { cwd: makeDist(A).cwd })
    plain.storage.deployRoot()
    const base = plain.store.calls
    await cli(plain, 'finish --yes')
    expect(ctx.store.calls - before).toBe(plain.store.calls - base)
    // 마지막 줄은 그대로 방문자다
    expect(r.last).toMatch(/^방문자: /)
    // 지우지는 않는다
    expect(ctx.storage.deleted).toEqual([])
  })
  it('RH-02 지울 것이 없으면 말하지 않는다', async () => {
    const ctx = make()
    await upload(ctx, 'new1', 2)
    await upload(ctx, 'new2', 1)
    const r = await finished(ctx)
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain('kkanari prune')
  })
  it('RH-03 목록을 읽지 못하면 말하지 않고 넘어간다. finish는 성공이다', async () => {
    const ctx = await stocked()
    ctx.storage.listFolders = async () => {
      throw new Error('AccessDenied')
    }
    const r = await finished(ctx)
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain('kkanari prune')
    expect(ctx.store.channel?.canary).toBeNull()
  })
  it('RH-04 rollback과 --dry-run에는 붙이지 않는다', async () => {
    const ctx = await stocked()
    expect((await cli(ctx, 'canary --release new2 --weight 5')).code).toBe(0)
    ctx.storage.deployRoot()
    expect((await cli(ctx, 'finish --yes --dry-run')).out).not.toContain('kkanari prune')
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain('kkanari prune')
  })
})

describe('prune: 방금 쓰인 릴리스', () => {
  it('RP-20 minAgeDays가 0이어도 하루 안에 롤백한 카나리는 지우지 않는다. 열어 둔 탭이 조각을 더 요청할 수 있다 (마지막 심사에서 찾은 것)', async () => {
    const ctx = await stocked({ keep: 1, minAgeDays: 0 })
    expect((await cli(ctx, 'canary --release old3 --weight 5')).code).toBe(0)
    expect((await cli(ctx, 'rollback')).code).toBe(0)
    const r = await cli(ctx, 'prune --yes')
    expect(r.code).toBe(0)
    expect(ctx.storage.deleted).not.toContain('old3')
    expect(ctx.storage.deleted).toContain('old1')
    // 하루가 지나면 지운다
    ctx.clock.advance(2 * DAY)
    await cli(ctx, 'prune --yes')
    expect(ctx.storage.deleted).toContain('old3')
  })
})
