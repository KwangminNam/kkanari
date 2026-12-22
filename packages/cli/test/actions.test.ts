import { parseState, serializeState } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import { applyAction, emptyChannel, liveCanary, type Action } from '../src/core/actions.js'
import { parseRun, serializeRun, type RunRead } from '../src/core/run.js'
import type { KvsView } from '../src/ports/index.js'
import { A, B, T0, T0_SEC, live, resolveConfig, runOf } from './helpers.js'

const config = resolveConfig()
const ROOT = { etag: '"root-1"', modified: 1_799_000_000 }
const NEW_ROOT = { etag: '"root-2"', modified: 1_799_000_060 }

function view(channel: KvsView['channel'], run?: RunRead): KvsView {
  return { channel, channelState: channel ? 'ok' : 'missing', run: run ?? (channel && channel.canary ? { kind: 'run', rev: channel.rev, run: runOf(channel) } : { kind: 'empty', rev: channel ? channel.rev : 0 }) }
}
function apply(v: KvsView, action: Action, now = T0, cfg = config) {
  return applyAction(v, action, { config: cfg, now, actor: 'tester' })
}
function ok(v: KvsView, action: Action, now = T0, cfg = config) {
  const out = apply(v, action, now, cfg)
  if (!out.ok) throw new Error(out.message)
  return out
}
const idle = view(emptyChannel('shop', 1))

describe('카나리 시작 (C)', () => {
  it('C-01 설정의 시작 비율로 시작하고, 두 키에 같은 카나리·salt·쓰기 번호를 적는다', () => {
    const out = ok(idle, { type: 'canary', release: A, root: ROOT })
    expect(out.channel).toMatchObject({ canary: A, weight: 5, expires: T0_SEC + 24 * 3600, app: 'shop', rev: 2, segments: [] })
    expect(out.run).toMatchObject({ canary: A, salt: out.channel!.salt, phase: 'progressing', step: null, plan: null, guard: null, startedAt: T0_SEC, by: 'tester', initialWeight: 5, rootEtag: '"root-1"', leaseSec: 86400 })
    expect(out.history).toMatchObject({ action: 'canary', release: A, weight: 5, actor: 'tester' })
  })
  it('C-02 --weight가 있으면 그 비율', () => {
    expect(ok(idle, { type: 'canary', release: A, weight: 1, root: ROOT }).channel!.weight).toBe(1)
    expect(apply(idle, { type: 'canary', release: A, weight: 101, root: ROOT })).toMatchObject({ ok: false, code: 'invalid' })
  })
  it('C-03 같은 릴리스를 다시 시작하면 salt가 달라 다른 방문자가 뽑힌다', () => {
    const first = ok(idle, { type: 'canary', release: A, root: ROOT })
    const later = ok(idle, { type: 'canary', release: A, root: ROOT }, new Date(T0.getTime() + 1000))
    expect(later.channel!.salt).not.toBe(first.channel!.salt)
  })
  it('C-04 다른 카나리가 진행 중이면 거절하고, --replace면 교체한다', () => {
    const busy = view(live(A, 25))
    expect(apply(busy, { type: 'canary', release: B, root: ROOT })).toMatchObject({ ok: false, code: 'conflict' })
    expect(apply(busy, { type: 'canary', release: A, root: ROOT })).toMatchObject({ ok: false, code: 'conflict' })
    const out = ok(busy, { type: 'canary', release: B, replace: true, root: ROOT })
    expect(out.channel).toMatchObject({ canary: B, weight: 5, rev: 6 })
    expect(out.notes.join(' ')).toContain(A)
  })
  it('C-05 만료된 카나리가 남아 있으면 --replace 없이 시작하고 정리했다고 알린다', () => {
    const expired = view(live(A, 25, { expires: T0_SEC - 1 }))
    const out = ok(expired, { type: 'canary', release: B, root: ROOT })
    expect(out.channel!.canary).toBe(B)
    expect(out.notes.join(' ')).toContain('만료된')
    // 만료된 것과 같은 릴리스도 다시 시작할 수 있다
    expect(ok(expired, { type: 'canary', release: A, weight: 5, root: ROOT }).channel!.canary).toBe(A)
  })
  it('C-06 유효 시간을 끄면 만료 시각이 없다', () => {
    const cfg = resolveConfig({ rollout: { steps: [{ weight: 10 }], lease: false } })
    const out = ok(idle, { type: 'canary', release: A, root: ROOT }, T0, cfg)
    expect(out.channel).toMatchObject({ weight: 10, expires: null })
    expect(out.run!.leaseSec).toBeNull()
  })
  it('C-07 미리 보기와 대상 고정은 그대로 둔다', () => {
    const v = view({ ...emptyChannel('shop', 3), previews: [A, 'f0f0f0f'], fixed: { old: '9f8e7d6' } })
    const out = ok(v, { type: 'canary', release: A, root: ROOT })
    expect(out.channel).toMatchObject({ previews: ['f0f0f0f'], fixed: { old: '9f8e7d6' } })
  })
  it('C-08 이상한 릴리스 ID와 예약어는 거절한다', () => {
    for (const id of ['UPPER', '../x', '', 'root', 'stable', 'canary', 'off']) {
      expect(apply(idle, { type: 'canary', release: id, root: ROOT }), id).toMatchObject({ ok: false, code: 'invalid' })
    }
  })
})

