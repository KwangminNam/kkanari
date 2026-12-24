import { describe, expect, it } from 'vitest'
import { emptyChannel } from '../src/core/actions.js'
import { nextCommands } from '../src/format.js'
import { A, B, HOUR, MIN, T0_SEC, cli, live, makeCtx, makeDist, runOf, justChanged, fastRolledBack } from './helpers.js'

const VISITORS = /^방문자: /

describe('한 바퀴 (알파의 목표)', () => {
  it('L-01 canary → set → rollback', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const start = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(start.code).toBe(0)
    expect(start.out).toContain(`릴리스 ${A}  올림 4 / 건너뜀 0`)
    expect(start.last).toBe(justChanged(`방문자: 5%가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`))
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 5, app: 'shop' })
    expect(ctx.storage.owner).toBe('shop')
    expect(ctx.storage.metas.get(A)).toMatchObject({ app: 'shop', files: 4 })
    // 방문자가 받을 주소로 실제로 받아 봤다
    // 올린 JS와 CSS를 모두 사이트 주소로 받아 본다
    // 올린 JS·CSS를 받아 보고, 사내 배포에 없는 public 파일이 있는지 루트에서 한 번 보고, 시작한 뒤 엣지에 퍼졌는지 한 번 묻는다
    expect([...new Set(ctx.fetched)].sort()).toEqual(['https://shop.example.com/_kk/_canary/now', `https://shop.example.com/_kk/${A}/assets/main.css`, `https://shop.example.com/_kk/${A}/assets/main.js`, 'https://shop.example.com/favicon.ico'])

    const up = await cli(ctx, `set 30 ${A}`)
    expect(up.code).toBe(0)
    expect(up.last).toBe(justChanged(`방문자: 30%가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`))

    const back = await cli(ctx, ['rollback', '--reason', '결제 오류'])
    expect(back.code).toBe(0)
    expect(back.last).toBe(fastRolledBack('방문자: 모두 사내 배포를 본다 (앱 shop)', A))
    expect(ctx.store.channel).toMatchObject({ canary: null, weight: 0 })
    expect(ctx.store.run).toEqual({ kind: 'empty', rev: 4 })

    const log = await cli(ctx, 'history')
    expect(log.out.split('\n').filter(Boolean)).toHaveLength(3)
    expect(log.out).toContain('결제 오류')
    expect(ctx.storage.history.map((h) => [h.action, h.weight])).toEqual([['canary', 5], ['set', 30], ['rollback', 0]])
  })
  it('L-02 canary → 사내 배포 → finish', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build --weight 10`, { cwd })).code).toBe(0)

    // 사내 배포가 아직 없으면 끝낼 수 없다
    const early = await cli(ctx, `finish ${A} --yes`)
    expect(early.code).toBe(3)
    expect(early.err).toContain('사내 배포가 없었다')
    expect(early.last).toBe(`방문자: 아직 10%가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`)
    expect(ctx.store.channel!.canary).toBe(A)

    ctx.storage.deployRoot()
    const done = await cli(ctx, `finish ${A} --yes`)
    expect(done.code).toBe(0)
    expect(done.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'finish', release: A })
  })
  it('L-03 finish는 사람에게 묻는다. 터미널이 아니면 --yes가 있어야 한다', async () => {
    const ch = live(A, 50)
    const ctx = makeCtx({ channel: ch })
    ctx.storage.deployRoot()
    const noTty = await cli(ctx, `finish ${A}`)
    expect(noTty.code).toBe(2)
    expect(noTty.err).toContain(`kkanari finish ${A} --yes`)
    expect(ctx.store.channel!.canary).toBe(A)

    const asked: string[] = []
    const no = await cli(ctx, `finish ${A}`, { interactive: true, confirm: async (q) => (asked.push(q), false) })
    expect(no.code).toBe(3)
    expect(asked[0]).toContain('사내 배포에 이 카나리의 기능이 들어 있는가')
    expect(ctx.store.channel!.canary).toBe(A)

    const yes = await cli(ctx, `finish ${A}`, { interactive: true, confirm: async () => true })
    expect(yes.code).toBe(0)
    expect(ctx.store.channel!.canary).toBeNull()
  })
  it('L-04 finish: 어차피 거절될 것이면 묻기 전에 그 이유를 말한다 (안내대로 --yes를 붙였더니 또 거절되면 안 된다)', async () => {
    const ctx = makeCtx({ channel: live(A, 50) })
    // 시작한 뒤 사내 배포가 없었다
    const noTty = await cli(ctx, `finish ${A}`)
    expect(noTty.code).toBe(3)
    expect(noTty.err).toContain('사내 배포가 없었다')
    expect(noTty.err).not.toContain('--yes를 붙인다')
    const asked: string[] = []
    const tty = await cli(ctx, `finish ${A}`, { interactive: true, confirm: async (q) => (asked.push(q), true) })
    expect(tty.code).toBe(3)
    expect(asked).toEqual([])
    // 카나리가 없을 때도 묻지 않는다
    const none = await cli(makeCtx(), 'finish', { interactive: true, confirm: async (q) => (asked.push(q), true) })
    expect(none.code).toBe(0)
    expect(none.last).toContain('모두 사내 배포를 본다')
    expect(asked).toEqual([])
  })
})

describe('카나리 시작의 순서와 거절 (C)', () => {
  it('C-10 --release는 이미 올라간 릴리스만 받는다. 없는 ID로 지금 코드를 빌드해 내보내지 않는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --release ${A.slice(0, 6)}`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain('--release는 이미 올라간 릴리스만 받는다')
    expect(r.err).toContain(`kkanari canary --id ${A.slice(0, 6)}`)
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.store.channel!.canary).toBeNull()
  })
  it('C-11 올라가 있는 릴리스는 빌드도 dist도 보지 않고 시작한다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --preview --id ${A} --skip-build`, { cwd })).code).toBe(0)
    expect((await cli(ctx, `preview rm ${A}`)).code).toBe(0)
    const again = await cli(ctx, `canary --release ${A} --weight 1`, { cwd: '/nonexistent' })
    expect(again.code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 1 })
  })
  it('C-11b 롤백한 릴리스는 다시 내보낼 수 없다. 롤백이 그 릴리스의 첫 화면을 사내 배포의 것으로 덮어썼다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build`, { cwd })).code).toBe(0)
    expect((await cli(ctx, 'rollback')).code).toBe(0)
    for (const cmd of [`canary --release ${A} --weight 1`, `canary --preview --release ${A}`, `preview add ${A}`]) {
      const again = await cli(ctx, cmd, { cwd: '/nonexistent' })
      expect(again.code, cmd).toBe(3)
      expect(again.err, cmd).toContain('첫 화면(index.html)이 올릴 때와 다르다')
      expect(again.err, cmd).toContain('새로 올린다')
    }
    expect(ctx.store.channel).toMatchObject({ canary: null, previews: [] })
  })
  it('C-12 사내 배포(루트 index.html)가 없으면 시작하지 않는다', async () => {
    const ctx = makeCtx()
    ctx.storage.root = null
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain('버킷 루트에 index.html이 없다')
    expect(ctx.storage.releases.size).toBe(0)
  })
  it('C-13 다른 앱이 쓰는 폴더에는 올리지도 시작하지도 않는다', async () => {
    const ctx = makeCtx()
    ctx.storage.owner = 'toss'
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain("앱 'toss'")
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.storage.owner).toBe('toss')
    expect(ctx.store.channel!.canary).toBeNull()
  })
  it('C-14 다른 앱이 올린 릴리스는 내보내지 않는다', async () => {
    const ctx = makeCtx()
    ctx.storage.metas.set(B, { id: B, app: 'toss', createdAt: '', actor: 'x', files: 1, bytes: 1 })
    const r = await cli(ctx, `canary --release ${B}`)
    expect(r.code).toBe(3)
    expect(r.err).toContain("앱 'toss'")
    expect(ctx.store.channel!.canary).toBeNull()
  })
  it('C-15 다른 카나리가 진행 중이면 빌드하기 전에 거절한다', async () => {
    const ctx = makeCtx({ channel: live(A, 25) })
    const { cwd } = makeDist(B)
    const r = await cli(ctx, `canary --id ${B} --skip-build`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain(`카나리 ${A}가 진행 중이다`)
    expect(ctx.storage.releases.size).toBe(0)
  })
  it('C-16 자산 주소가 릴리스 폴더를 가리키지 않는 빌드는 올리지 않는다 (빌드 플러그인을 빠뜨림)', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A, { 'index.html': '<script type="module" src="/assets/main.js"></script>' })
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(2)
    expect(r.err).toContain(`/_kk/${A}/로 시작하지 않는다`)
    expect(ctx.storage.releases.size).toBe(0)
  })
  it('C-17 올린 파일을 사이트 주소로 받지 못하면 시작하지 않고, 이어 갈 명령에 처음 옵션을 그대로 붙인다', async () => {
    const ctx = makeCtx()
    const real = ctx.fetch
    ctx.fetch = async () => ({ status: 403, headers: {}, body: Buffer.from('') })
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --weight 1`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain('응답 403')
    expect(r.err).toContain(`kkanari canary --release ${A} --weight 1`)
    expect(ctx.store.channel!.canary).toBeNull()
    // 원인을 고친 뒤 안내한 명령을 그대로 치면 처음 뜻대로(1%) 시작한다
    ctx.fetch = real
    const cmd = /kkanari canary --release \S+ --weight \S+/.exec(r.err)![0]
    expect((await cli(ctx, cmd)).code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 1 })
  })
  it('C-18 업로드가 중간에 끊기면 방문자는 그대로이고, 같은 명령을 다시 치면 이어서 올린다', async () => {
    const ctx = makeCtx()
    ctx.storage.crashAfter = 2
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(1)
    expect(r.err).toContain('방문자는 바뀌지 않았다')
    expect(ctx.store.channel!.canary).toBeNull()
    expect(ctx.storage.metas.has(A)).toBe(false)
    ctx.storage.crashAfter = null
    const again = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(again.code).toBe(0)
    expect(again.out).toContain('올림 2 / 건너뜀 2')
  })
  it('C-19 --replace는 명령을 친 순간의 카나리를 교체한다. 그새 다른 카나리로 바뀌었으면 하지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 25) })
    const { cwd } = makeDist(B)
    const C = 'c3d4e5f'
    // 내가 올리는 사이에 다른 사람이 C로 교체했다
    ctx.storage.upload = ((orig) => async (...args: Parameters<typeof orig>) => {
      const res = await orig(...args)
      const ch = live(C, 5, { rev: 6 })
      ctx.store.put(ch, runOf(ch))
      return res
    })(ctx.storage.upload.bind(ctx.storage))
    const r = await cli(ctx, `canary --id ${B} --skip-build --replace`, { cwd })
    expect(r.code).toBe(3)
    expect(r.err).toContain(`${A}가 아니다`)
    expect(ctx.store.channel!.canary).toBe(C)
  })
  it('C-20 --dry-run은 올리지도 바꾸지도 않는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --dry-run`, { cwd })
    expect(r.code).toBe(0)
    expect(r.out).toContain('--dry-run')
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.storage.owner).toBeNull()
    expect(ctx.store.channel!.canary).toBeNull()
    expect(ctx.storage.history).toEqual([])
  })
})

