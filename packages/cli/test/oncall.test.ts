import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConflictError } from '../src/ports/index.js'
import { A, B, cli, live, makeCtx, type TestCtx, justChanged } from './helpers.js'

/** 급할 때: 마지막 줄은 지금 방문자가 실제로 보는 것이어야 한다 (알파 심사 A2~A4) */

const PROVIDER = { type: 'aws' as const, region: 'ap-northeast-2', bucket: 'shop-site', kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd', siteUrl: 'https://shop.example.com' }

/** 쓰기는 됐는데 응답을 받지 못한 상황. how에 따라 SDK가 다시 시도하다 자기 쓰기와 충돌하거나, 그냥 끊긴다 */
function loseWriteResponse(ctx: TestCtx, how: 'conflict' | 'timeout'): void {
  const real = ctx.store.write.bind(ctx.store)
  let once = true
  ctx.store.write = async (channel, run, etag) => {
    await real(channel, run, etag)
    if (once) {
      once = false
      throw how === 'conflict' ? new ConflictError() : Object.assign(new Error('socket hang up'), { name: 'TimeoutError' })
    }
  }
}

describe('A2 --dry-run의 마지막 줄은 지금 상태다', () => {
  it('O-01 100% 카나리에 rollback --dry-run: 마지막 줄은 "모두 카나리", 될 상태는 그 위에 "실행하면:"으로', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    const r = await cli(ctx, 'rollback --dry-run')
    expect(r.code).toBe(0)
    expect(r.last).toBe(`방문자: 모두 카나리 ${A}를 본다 (앱 shop)`)
    expect(r.out).toContain('실행하면: 방문자: 모두 사내 배포를 본다 (앱 shop)')
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('O-02 --json의 visitors도 지금 상태이고, 될 상태는 wouldBe에 있다', async () => {
    const r = await cli(makeCtx({ channel: live(A, 100) }), 'rollback --dry-run --json')
    const j = JSON.parse(r.out)
    expect(j.visitors).toBe(`방문자: 모두 카나리 ${A}를 본다 (앱 shop)`)
    expect(j.canary).toBe(A)
    expect(j.wouldBe.visitors).toBe('방문자: 모두 사내 배포를 본다 (앱 shop)')
    expect(j.wouldBe.canary).toBe(null)
  })
  it('O-03 set --dry-run도 같다', async () => {
    const r = await cli(makeCtx({ channel: live(A, 5) }), `set 40 ${A} --dry-run`)
    expect(r.last).toBe(`방문자: 5%가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`)
    expect(r.out).toContain(`실행하면: 방문자: 40%가 카나리 ${A}`)
  })
})

describe('A3 엣지가 다른 말을 하면 "모두 사내 배포를 본다"고 하지 않는다', () => {
  /** 사이트는 state 키로 카나리를 내보내는데, 이 설정은 빈 값이 든 staging 키를 본다 */
  function wrongKey(): TestCtx {
    const real = makeCtx({ channel: live(A, 100) })
    const ctx = makeCtx({ config: { provider: { ...PROVIDER, key: 'staging' } } })
    ctx.fetch = real.fetch
    return ctx
  }
  it.each(['rollback', 'status', 'rollback --json'])('O-10 설정의 키가 다른 값을 가리킬 때 %s: 확인하지 못했다, 1', async (cmd) => {
    const r = await cli(wrongKey(), cmd)
    expect(r.code).toBe(1)
    const last = cmd.includes('--json') ? JSON.parse(r.out).visitors : r.last
    expect(last).toContain('방문자: 확인하지 못했다')
    expect(last).not.toContain('모두 사내 배포를 본다')
    expect(last).toContain(A)
  })
  it('O-11 같은 설정인데 엣지가 카나리를 내보내고 있고 KVS API는 없다고 하면: 확인하지 못했다', async () => {
    const ctx = makeCtx()
    const real = ctx.fetch
    ctx.fetch = async (url, h) =>
      url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ c: A, w: 10000, e: null, g: [], f: {}, h: ctx.site.options.id, r: 9 })) } : real(url, h)
    const r = await cli(ctx, 'status')
    expect(r.code).toBe(1)
    expect(r.last).toContain('방문자: 확인하지 못했다')
  })
  it('O-12 방금 롤백해 엣지에 아직 퍼지지 않은 것(엣지의 번호가 더 작다)은 정상이다', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    const real = ctx.fetch
    ctx.fetch = async (url, h) =>
      url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ c: A, w: 10000, e: null, g: [], f: {}, h: ctx.site.options.id, r: 5 })) } : real(url, h)
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(0)
    expect(r.last).not.toContain('확인하지 못했다')
    expect(r.last).toContain('퍼지는 중')
  })
  describe('퍼지는 중이면 마지막 줄이 그렇게 말한다', () => {
    const lagging = (ctx: TestCtx, edge: { c: string | null; w: number; r: number }) => {
      const real = ctx.fetch
      ctx.fetch = async (url, h) =>
        url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ ...edge, e: null, g: [], f: {}, h: ctx.site.options.id })) } : real(url, h)
    }
    it('O-16 롤백 직후: 엣지는 아직 카나리를 내보낸다. status도 rollback도 그것을 말하고, 종료 코드는 0이다', async () => {
      const ctx = makeCtx({ channel: live(A, 100) })
      lagging(ctx, { c: A, w: 10000, r: 5 })
      const r = await cli(ctx, 'rollback')
      expect(r.code).toBe(0)
      expect(r.last).toContain('모두 사내 배포를 보게 된다')
      expect(r.last).toContain(`아직 카나리 ${A} 100%`)
      expect(r.last).toContain('1~2분')
      const st = await cli(ctx, 'status')
      expect(st.code).toBe(0)
      expect(st.last).toContain(`아직 카나리 ${A} 100%`)
      const json = JSON.parse((await cli(ctx, 'status --json')).out)
      expect(json.spreading).toMatchObject({ canary: A, weight: 100 })
    })
    it('O-20 고정을 푼 직후: 엣지는 아직 그 대상에게 고정된 릴리스를 준다. status가 그것을 말한다', async () => {
      const ctx = makeCtx({ channel: live(A, 0, { canary: null, fixed: {} }) })
      const real = ctx.fetch
      ctx.fetch = async (url, h) =>
        url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ c: null, w: 0, e: null, g: [], f: { qa: 'fx1' }, h: ctx.site.options.id, r: 4 })) } : real(url, h)
      const st = await cli(ctx, 'status')
      expect(st.last).toContain('퍼지는 중')
      expect(st.last).toContain('고정된 대상 qa → fx1')
    })
    it('O-21 무엇이 다른지 못 봐도 엣지가 뒤처졌으면 퍼지는 데 걸린다고 말한다 (미리 보기 등)', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      lagging(ctx, { c: A, w: 500, r: 4 })
      const st = await cli(ctx, 'status')
      expect(st.last).toContain(`5%가 카나리 ${A}`)
      expect(st.last).toContain('1~2분')
    })
    it('O-17 시작 직후: 엣지는 아직 카나리가 없다', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      lagging(ctx, { c: null, w: 0, r: 4 })
      const st = await cli(ctx, 'status')
      expect(st.code).toBe(0)
      expect(st.last).toContain(`5%가 카나리 ${A}`)
      expect(st.last).toContain('아직 카나리 없음')
    })
    it('O-18 비율을 바꾼 직후: 엣지는 아직 옛 비율이다', async () => {
      const ctx = makeCtx({ channel: live(A, 50) })
      lagging(ctx, { c: A, w: 500, r: 4 })
      expect((await cli(ctx, 'status')).last).toContain(`아직 카나리 ${A} 5%`)
    })
    it('O-19 엣지가 따라왔으면 아무 말도 붙이지 않는다', async () => {
      const ctx = makeCtx({ channel: live(A, 5) })
      const st = await cli(ctx, 'status')
      expect(st.last).toBe(`방문자: 5%가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`)
    })
  })
  it('O-13 사이트가 응답하지 않으면 KVS의 값대로 말한다 (롤백이 사이트 장애에 막히지 않는다)', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    ctx.site.down = new Error('ECONNREFUSED')
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
  })
})