describe('비율 바꾸기 (S)', () => {
  it('S-01 비율을 바꾸고 유효 시간을 다시 늘린다. 시작 정보는 그대로다', () => {
    const ch = live(A, 5, { expires: T0_SEC + 60 })
    const out = ok(view(ch), { type: 'set', weight: 30 })
    expect(out.channel).toMatchObject({ canary: A, weight: 30, salt: ch.salt, expires: T0_SEC + 86400, rev: 6 })
    expect(out.run).toMatchObject({ by: 'alice', startedAt: T0_SEC - 600, initialWeight: 5, step: null, rootEtag: '"root-1"' })
  })
  it('S-02 카나리가 없으면 거절한다', () => {
    expect(apply(idle, { type: 'set', weight: 30 })).toMatchObject({ ok: false, code: 'conflict' })
  })
  it('S-03 만료된 카나리는 비율을 바꿔 되살리지 않는다. 다시 시작하는 명령을 알려 준다', () => {
    const out = apply(view(live(A, 5, { expires: T0_SEC })), { type: 'set', weight: 30 })
    expect(out).toMatchObject({ ok: false, code: 'conflict' })
    if (!out.ok) expect(out.message).toContain(`kkanari canary --release ${A} --weight 30`)
  })
  it('S-04 진행 상태가 깨졌거나 다른 카나리의 것이어도 비율은 바꿀 수 있다', () => {
    const ch = live(A, 5)
    for (const run of [{ kind: 'broken' }, { kind: 'missing' }, { kind: 'empty', rev: 5 }, { kind: 'run', rev: 5, run: runOf(live(B, 5)) }] as RunRead[]) {
      const out = ok(view(ch, run), { type: 'set', weight: 10 })
      expect(out.channel!.weight).toBe(10)
      expect(out.run).toMatchObject({ canary: A, salt: ch.salt })
      expect(out.notes.join(' ')).toContain('진행 상태를 읽을 수 없어')
    }
  })
  it('S-05 멈춤 중에 바꾸면 멈춤은 그대로이고, 풀면 진행으로 간다', () => {
    const ch = live(A, 5)
    const paused = runOf(ch, { phase: 'paused', resumePhase: 'awaiting-approval' })
    const out = ok(view(ch, { kind: 'run', rev: 5, run: paused }), { type: 'set', weight: 10 })
    expect(out.run).toMatchObject({ phase: 'paused', resumePhase: 'progressing', step: null })
  })
  it('S-06 범위 밖의 비율은 거절한다', () => {
    for (const w of [-1, 100.1, NaN, 5.123]) expect(apply(view(live(A, 5)), { type: 'set', weight: w }), String(w)).toMatchObject({ ok: false, code: 'invalid' })
  })
})

describe('롤백 (B)', () => {
  it('B-01 카나리를 끄고 진행 상태를 비운다. 미리 보기는 남긴다', () => {
    const out = ok(view(live(A, 50, { previews: ['f0f0f0f'], segments: ['qa'] })), { type: 'rollback', reason: '오류' })
    expect(out.channel).toEqual({ canary: null, weight: 0, salt: '', previews: ['f0f0f0f'], segments: [], fixed: {}, expires: null, app: 'shop', rev: 6 })
    expect(out.run).toBeNull()
    expect(out.history).toMatchObject({ action: 'rollback', release: A, weight: 0, reason: '오류' })
  })
  it('B-02 진행 상태를 읽지 않아도 된다 (깨져 있어도 꺼야 한다)', () => {
    const out = applyAction({ channel: live(A, 50), channelState: 'ok' }, { type: 'rollback', reason: 'x' }, { config, now: T0, actor: 'tester' })
    expect(out).toMatchObject({ ok: true, noop: false })
  })
  it('B-03 그 릴리스에 묶인 대상 고정도 푼다. 다른 릴리스의 고정은 둔다', () => {
    const out = ok(view(live(A, 50, { fixed: { partners: A, old: '9f8e7d6' } })), { type: 'rollback', reason: 'x' })
    expect(out.channel!.fixed).toEqual({ old: '9f8e7d6' })
    expect(out.notes.join(' ')).toContain('partners')
  })
  it('B-04 카나리가 없으면 아무것도 쓰지 않는다', () => {
    expect(ok(idle, { type: 'rollback', reason: 'x' })).toMatchObject({ channel: null, noop: true })
  })
  it('B-05 만료된 카나리도 값을 정리한다', () => {
    const out = ok(view(live(A, 50, { expires: T0_SEC - 10 })), { type: 'rollback', reason: 'x' })
    expect(out.channel!.canary).toBeNull()
    expect(out.notes.join(' ')).toContain('이미 유효 시간이 지나')
  })
})