describe('고장 나도 롤백은 된다 (온콜)', () => {
  it('O-01 S3가 전부 실패해도 롤백하고, 방문자가 무엇을 보는지 말한다', async () => {
    const ctx = makeCtx({ channel: live(A, 50) })
    ctx.storage.down = new Error('AccessDenied')
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(0)
    expect(ctx.store.channel!.canary).toBeNull()
    expect(r.out).toContain('이력을 남기지 못했다')
    expect(r.out).toContain('방문자에게는 반영됐다')
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    // CI에서는 기록 실패를 종료 코드로 알린다. 그래도 롤백은 됐다
    const ctx2 = makeCtx({ channel: live(A, 50) })
    ctx2.storage.down = new Error('AccessDenied')
    expect((await cli(ctx2, 'rollback', { env: { CI: 'true' } })).code).toBe(6)
    expect(ctx2.store.channel!.canary).toBeNull()
  })
  it('O-02 진행 상태가 깨졌거나 없어도 롤백한다 (읽지도 않는다)', async () => {
    for (const raw of ['not json', '{"v":9,"r":1}', null]) {
      const ctx = makeCtx({ channel: live(A, 50) })
      if (raw === null) ctx.store.values.delete('state.run')
      else ctx.store.values.set('state.run', raw)
      const r = await cli(ctx, 'rollback')
      expect(r.code, String(raw)).toBe(0)
      expect(ctx.store.channel!.canary).toBeNull()
      expect(ctx.store.run).toEqual({ kind: 'empty', rev: 6 })
      expect(ctx.store.log).toEqual(['Describe', 'GetKey', 'UpdateKeys'])
    }
  })
  it('O-03 KVS가 응답하지 않으면 실패라고 말하고, 방문자를 "바뀌지 않았다"고 단정하지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 50) })
    ctx.store.down = new Error('KVS 요청이 8초 안에 끝나지 않았다')
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(1)
    expect(r.err).toContain('8초')
    // 엣지에 물어 지금 보는 것을 말하되, 이 명령이 반영됐는지는 모른다고 한다
    expect(r.last).toContain('이 명령이 반영됐는지는 확인하지 못했다')
    expect(r.last).not.toContain('바뀐 것은 없다')
  })
  it('O-04 설정의 KVS 키가 틀리면 "이미 롤백됐다"고 하지 않는다. 아무것도 쓰지 않는다', async () => {
    // 실제 카나리는 'state' 키에 있고, 이 설정은 'stat'을 본다
    const ctx = makeCtx({ config: { provider: { type: 'aws', region: 'ap-northeast-2', bucket: 'b', kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd', key: 'stat' } }, channel: live(A, 48), key: 'state' })
    Object.defineProperty(ctx.store, 'key', { value: 'stat' })
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(1)
    expect(r.err).toContain('확인하지 못했다')
    expect(r.err).toContain("provider.key('stat')")
    expect(r.err).not.toContain('카나리가 없다')
    expect(ctx.store.log).not.toContain('UpdateKeys')
    expect(ctx.store.values.has('stat')).toBe(false)
    const s = await cli(ctx, 'status')
    expect(s.last).toBe('방문자: 확인하지 못했다. KVS에 값이 없다 (앱 shop)')
    // 실측에서 나온 것: status가 0으로 끝나 스크립트가 "카나리 없음"으로 읽을 수 있었다
    expect(s.code).toBe(1)
  })
  it('O-04b 카나리가 없을 때 ID를 주면 "카나리 없음이다"가 아니라 없다고 말한다', async () => {
    const ctx = makeCtx({})
    const r = await cli(ctx, `finish ${A} --yes`)
    expect(r.code).toBe(3)
    expect(r.err).toContain(`지금은 카나리가 없다. ${A}가 아니다`)
  })
  it('O-05 ID 없이 친 롤백은 그새 카나리가 바뀌어도 지금 나가는 것을 끄고, 달랐다고 말한다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.store.beforeWrite = () => {
      const ch = live(B, 40, { rev: 6 })
      ctx.store.put(ch, runOf(ch))
    }
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(0)
    expect(ctx.store.channel!.canary).toBeNull()
    expect(r.out).toContain(`카나리 ${A} 5% → 카나리 ${B} 40%`)
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'rollback', release: B })
  })
  it('O-06 ID를 준 롤백은 그 카나리일 때만 끈다', async () => {
    const ctx = makeCtx({ channel: live(B, 40) })
    const wrong = await cli(ctx, `rollback ${A}`)
    expect(wrong.code).toBe(3)
    expect(wrong.err).toContain(`${A}가 아니다`)
    expect(ctx.store.channel!.canary).toBe(B)
    expect((await cli(ctx, `rollback ${B}`)).code).toBe(0)
    // 이미 꺼진 것을 다시 꺼도 실패가 아니다
    const again = await cli(ctx, `rollback ${B}`)
    expect(again.code).toBe(0)
    expect(again.out).toContain('이미 꺼져 있다')
  })
  it('O-07 다른 앱의 키면 롤백도 거절하고 --force를 알려 준다. --force는 끄되 주인을 바꾸지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 50, { app: 'toss' }) })
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(3)
    expect(r.err).toContain('kkanari rollback --force')
    expect(ctx.store.channel!.canary).toBe(A)
    const forced = await cli(ctx, 'rollback --force')
    expect(forced.code).toBe(0)
    expect(ctx.store.channel).toMatchObject({ canary: null, app: 'toss' })
  })
})