describe('읽지 못했을 때도 마지막 줄이 있다', () => {
  it.each(['status', 'rollback', `set 30 ${A}`])('O-15 KVS가 답하지 않을 때 %s: 확인하지 못했다, 1', async (cmd) => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.store.down = Object.assign(new Error('timeout'), { name: 'TimeoutError' })
    const r = await cli(ctx, cmd)
    expect(r.code).toBe(1)
    // KVS는 못 읽었지만 엣지에 물어 방문자가 지금 보는 것을 말한다. 명령이 반영됐는지는 모른다고 한다
    expect(r.last).toContain('확인하지 못했다')
    expect(r.last).toContain(`카나리 ${A}`)
    expect(r.last).not.toContain('바뀐 것은 없다')
  })
})

describe('A4 쓰기는 됐는데 응답을 받지 못했을 때', () => {
  it.each(['conflict', 'timeout'] as const)('O-20 rollback <id> (%s): 다시 읽어 꺼져 있으면 성공이다', async (how) => {
    const ctx = makeCtx({ channel: live(A, 100) })
    loseWriteResponse(ctx, how)
    const r = await cli(ctx, `rollback ${A}`)
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
    expect(r.out).not.toContain('바꾸지 않았다')
    expect(ctx.storage.history.map((h) => h.action)).toEqual(['rollback'])
  })
  it('O-21 rollback <id>를 두 사람이 겹쳐 쳐도 둘 다 0이다', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    const other = makeCtx()
    Object.assign(other, { store: ctx.store, storage: ctx.storage, fetch: ctx.fetch })
    ctx.store.beforeWrite = async () => void (await cli(other, `rollback ${A}`))
    const r = await cli(ctx, `rollback ${A}`)
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
  })
  it.each(['conflict', 'timeout'] as const)('O-22 set (%s): 내 쓰기가 들어간 것을 확인하면 성공이다', async (how) => {
    const ctx = makeCtx({ channel: live(A, 5) })
    loseWriteResponse(ctx, how)
    const r = await cli(ctx, `set 30 ${A}`)
    expect(r.code).toBe(0)
    expect(r.last).toBe(justChanged(`방문자: 30%가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`))
  })
  it('O-23 쓰기가 실패했고 다시 읽어도 내 쓰기가 아니면: 확인하지 못했다, 1', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.store.write = async () => {
      throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' })
    }
    const r = await cli(ctx, `set 30 ${A}`)
    expect(r.code).toBe(1)
    // KVS는 못 읽었지만 엣지에 물어 방문자가 지금 보는 것을 말한다. 명령이 반영됐는지는 모른다고 한다
    expect(r.last).toContain('확인하지 못했다')
    expect(r.last).toContain(`카나리 ${A}`)
    expect(r.last).not.toContain('바뀐 것은 없다')
  })
})