describe('끝내기 (F)', () => {
  it('F-01 시작한 뒤 사내 배포가 있었으면 끝낸다', () => {
    const out = ok(view(live(A, 50)), { type: 'finish', root: NEW_ROOT })
    expect(out.channel).toMatchObject({ canary: null, weight: 0, expires: null })
    expect(out.run).toBeNull()
    expect(out.history).toMatchObject({ action: 'finish', release: A })
  })
  it('F-02 사내 배포가 없었으면 거절한다 (끝내면 기능이 방문자에게서 사라진다)', () => {
    const out = apply(view(live(A, 50)), { type: 'finish', root: ROOT })
    expect(out).toMatchObject({ ok: false, code: 'conflict' })
    if (!out.ok) {
      expect(out.message).toContain('사내 배포가 없었다')
      expect(out.message).toContain(`kkanari finish ${A} --force`)
      expect(out.message).toContain('kkanari rollback')
    }
  })
  it('F-03 확인할 수 없으면 거절한다: 시작 정보가 없음, 루트에 index.html이 없음', () => {
    const ch = live(A, 50)
    expect(apply(view(ch, { kind: 'broken' }), { type: 'finish', root: NEW_ROOT })).toMatchObject({ ok: false, code: 'conflict' })
    expect(apply(view(ch, { kind: 'run', rev: 5, run: runOf(ch, { rootEtag: null, rootModified: null }) }), { type: 'finish', root: NEW_ROOT })).toMatchObject({ ok: false, code: 'conflict' })
    expect(apply(view(ch), { type: 'finish', root: null })).toMatchObject({ ok: false, code: 'conflict' })
  })
  it('F-04 --force는 확인 없이 끝내고 기록에 강제였다고 남긴다', () => {
    const out = ok(view(live(A, 50), { kind: 'broken' }), { type: 'finish', root: null, force: true })
    expect(out.channel!.canary).toBeNull()
    expect(out.history!.reason).toContain('강제')
  })
  it('F-05 카나리가 없으면 아무것도 쓰지 않는다', () => {
    expect(ok(idle, { type: 'finish', root: NEW_ROOT })).toMatchObject({ channel: null, noop: true })
  })
})

describe('모르면 모른다고 한다 (R2)', () => {
  const actions: Action[] = [
    { type: 'canary', release: A, root: ROOT },
    { type: 'set', weight: 10 },
    { type: 'rollback', reason: 'x' },
    { type: 'finish', root: NEW_ROOT },
  ]
  it('U-01 KVS에 키가 없으면 어떤 명령도 쓰지 않고, "카나리가 없다"고도 하지 않는다 (설정의 키가 틀렸을 수 있다)', () => {
    for (const a of actions) {
      const out = apply({ channel: null, channelState: 'missing', run: { kind: 'missing' } }, a)
      expect(out, a.type).toMatchObject({ ok: false, code: 'unknown' })
      if (!out.ok) {
        expect(out.message).toContain('확인하지 못했다')
        expect(out.message).toContain('provider.key')
      }
    }
  })
  it('U-02 값을 읽을 수 없으면 쓰지 않는다. rollback --force만 "카나리 없음"으로 덮어쓴다', () => {
    for (const a of actions) expect(apply({ channel: null, channelState: 'broken', run: { kind: 'broken' } }, a), a.type).toMatchObject({ ok: false, code: 'unknown' })
    const out = ok({ channel: null, channelState: 'broken', run: { kind: 'broken' } }, { type: 'rollback', reason: 'x', force: true })
    expect(out.channel).toEqual(emptyChannel('shop', 1))
  })
  it('U-03 다른 앱의 키면 어떤 명령도 쓰지 않는다. rollback --force는 끄되 주인을 바꾸지 않는다', () => {
    const other = view(live(A, 50, { app: 'toss' }))
    for (const a of actions) {
      const out = apply(other, a)
      expect(out, a.type).toMatchObject({ ok: false, code: 'conflict' })
      if (!out.ok) expect(out.message).toContain("'toss'")
    }
    const forced = ok(other, { type: 'rollback', reason: 'x', force: true })
    expect(forced.channel).toMatchObject({ canary: null, app: 'toss' })
  })
})