describe('본 것과 달라졌으면 하지 않는다 (R1)', () => {
  describe('ID 없이 비율을 올릴 때는 무엇을 올리는지 확인받는다', () => {
    it('R1-10 터미널: 카나리와 비율 변화를 보여 주고 묻는다. 아니라고 하면 바꾸지 않는다', async () => {
      const ctx = makeCtx({ channel: live(B, 1) })
      const asked: string[] = []
      const no = await cli(ctx, 'set 50', { interactive: true, confirm: async (q) => (asked.push(q), false) })
      expect(asked[0]).toContain(`카나리 ${B}`)
      expect(asked[0]).toContain('1% → 50%')
      expect(no.code).toBe(3)
      expect(no.err.trim().split('\n').at(-1)).toContain(`1%가 카나리 ${B}`)
      expect(ctx.store.channel!.weight).toBe(1)
      const yes = await cli(ctx, 'set 50', { interactive: true, confirm: async () => true })
      expect(yes.code).toBe(0)
      expect(ctx.store.channel!.weight).toBe(50)
    })
    it('R1-11 묻는 사이에 다른 카나리로 바뀌면 하지 않는다', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      const r = await cli(ctx, 'set 50', {
        interactive: true,
        confirm: async () => {
          const ch = live(B, 1, { rev: 6 })
          ctx.store.put(ch, runOf(ch))
          return true
        },
      })
      expect(r.code).toBe(3)
      expect(ctx.store.channel).toMatchObject({ canary: B, weight: 1 })
    })
    it('R1-12 묻는 사이에 비율이 바뀌어도 하지 않는다', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      const r = await cli(ctx, 'set 25', {
        interactive: true,
        confirm: async () => {
          const ch = live(A, 50, { rev: 6 })
          ctx.store.put(ch, runOf(ch))
          return true
        },
      })
      expect(r.code).toBe(3)
      expect(ctx.store.channel!.weight).toBe(50)
    })
    it('R1-16 묻는 사이에 같은 릴리스를 누가 껐다가 다시 시작했으면 하지 않는다 (A6)', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      const r = await cli(ctx, 'set 30', {
        interactive: true,
        confirm: async () => {
          // 온콜이 끄고, 같은 릴리스를 5%로 다시 냈다. ID와 비율은 그대로다
          const ch = live(A, 5, { rev: 7, salt: `${A}.restarted` })
          ctx.store.put(ch, runOf(ch))
          return true
        },
      })
      expect(r.code).toBe(3)
      expect(r.err).toContain('다시 시작')
      expect(ctx.store.channel!.weight).toBe(5)
    })
    it('R1-17 명령이 겹쳐 다시 읽었을 때 같은 릴리스가 다시 시작돼 있으면 하지 않는다 (A6)', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      ctx.store.beforeWrite = () => {
        const ch = live(A, 5, { rev: 7, salt: `${A}.restarted` })
        ctx.store.put(ch, runOf(ch))
      }
      const r = await cli(ctx, `set 50 ${A}`)
      expect(r.code).toBe(3)
      expect(ctx.store.channel!.weight).toBe(5)
    })
    it('R1-18 finish: 묻는 사이에 다른 카나리로 바뀌거나 비율이 바뀌었으면 끝내지 않는다. 질문에 무엇을 끝내는지 적는다', async () => {
      const ctx = makeCtx({ channel: live(A, 20) })
      ctx.storage.deployRoot()
      const asked: string[] = []
      const swapped = await cli(ctx, 'finish', {
        interactive: true,
        confirm: async (q) => {
          asked.push(q)
          const ch = live(B, 20, { rev: 7 })
          ctx.store.put(ch, runOf(ch))
          return true
        },
      })
      expect(asked[0]).toContain(`카나리 ${A}`)
      expect(swapped.code).toBe(3)
      expect(ctx.store.channel!.canary).toBe(B)
      const ctx2 = makeCtx({ channel: live(A, 20) })
      ctx2.storage.deployRoot()
      const moved = await cli(ctx2, 'finish', {
        interactive: true,
        confirm: async () => {
          const ch = live(A, 30, { rev: 7 })
          ctx2.store.put(ch, runOf(ch))
          return true
        },
      })
      expect(moved.code).toBe(3)
      expect(ctx2.store.channel).toMatchObject({ canary: A, weight: 30 })
    })
    it('R1-19 set: 비율이 얼마에서 얼마로 바뀌었는지 출력에 적는다 (보던 값과 달랐으면 여기서 안다)', async () => {
      const ctx = makeCtx({ channel: live(A, 25) })
      const r = await cli(ctx, `set 10 ${A}`)
      expect(r.code).toBe(0)
      expect(r.out).toContain('25%에서 10%로 내렸다')
      expect((await cli(ctx, `set 40 ${A}`)).out).toContain('10%에서 40%로 올렸다')
    })
    it('R1-13 내릴 때, ID를 붙였을 때, --yes를 붙였을 때는 묻지 않는다', async () => {
      const never = { interactive: true, confirm: async () => { throw new Error('묻지 않아야 한다') } }
      const down = makeCtx({ channel: live(A, 50) })
      expect((await cli(down, 'set 10', never)).code).toBe(0)
      expect((await cli(down, 'set 0', never)).code).toBe(0)
      const withId = makeCtx({ channel: live(A, 5) })
      expect((await cli(withId, `set 25 ${A}`, never)).code).toBe(0)
      const yes = makeCtx({ channel: live(A, 5) })
      expect((await cli(yes, 'set 25 --yes', never)).code).toBe(0)
      expect(yes.store.channel!.weight).toBe(25)
    })
    it('R1-14 물을 수 없는 곳(파이프)에서는 하지 않고, 그대로 치면 되는 명령을 알려 준다', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      const r = await cli(ctx, 'set 25')
      expect(r.code).toBe(2)
      expect(r.err).toContain(`kkanari set 25 ${A}`)
      expect(r.err.trim().split('\n').at(-1)).toContain(`5%가 카나리 ${A}`)
      expect(ctx.store.channel!.weight).toBe(5)
      expect((await cli(ctx, `set 25 ${A}`)).code).toBe(0)
    })
    it('R1-15 카나리가 없으면 묻지 않고 원래 안내대로 거절한다', async () => {
      const r = await cli(makeCtx(), 'set 25', { interactive: true, confirm: async () => { throw new Error('묻지 않아야 한다') } })
      expect(r.code).toBe(3)
    })
  })
  it('R1-01 set을 실행하는 사이에 다른 카나리로 바뀌면 그 카나리의 비율을 바꾸지 않는다', async () => {
    const ctx = makeCtx({ channel: live(B, 5) })
    ctx.store.beforeWrite = () => {
      const ch = live(A, 5, { rev: 6 })
      ctx.store.put(ch, runOf(ch))
    }
    const r = await cli(ctx, 'set 30 --yes')
    expect(r.code).toBe(3)
    expect(r.err).toContain(`카나리 ${B} 5% → 카나리 ${A} 5%`)
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 5 })
  })
  it('R1-02 그새 비율이 바뀌었으면(자동 진행, 다른 터미널) 덮어쓰지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.store.beforeWrite = () => {
      const ch = live(A, 50, { rev: 6 })
      ctx.store.put(ch, runOf(ch))
    }
    const r = await cli(ctx, `set 10 ${A}`)
    expect(r.code).toBe(3)
    expect(ctx.store.channel!.weight).toBe(50)
  })
  it('R1-03 그새 롤백됐으면 set이 되살리지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.store.beforeWrite = () => ctx.store.put(emptyChannel('shop', 6), null)
    const r = await cli(ctx, 'set 30 --yes')
    expect(r.code).toBe(3)
    expect(ctx.store.channel!.canary).toBeNull()
  })
  it('R1-04 상태가 같은데 ETag만 바뀌었으면(같은 KVS의 다른 앱이 씀) 다시 해서 반영한다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.store.beforeWrite = () => {
      ctx.store.values.set('other-app', '{}')
      // put은 ETag를 올린다. 값은 그대로다
      ctx.store.put(ctx.store.channel!, runOf(ctx.store.channel!))
    }
    const r = await cli(ctx, 'set 30 --yes')
    expect(r.code).toBe(0)
    expect(ctx.store.channel!.weight).toBe(30)
    expect(ctx.store.log.filter((c) => c === 'UpdateKeys')).toHaveLength(2)
  })
  it('R1-05 계속 겹치면 4번 뒤에 그만두고 종료 코드 4', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const bump = () => {
      ctx.store.put(ctx.store.channel!, runOf(ctx.store.channel!))
      ctx.store.beforeWrite = bump
    }
    ctx.store.beforeWrite = bump
    const r = await cli(ctx, 'set 30 --yes')
    expect(r.code).toBe(4)
    expect(ctx.store.channel!.weight).toBe(5)
    expect(ctx.store.log.filter((c) => c === 'UpdateKeys')).toHaveLength(4)
  })
  it('R1-06 같은 명령을 두 번 쳐도 결과가 같다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    expect((await cli(ctx, `set 30 ${A}`)).code).toBe(0)
    expect((await cli(ctx, `set 30 ${A}`)).code).toBe(0)
    expect(ctx.store.channel!.weight).toBe(30)
    ctx.storage.deployRoot()
    expect((await cli(ctx, `finish ${A} --yes`)).code).toBe(0)
    const twice = await cli(ctx, `finish ${A} --yes`)
    expect(twice.code).toBe(3)
    expect(twice.err).toContain('지금은 카나리가 없다')
  })
  it('R1-07 CI에서는 set과 finish에 ID가 필요하다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    for (const cmd of ['set 30 --yes', 'finish --yes']) {
      const r = await cli(ctx, cmd, { env: { CI: 'true' } })
      expect(r.code, cmd).toBe(2)
      expect(r.err).toContain('<id>')
    }
    expect(ctx.store.log).toEqual([])
    expect((await cli(ctx, `set 30 ${A}`, { env: { CI: 'true' } })).code).toBe(0)
  })
})