describe('ID가 틀렸을 때: 맞는 명령과 지금 방문자가 보는 것을 알려 준다', () => {
  it('O-30 rollback', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const r = await cli(ctx, `rollback ${B}`)
    expect(r.code).toBe(3)
    expect(r.err).toContain(`오류: 지금 나가는 카나리는 ${A}이다. ${B}가 아니다. 아무것도 바꾸지 않았다`)
    expect(r.err).toContain(`이 카나리를 끄려면: kkanari rollback ${A}`)
    expect(r.last).toBe(`방문자: 아직 5%가 카나리 ${A}, 나머지는 사내 배포를 본다 (앱 shop)`)
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('O-31 set, approve, finish, pause: 친 명령에서 ID만 바꿔 보여 준다', async () => {
    for (const [cmd, again] of [
      [`set 25 ${B}`, `kkanari set 25 ${A}`],
      [`approve ${B} --to 25`, `kkanari approve ${A} --to 25`],
      [`finish ${B} --yes`, `kkanari finish ${A} --yes`],
      [`pause ${B}`, `kkanari pause ${A}`],
    ] as const) {
      const r = await cli(makeCtx({ channel: live(A, 5) }), cmd)
      expect(r.code, cmd).toBe(3)
      expect(r.err, cmd).toContain(`이 카나리에 하려면: ${again}`)
      expect(r.last, cmd).toContain(`방문자: 아직 5%가 카나리 ${A}`)
    }
  })
  it('O-32 --json에도 지금 상태와 맞는 명령이 있다', async () => {
    const r = await cli(makeCtx({ channel: live(A, 5) }), `rollback ${B} --json`)
    const j = JSON.parse(r.out)
    expect(j).toMatchObject({ ok: false, exitCode: 3, canary: A, weight: 5, retry: `kkanari rollback ${A} --json` })
    expect(j.visitors).toContain(`아직 5%가 카나리 ${A}`)
  })
  it('O-33 카나리가 없을 때 ID를 주면: 지금은 카나리가 없다고 하고 방문자 줄도 그렇다', async () => {
    const r = await cli(makeCtx(), `set 25 ${B}`)
    expect(r.code).toBe(3)
    expect(r.last).toBe('방문자: 모두 사내 배포를 본다 (앱 shop)')
  })
})

describe('--wait: 바꾼 것이 엣지에 퍼질 때까지 기다린다 (KVS API를 부르지 않는다)', () => {
  it('W-01 롤백 --wait: 엣지가 새 값을 받으면 몇 초 걸렸는지 적고, 마지막 줄에서 "퍼지는 중"을 뗀다', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    const before = ctx.store.calls
    const r = await cli(ctx, `rollback ${A} --wait`)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/엣지에 퍼졌다: \d+초/)
    expect(r.out).toContain('방문자 전체를 센 것은 아니다')
    expect(r.last).toBe('방문자: 모두 사내 배포를 본다 (앱 shop)')
    // 기다리는 동안 KVS API는 부르지 않는다. --wait 없는 롤백과 호출 수가 같다
    const plain = makeCtx({ channel: live(A, 100) })
    const p0 = plain.store.calls
    await cli(plain, `rollback ${A}`)
    expect(ctx.store.calls - before).toBe(plain.store.calls - p0)
  })
  it('W-02 엣지가 끝내 옛 값이면 3분 뒤 그렇게 말하고 종료 코드 8로 끝난다. 마지막 줄은 퍼지는 중으로 둔다. 롤백은 됐다', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    const real = ctx.fetch
    ctx.fetch = async (url, h) =>
      url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ c: A, w: 10000, e: null, g: [], f: {}, h: ctx.site.options.id, r: 5 })) } : real(url, h)
    const r = await cli(ctx, `rollback ${A} --wait`)
    // 바꾼 것은 성공이지만 다 퍼진 것을 확인하지 못했다. 0도 1도 아니다
    expect(r.code).toBe(8)
    expect(r.out).toContain('엣지 일부가 아직 옛 값이다')
    expect(r.last).toContain('퍼지는 중')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('W-03 사이트에 물을 수 없으면 기다리지 않고 그렇게 말한다', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    ctx.site.down = new Error('ENOTFOUND')
    const r = await cli(ctx, `rollback ${A} --wait`)
    expect(r.code).toBe(8)
    expect(r.out).toContain('엣지에 물어볼 수 없어 기다리지 않았다')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('W-04 set --wait --json에는 기다린 결과가 들어간다. 바뀐 것이 없으면 기다리지 않는다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const j = JSON.parse((await cli(ctx, `set 20 ${A} --wait --json`)).out)
    expect(j.edge).toMatchObject({ done: true, behind: 0 })
    const same = JSON.parse((await cli(ctx, `rollback zzz --wait --json`)).out || '{}')
    expect(same.edge).toBeUndefined()
  })
})