describe('KVS 값의 크기와 모양', () => {
  it('K-01 쓰는 값은 엣지가 그대로 읽는다', () => {
    const out = ok(idle, { type: 'canary', release: A, root: ROOT })
    expect(parseState(serializeState(out.channel!))).toEqual(out.channel)
    expect(liveCanary(parseState(serializeState(out.channel!)), T0)).toBe(A)
    const run = parseRun(serializeRun(out.run, out.channel!.rev))
    expect(run).toEqual({ kind: 'run', rev: 2, run: out.run })
  })
  it('K-02 1KB를 넘으면 쓰지 않고 무엇을 줄일지 말한다', () => {
    const fixed = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`segment-name-${i}`, `release-id-${i}`]))
    const out = apply(view({ ...emptyChannel('shop', 1), fixed }), { type: 'canary', release: A, root: ROOT })
    expect(out).toMatchObject({ ok: false, code: 'invalid' })
    if (!out.ok) expect(out.message).toContain('1024B')
  })
  it('K-03 진행 상태 형식: 일정과 기준이 없으면 null, 빈 값은 쓰기 번호만', () => {
    const ch = live(A, 5)
    expect(JSON.parse(serializeRun(runOf(ch), 7))).toEqual({
      v: 1, r: 7, c: A, x: ch.salt, ph: 'progressing', rp: null, n: null, t: T0_SEC - 600, pn: null, pl: null, gd: null, l: 86400, s: T0_SEC - 600, by: 'alice', re: '"root-1"', rm: 1_799_000_000, iw: 500,
    })
    expect(serializeRun(null, 8)).toBe('{"v":1,"r":8}')
    expect(parseRun('{"v":1,"r":8}')).toEqual({ kind: 'empty', rev: 8 })
  })
  it('K-04 일정이 있는 진행 상태도 쓰고 읽으면 같다 (베타에서 형식을 바꾸지 않게 처음부터 넣어 둔다)', () => {
    const ch = live(A, 5)
    const run = runOf(ch, {
      step: 1,
      planName: 'default',
      plan: [
        { weight: 5, pauseSec: 600, approval: false, segments: [] },
        { weight: 5, pauseSec: 600, approval: true, segments: ['partners'] },
        { weight: 100, pauseSec: 0, approval: false, segments: ['partners'] },
      ],
      guard: { rules: [{ metric: 'errorRate', compare: 'rest', maxIncrease: 0.5 }], minSamples: 500 },
    })
    const raw = serializeRun(run, 9)
    expect(JSON.parse(raw).pl).toEqual([[500, 600, 0], [500, 600, 1, ['partners']], [10000, 0, 0, ['partners']]])
    expect(parseRun(raw)).toEqual({ kind: 'run', rev: 9, run })
  })
  it('K-05 읽을 수 없는 진행 상태는 깨짐, 더 높은 버전은 따로 구분한다', () => {
    const good = JSON.parse(serializeRun(runOf(live(A, 5)), 7))
    expect(parseRun(good).kind).toBe('run')
    expect(parseRun(null)).toEqual({ kind: 'missing' })
    expect(parseRun({ ...good, v: 2 })).toEqual({ kind: 'newer', version: 2 })
    const bad: unknown[] = [
      'not json', 42, [], { v: 1 }, { ...good, v: 0 }, { ...good, r: -1 }, { ...good, c: '' }, { ...good, ph: 'done' }, { ...good, ph: 'paused' }, { ...good, rp: 'progressing' },
      { ...good, n: 0 }, { ...good, t: 0 }, { ...good, pn: 'x' }, { ...good, pl: [] }, { ...good, pl: [[500]], pn: 'x' }, { ...good, pl: [[500, 60, 2]], pn: 'x' },
      { ...good, gd: [] }, { ...good, l: 0 }, { ...good, s: '1' }, { ...good, by: 1 }, { ...good, re: 1 }, { ...good, iw: 10001 },
    ]
    for (const b of bad) expect(parseRun(b), JSON.stringify(b)).toEqual({ kind: 'broken' })
  })
})