describe('유효 시간 (E)', () => {
  it('E-10 유효 시간(30분) 뒤에는 꺼졌다고 말하고, 처음 비율로 다시 시작하는 명령을 준다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    await cli(ctx, `canary --id ${A} --skip-build --weight 1`, { cwd })
    await cli(ctx, `set 20 ${A}`)
    ctx.clock.advance(29 * MIN)
    expect((await cli(ctx, 'status')).last).toContain('20%가 카나리')
    ctx.clock.advance(2 * MIN)
    const s = await cli(ctx, 'status')
    expect(s.last).toBe(`방문자: 모두 사내 배포를 본다. 카나리 ${A}는 유효 시간이 지나 꺼졌다 (앱 shop)`)
    // 다시 시작하는 명령은 20%가 아니라 처음의 1%다
    expect(s.out).toContain(`kkanari canary --release ${A} --weight 1`)
  })
  it('E-11 set을 하면 유효 시간이 다시 30분이 된다', async () => {
    const ctx = makeCtx({ channel: live(A, 5, { expires: T0_SEC + 60 }) })
    await cli(ctx, `set 5 ${A}`)
    expect(ctx.store.channel!.expires).toBe(T0_SEC + 1800)
  })
})

describe('안내하는 명령은 그대로 쳐도 된다 (R5)', () => {
  it('R5-01 status가 안내하는 명령을 뽑아 그대로 실행하면 모두 받아들여진다', async () => {
    const states = [
      () => makeCtx(),
      () => makeCtx({ channel: live(A, 5) }),
      () => makeCtx({ channel: live(A, 20, { expires: T0_SEC - 1 }), run: runOf(live(A, 20), { initialWeight: 1 }) }),
    ]
    let ran = 0
    for (const make of states) {
      const probe = make()
      const { out } = await cli(probe, 'status')
      const lines = out.split('\n')
      const cmds = lines.slice(lines.indexOf('다음') + 1, -2).map((l) => l.trim().split(/\s{3,}/)[0] as string)
      expect(cmds.length).toBeGreaterThan(0)
      for (const cmd of cmds) {
        const ctx = make()
        ctx.storage.metas.set(A, { id: A, app: 'shop', createdAt: '', actor: 'x', files: 1, bytes: 1 })
        ctx.storage.releases.set(A, new Map([['index.html', 'x']]))
        ctx.storage.deployRoot()
        const { cwd } = makeDist('zzz0000')
        ctx.config.build.releaseId = () => 'zzz0000'
        const r = await cli(ctx, cmd.replace('<비율>', '30') + (cmd.includes('finish') ? ' --yes' : '') + (cmd === 'kkanari canary' ? ' --skip-build' : ''), { cwd })
        expect(r.code, `${cmd}\n${r.err}`).toBe(0)
        ran++
      }
    }
    expect(ran).toBeGreaterThanOrEqual(6)
  })
  it('R5-02 안내에는 늘 카나리 ID가 들어 있다 (그새 바뀐 카나리에 적용되지 않게)', () => {
    const s = { app: 'shop', kvs: 'ok', otherApp: null, canary: A, live: true, weight: 5, expires: null, previews: [], segments: [], fixed: {}, run: 'run', startedAt: 1, by: 'x', initialWeight: 5 } as const
    for (const n of nextCommands(s)) expect(n.command, n.command).toContain(A)
  })
  it('R5-03 옛 명령은 무엇을 대신 쓰는지 알려 주고 2로 끝난다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    for (const [cmd, hint] of [['deploy', 'kkanari canary'], ['promote', 'kkanari finish'], ['revert', 'kkanari rollback']] as const) {
      const r = await cli(ctx, cmd)
      expect(r.code).toBe(2)
      expect(r.err).toContain(hint)
    }
    expect(ctx.store.log).toEqual([])
  })
})