describe('입력이 틀려 아무것도 하지 않았을 때도 마지막 줄은 방문자가 보는 것이다', () => {
  const lastOf = (r: { err: string }) => r.err.trim().split('\n').at(-1) ?? ''
  it.each(['rollback --forse', `rollback ${A} extra`, 'set', 'set abc', 'approve', `finish ${A}`])('O-50 카나리가 나가는 중에 %s: 아직 5%%가 카나리를 본다', async (cmd) => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const r = await cli(ctx, cmd)
    expect(r.code).not.toBe(0)
    expect(lastOf(r)).toContain(`방문자: 아직 5%가 카나리 ${A}`)
    expect(ctx.store.channel!.weight).toBe(5)
    // 엣지에만 묻는다. 요금이 드는 KVS API는 이 줄 때문에 부르지 않는다
    expect(ctx.fetched.some((u) => u.endsWith('/_canary/now'))).toBe(true)
  })
  it('O-51 카나리가 없을 때 옵션 오타: 모두 사내 배포를 본다', async () => {
    const r = await cli(makeCtx(), 'rollback --forse')
    expect(r.code).toBe(2)
    expect(lastOf(r)).toContain('방문자: 모두 사내 배포를 본다')
  })
  it('O-58 대상이 고정돼 있으면 입력 오류의 마지막 줄에도 그 예외가 있다', async () => {
    const ctx = makeCtx({ channel: live(A, 5, { fixed: { qa: 'fx1' } }) })
    const r = await cli(ctx, 'rollback --forse')
    expect(lastOf(r)).toContain(`방문자: 아직 5%가 카나리 ${A}`)
    expect(lastOf(r)).toContain('예외: 고정된 대상 qa → fx1')
  })
  it('O-59 엣지에 물어 만든 줄은 미리 보기 링크를 알 수 없다고 적는다 (상태 주소에 미리 보기가 없다)', async () => {
    const ctx = makeCtx({ channel: live(A, 0, { canary: null, previews: ['pv1'] }) })
    const r = await cli(ctx, 'statsu')
    expect(lastOf(r)).toContain('방문자: 모두 사내 배포를 본다')
    expect(lastOf(r)).toContain('미리 보기 링크는 여기 나오지 않는다')
  })
  it('O-52 사이트에 물을 수 없으면 바뀐 것이 없다는 것만 말하고, 상태를 보는 명령을 알려 준다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    ctx.site.down = new Error('ENOTFOUND')
    const r = await cli(ctx, 'rollback --forse')
    expect(r.code).toBe(2)
    expect(lastOf(r)).toContain('이 명령으로 바뀐 것이 없다')
    expect(lastOf(r)).toContain('kkanari status')
  })
  it('O-53 엣지 함수가 이 설정의 것이 아니면 확인하지 못했다고 하고, 엣지가 내보내는 것을 알려 준다', async () => {
    const ctx = makeCtx({ channel: live(A, 100) })
    const real = ctx.fetch
    ctx.fetch = async (url, h) =>
      url.endsWith('/_canary/now') ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ c: A, w: 10000, e: null, g: [], f: {}, h: 'ffffffff', r: 9 })) } : real(url, h)
    const r = await cli(ctx, 'rollback --forse')
    expect(lastOf(r)).toContain('확인하지 못했다')
    expect(lastOf(r)).toContain(`카나리 ${A}`)
  })
  it.each(['rollback', 'status', `set 30 ${A}`])('O-55 KVS가 답하지 않을 때 %s: 엣지에 물어 방문자가 지금 보는 것을 말하고, 반영됐는지는 모른다고 한다', async (cmd) => {
    const ctx = makeCtx({ channel: live(A, 20) })
    ctx.store.down = new Error('TimeoutError')
    const r = await cli(ctx, cmd)
    expect(r.code).toBe(1)
    expect(lastOf(r)).toContain(`20%가 카나리 ${A}`)
    expect(lastOf(r)).toContain('확인하지 못했다')
    expect(lastOf(r)).not.toContain('바뀐 것은 없다')
  })
  it('O-56 KVS도 사이트도 답하지 않으면 확인하지 못했다고만 한다', async () => {
    const ctx = makeCtx({ channel: live(A, 20) })
    ctx.store.down = new Error('TimeoutError')
    ctx.site.down = new Error('ENOTFOUND')
    const r = await cli(ctx, 'rollback')
    expect(r.code).toBe(1)
    expect(lastOf(r)).toContain('방문자: 확인하지 못했다')
  })
  it('O-57 명령 이름을 틀려도 마지막 줄은 방문자가 보는 것이다', async () => {
    const r = await cli(makeCtx({ channel: live(A, 20) }), 'rolback')
    expect(r.code).toBe(2)
    expect(r.err).toContain('모르는 명령이다')
    expect(lastOf(r)).toContain(`방문자: 아직 20%가 카나리 ${A}`)
  })
  it('O-54 --json이면 줄을 덧붙이지 않는다 (출력은 JSON 하나다)', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const r = await cli(ctx, 'rollback --forse --json')
    expect(r.err).toBe('')
    expect(() => JSON.parse(r.out)).not.toThrow()
  })
})