describe('마지막 줄과 --json', () => {
  it('J-01 바꾸는 명령은 성공하든 거절되든 마지막 줄이 방문자 이야기다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    for (const cmd of [`set 10 ${A}`, 'set 999', `set 10 ${B}`, `finish ${A} --yes`, 'rollback', 'rollback', `canary --release ${B}`]) {
      const r = await cli(ctx, cmd)
      expect(r.last, cmd).toMatch(VISITORS)
    }
  })
  it('J-02 --json은 한 줄이고 같은 내용을 담는다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const s = JSON.parse((await cli(ctx, 'status --json')).out)
    expect(s).toMatchObject({ ok: true, app: 'shop', canary: A, weight: 5, live: true, kvs: 'ok' })
    expect(s.visitors).toMatch(VISITORS)
    expect(s.next).toContain(`kkanari rollback ${A}`)
    const bad = await cli(ctx, `set 10 ${B} --json`)
    expect(bad.code).toBe(3)
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false, exitCode: 3, visitors: expect.stringMatching(VISITORS) })
    const done = JSON.parse((await cli(ctx, 'rollback --json')).out)
    expect(done).toMatchObject({ ok: true, canary: null, visitors: justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)') })
  })
  it('J-03 status는 값을 읽을 수 없으면 그렇게 말한다', async () => {
    const ctx = makeCtx()
    ctx.store.values.set('state', 'not json')
    const r = await cli(ctx, 'status')
    expect(r.code).toBe(0)
    expect(r.out).toContain('KVS 값을 읽을 수 없다')
    expect(r.out).toContain('kkanari rollback --force')
    expect((await cli(ctx, 'rollback --force')).code).toBe(0)
    expect(ctx.store.channel).toEqual(emptyChannel('shop', 1))
  })
})

describe('KVS API 호출 수 예산 (1,000번에 $1)', () => {
  const calls = async (ctx: ReturnType<typeof makeCtx>, cmd: string, io = {}) => {
    ctx.store.calls = 0
    ctx.store.log = []
    const r = await cli(ctx, cmd, io)
    return { n: ctx.store.calls, log: ctx.store.log, r }
  }
  it('$-01 status는 2번이고 Describe를 부르지 않는다', async () => {
    const { n, log } = await calls(makeCtx({ channel: live(A, 5) }), 'status')
    expect(n).toBe(2)
    expect(log).toEqual(['GetKey', 'GetKey'])
  })
  it('$-02 history는 KVS를 부르지 않는다', async () => {
    expect((await calls(makeCtx(), 'history')).n).toBe(0)
  })
  it('$-03 rollback은 3번', async () => {
    const { n, log } = await calls(makeCtx({ channel: live(A, 5) }), 'rollback')
    expect(log).toEqual(['Describe', 'GetKey', 'UpdateKeys'])
    expect(n).toBe(3)
  })
  it('$-04 set과 finish는 6번 이하', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    expect((await calls(ctx, `set 30 ${A}`)).n).toBeLessThanOrEqual(6)
    ctx.storage.deployRoot()
    expect((await calls(ctx, `finish ${A} --yes`)).n).toBeLessThanOrEqual(6)
  })
  it('$-05 canary는 6번 이하', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    const { n, r } = await calls(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(0)
    expect(n).toBeLessThanOrEqual(6)
  })
  it('$-06 거절되는 명령과 옵션 오타는 쓰기를 부르지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    for (const cmd of ['set 999', `set 10 ${B}`, 'rollback --dryrun', 'set 10 --force', `canary --release ${B}`]) {
      const { log, r } = await calls(ctx, cmd)
      expect(r.code, cmd).not.toBe(0)
      expect(log, cmd).not.toContain('UpdateKeys')
    }
    expect((await calls(ctx, 'rollback --dryrun')).n).toBe(0)
  })
})