describe('롤백은 설정의 app과 provider만 본다', () => {
  const write = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'kk-cfg-'))
    const path = join(dir, 'kkanari.config.mjs')
    writeFileSync(path, `export default ${body}`)
    return path
  }
  const provider = `{ type: 'aws', region: 'ap-northeast-2', bucket: 'shop-site', kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd', siteUrl: 'https://shop.example.com' }`
  it('O-40 rollout, guard가 틀려도 롤백용으로는 읽힌다. 무엇을 건너뛰었는지 알린다', async () => {
    const { loadConfig } = await import('../src/load-config.js')
    const path = write(`{ app: 'shop', provider: ${provider}, rollout: { lease: '3m', steps: [{ weight: 500, pause: 'abc' }] }, guard: { provider: { type: 'nope' } } }`)
    await expect(loadConfig(path)).rejects.toThrow('rollout')
    const skipped: string[] = []
    const config = await loadConfig(path, { essentialsOnly: (m) => skipped.push(m) })
    expect(config.app).toBe('shop')
    expect(config.provider.bucket).toBe('shop-site')
    expect(skipped.join(' ')).toContain('rollout')
  })
  it('O-41 app이나 provider가 틀리면 롤백용으로도 읽지 않는다. 어디에 쓸지 모른다', async () => {
    const { loadConfig } = await import('../src/load-config.js')
    const path = write(`{ app: 'shop', provider: { type: 'aws', region: 'ap-northeast-2', bucket: 'shop-site' }, rollout: { lease: '3m' } }`)
    await expect(loadConfig(path, { essentialsOnly: () => undefined })).rejects.toThrow('kvsArn')
  })
  it('O-42 설정이 멀쩡하면 그대로 읽는다 (건너뛴 것이 없다)', async () => {
    const { loadConfig } = await import('../src/load-config.js')
    const path = write(`{ app: 'shop', provider: ${provider}, rollout: { lease: '10m' }, build: { command: 'true', outDir: 'dist' } }`)
    const skipped: string[] = []
    const config = await loadConfig(path, { essentialsOnly: (m) => skipped.push(m) })
    expect(skipped).toEqual([])
    expect(config.app).toBe('shop')
  })
})
