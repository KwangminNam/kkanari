import { describe, expect, it } from 'vitest'
import { tick, watch } from '../src/commands/tick.js'
import { A, B, HOUR, MIN, cli, makeCtx, makeDist, type TestCtx, justChanged } from './helpers.js'

/** 5% 10분 → 25% 10분 → 50% (승인) → 100% */
const STEPS = [{ weight: 5, pause: '10m' }, { weight: 25, pause: '10m' }, { weight: 50, approval: true, pause: '10m' }, { weight: 100 }]
const GUARD = { provider: { type: 'http' as const, url: 'https://metrics.example.com' }, rules: [{ metric: 'errorRate' as const, compare: 'rest' as const, maxIncrease: 0.5 }, { metric: 'errorRate' as const, max: 0.2 }] }

/** 일정과 기준이 있는 설정으로 카나리를 시작한다 */
async function started(opts: { steps?: unknown[] | null; guard?: boolean; lease?: string | false; id?: string } = {}): Promise<TestCtx> {
  const steps = opts.steps === undefined ? STEPS : opts.steps
  const ctx = makeCtx({
    config: {
      rollout: { ...(steps ? { steps: steps as never } : {}), lease: (opts.lease === undefined ? '24h' : opts.lease) as never },
      ...(opts.guard === false ? {} : { guard: GUARD }),
    },
  })
  const id = opts.id ?? A
  const { cwd } = makeDist(id)
  const r = await cli(ctx, `canary --id ${id} --skip-build`, { cwd })
  if (r.code !== 0) throw new Error(r.err)
  ctx.store.log.length = 0
  return ctx
}
const healthy = (ctx: TestCtx, id = A) => {
  ctx.stats.byRelease.set(id, { samples: 400, errored: 4 })
  ctx.stats.total = { samples: 8400, errored: 84 }
}
const broken = (ctx: TestCtx, id = A) => {
  ctx.stats.byRelease.set(id, { samples: 200, errored: 120 })
  ctx.stats.total = { samples: 8200, errored: 200 }
}
const weight = (ctx: TestCtx) => ctx.store.channel!.weight

describe('시작할 때 일정과 기준을 저장한다 (18-7)', () => {
  it('T-01 --weight 없이 시작하면 설정의 단계를 KVS에 적고 첫 단계로 시작한다', async () => {
    const ctx = await started()
    expect(weight(ctx)).toBe(5)
    const run = ctx.store.run
    expect(run.kind === 'run' && run.run.plan?.map((s) => [s.weight, s.pauseSec, s.approval])).toEqual([[5, 600, false], [25, 600, false], [50, 600, true], [100, 0, false]])
    expect(run.kind === 'run' && run.run).toMatchObject({ step: 0, phase: 'progressing', planName: 'default', guard: { minSamples: 200, onFail: 'rollback' } })
  })
  it('T-02 저장한 기준에는 지표 주소와 토큰 변수 이름이 없다', async () => {
    const ctx = await started()
    expect(ctx.store.values.get('state.run')).not.toContain('metrics.example.com')
    expect(ctx.store.values.get('state.run')).not.toContain('provider')
  })
  it('T-03 --weight로 시작하면 일정 없이 수동이지만 롤백 기준은 저장한다', async () => {
    const ctx = makeCtx({ config: { rollout: { steps: STEPS as never }, guard: GUARD } })
    const { cwd } = makeDist(A)
    await cli(ctx, `canary --id ${A} --skip-build --weight 3`, { cwd })
    const run = ctx.store.run
    expect(run.kind === 'run' && run.run).toMatchObject({ plan: null, step: null })
    expect(run.kind === 'run' && run.run.guard).not.toBeNull()
    expect(weight(ctx)).toBe(3)
  })
  it('T-04 첫 단계에 승인이 있으면 0%로 올려 두고 기다린다. 안내된 approve로 나간다', async () => {
    const ctx = makeCtx({ config: { rollout: { steps: [{ weight: 10, approval: true }, { weight: 100 }] } } })
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(weight(ctx)).toBe(0)
    expect(r.out).toContain(`kkanari approve ${A} --to 10`)
    expect((await cli(ctx, `approve ${A} --to 10`)).code).toBe(0)
    expect(weight(ctx)).toBe(10)
  })
  it('T-05 진행 중에 설정 파일을 바꿔도 시작할 때의 단계와 기준을 따른다', async () => {
    const ctx = await started()
    healthy(ctx)
    // 설정이 바뀌었다: 단계가 5 → 90, 기준도 없앰
    const changed = makeCtx({ config: { rollout: { steps: [{ weight: 5 }, { weight: 90 }] } } })
    Object.assign(ctx, { config: changed.config })
    ctx.clock.advance(11 * MIN)
    const r = await tick(ctx)
    expect(r.did).toBe('advance')
    expect(weight(ctx)).toBe(25)
    broken(ctx)
    expect((await tick(ctx)).did).toBe('rollback')
  })
})

describe('tick: 단계 올리기', () => {
  it('T-10 대기 시간이 지나고 지표가 좋으면 한 단계 올린다', async () => {
    const ctx = await started()
    healthy(ctx)
    ctx.clock.advance(9 * MIN)
    expect((await tick(ctx)).did).toBe('nothing')
    expect(weight(ctx)).toBe(5)
    ctx.clock.advance(2 * MIN)
    const r = await tick(ctx)
    expect(r.did).toBe('advance')
    expect(weight(ctx)).toBe(25)
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'advance', weight: 25 })
  })
  it('T-11 몇 시간 멈췄다 다시 돌아도 한 번에 한 단계만 올린다', async () => {
    const ctx = await started()
    healthy(ctx)
    ctx.clock.advance(5 * HOUR)
    await tick(ctx)
    expect(weight(ctx)).toBe(25)
    // 방금 올린 단계의 대기를 새로 센다
    expect((await tick(ctx)).did).toBe('nothing')
  })
  it('T-12 몇 시간 멈췄다 다시 돌 때 지표가 나쁘면 올리기 전에 롤백한다', async () => {
    const ctx = await started()
    broken(ctx)
    ctx.clock.advance(5 * HOUR)
    expect((await tick(ctx)).did).toBe('rollback')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('T-13 표본이 모자라면 대기 시간이 지나도 올리지 않고 기다린다', async () => {
    const ctx = await started()
    ctx.stats.byRelease.set(A, { samples: 30, errored: 0 })
    ctx.stats.total = { samples: 5000, errored: 50 }
    ctx.clock.advance(30 * MIN)
    const r = await tick(ctx)
    expect(weight(ctx)).toBe(5)
    expect(r.events).toContainEqual({ type: 'insufficient', release: A, side: 'canary', samples: 30, need: 200 })
  })
  it('T-14 지표를 읽지 못하면 올리지도 롤백하지도 않는다', async () => {
    const ctx = await started()
    ctx.stats.total = new Error('502 Bad Gateway')
    ctx.stats.byRelease.set(A, { samples: 400, errored: 300 })
    ctx.clock.advance(30 * MIN)
    const r = await tick(ctx)
    expect(weight(ctx)).toBe(5)
    expect(ctx.store.channel!.canary).toBe(A)
    expect(r.events[0]).toMatchObject({ type: 'metrics-unavailable' })
  })
  it('T-15 지표 도구에 연결하지 못해도(환경변수 없음) 롤백하지 않는다', async () => {
    const ctx = await started()
    ctx.stats.down = new Error('환경변수 SENTRY_AUTH_TOKEN')
    ctx.clock.advance(30 * MIN)
    const r = await tick(ctx)
    expect(ctx.store.channel!.canary).toBe(A)
    expect(r.verdict).toMatchObject({ status: 'unavailable' })
  })
  it('T-16 기준이 없으면 시간만 보고 올린다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
    expect(ctx.stats.calls).toEqual([])
  })
  it('T-17 기록의 시각이 미래면(서버 시각 어긋남) 오류 없이 기다린다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(-30 * MIN)
    expect((await tick(ctx)).did).toBe('nothing')
    expect(weight(ctx)).toBe(5)
  })
  it('T-18 승인이 필요한 단계 앞에서는 올리지 않고 승인을 기다린다. 한 번만 알린다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(11 * MIN)
    await tick(ctx)
    ctx.clock.advance(11 * MIN)
    const r = await tick(ctx)
    expect(r.did).toBe('await-approval')
    expect(r.events).toContainEqual({ type: 'approval-needed', release: A, weight: 50 })
    expect(weight(ctx)).toBe(25)
    ctx.clock.advance(3 * HOUR)
    const again = await tick(ctx)
    expect(again.events.filter((e) => e.type === 'approval-needed')).toEqual([])
    expect(weight(ctx)).toBe(25)
  })
  it('T-19 마지막 단계에서는 더 올리지 않는다', async () => {
    const ctx = await started({ guard: false, steps: [{ weight: 5, pause: '1m' }, { weight: 100, pause: '1m' }] })
    ctx.clock.advance(2 * MIN)
    await tick(ctx)
    expect(weight(ctx)).toBe(100)
    ctx.clock.advance(HOUR)
    expect((await tick(ctx)).did).not.toBe('advance')
  })
  it('T-20 지표는 카나리 시작부터의 구간을, 카나리와 전체 같은 구간으로 조회한다', async () => {
    const ctx = await started()
    healthy(ctx)
    const startedAt = ctx.clock.now().getTime()
    ctx.clock.advance(5 * MIN)
    await tick(ctx)
    expect(ctx.stats.calls).toHaveLength(2)
    expect(ctx.stats.calls.map((c) => c.release).sort()).toEqual([A, undefined].sort())
    for (const c of ctx.stats.calls) {
      expect(Math.abs(c.since.getTime() - startedAt)).toBeLessThan(1000)
      expect(c.until.getTime()).toBe(ctx.clock.now().getTime())
    }
  })
})

describe('tick: 자동 롤백', () => {
  it('T-30 지표가 나쁘면 롤백하고 사유를 이력에 남긴다', async () => {
    const ctx = await started()
    broken(ctx)
    ctx.clock.advance(MIN)
    const r = await tick(ctx)
    expect(r.did).toBe('rollback')
    expect(ctx.store.channel).toMatchObject({ canary: null, weight: 0 })
    expect(ctx.store.run.kind).toBe('empty')
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'auto-rollback', release: A, reason: expect.stringContaining('오류율') })
    const h = await cli(ctx, 'history')
    expect(h.out).toContain('자동 롤백')
  })
  it("T-31 onFail: 'pause'면 롤백하지 않고 멈춘다. 다음 tick에서 또 멈추지 않는다", async () => {
    const ctx = makeCtx({ config: { rollout: { steps: STEPS as never }, guard: { ...GUARD, onFail: 'pause' } } })
    const { cwd } = makeDist(A)
    await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    broken(ctx)
    expect((await tick(ctx)).did).toBe('pause')
    expect(ctx.store.channel!.canary).toBe(A)
    expect(ctx.store.run.kind === 'run' && ctx.store.run.run.phase).toBe('paused')
    const writes = ctx.store.log.filter((c) => c === 'UpdateKeys').length
    await tick(ctx)
    expect(ctx.store.log.filter((c) => c === 'UpdateKeys').length).toBe(writes)
  })
  it('T-32 멈춤 중에도 지표가 나쁘면 롤백한다', async () => {
    const ctx = await started()
    await cli(ctx, `pause ${A}`)
    broken(ctx)
    expect((await tick(ctx)).did).toBe('rollback')
  })
  it('T-33 릴리스 파일이 없다는 답이면 롤백한다', async () => {
    const ctx = await started()
    healthy(ctx)
    ctx.storage.metas.delete(A)
    const r = await tick(ctx)
    expect(r.did).toBe('rollback')
    expect(ctx.storage.history.at(-1)!.reason).toContain('릴리스 파일')
  })
  it('T-34 S3가 응답하지 않으면(없다는 답이 아니다) 롤백하지 않는다. 지표 판정은 계속한다', async () => {
    const ctx = await started()
    healthy(ctx)
    ctx.storage.down = new Error('AccessDenied')
    expect((await tick(ctx)).did).not.toBe('rollback')
    expect(ctx.store.channel!.canary).toBe(A)
    broken(ctx)
    const r = await tick(ctx)
    // S3가 죽어 이력은 못 남겨도 롤백은 된다
    expect(r.did).toBe('rollback')
    expect(r.recordFailed).toContain('이력')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('T-35 롤백을 쓰지 못하면 rollback-failed다 (반드시 알려야 한다)', async () => {
    const ctx = await started()
    broken(ctx)
    const real = ctx.store.write.bind(ctx.store)
    ctx.store.write = async () => {
      throw new Error('ServiceUnavailable')
    }
    const r = await tick(ctx)
    expect(r.did).toBe('rollback-failed')
    expect(r.error).toContain('ServiceUnavailable')
    ctx.store.write = real
    expect((await cli(ctx, 'tick')).code).toBe(0)
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('T-36 롤백하려는 순간 다른 쓰기와 겹쳐도 끝까지 롤백한다', async () => {
    const ctx = await started()
    broken(ctx)
    // 판단한 뒤, 쓰기 직전에 사람이 비율을 올렸다
    ctx.store.beforeWrite = async () => {
      const ch = ctx.store.channel!
      const run = ctx.store.run
      ctx.store.put({ ...ch, weight: 40, rev: ch.rev + 1 }, run.kind === 'run' ? run.run : null)
    }
    const r = await tick(ctx)
    expect(r.did).toBe('rollback')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('T-37 롤백하려는 사이에 다른 카나리로 교체됐으면 그 카나리를 끄지 않는다', async () => {
    const ctx = await started()
    broken(ctx)
    ctx.stats.byRelease.set(B, { samples: 400, errored: 4 })
    ctx.store.beforeWrite = async () => {
      const ch = ctx.store.channel!
      const run = ctx.store.run
      ctx.storage.metas.set(B, { ...ctx.storage.metas.get(A)!, id: B })
      ctx.store.put({ ...ch, canary: B, salt: `${B}.x`, rev: ch.rev + 1 }, run.kind === 'run' ? { ...run.run, canary: B, salt: `${B}.x` } : null)
      // 교체된 뒤의 전체 지표에는 망가진 A가 없다
      ctx.stats.total = { samples: 8400, errored: 84 }
    }
    const r = await tick(ctx)
    expect(r.did).toBe('changed')
    expect(ctx.store.channel!.canary).toBe(B)
  })
})

describe('tick: 본 것과 달라졌으면 하지 않는다 (R1)', () => {
  it('T-40 올리려는 사이에 사람이 비율을 바꿨으면 올리지 않는다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(11 * MIN)
    ctx.store.beforeWrite = async () => {
      const ch = ctx.store.channel!
      const run = ctx.store.run
      ctx.store.put({ ...ch, weight: 2, rev: ch.rev + 1 }, run.kind === 'run' ? { ...run.run, step: null } : null)
    }
    const r = await tick(ctx)
    expect(r.did).toBe('changed')
    expect(weight(ctx)).toBe(2)
  })
  it('T-41 사람이 set으로 줄인 비율을 자동 진행이 다시 올리지 않는다', async () => {
    const ctx = await started({ guard: false })
    await cli(ctx, `set 2 ${A}`)
    ctx.clock.advance(5 * HOUR)
    expect((await tick(ctx)).did).not.toBe('advance')
    expect(weight(ctx)).toBe(2)
  })
  it('T-42 사람이 롤백한 카나리를 연장이나 올림이 되살리지 않는다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(11 * MIN)
    ctx.store.beforeWrite = async () => {
      await cli(ctx, `rollback ${A}`)
    }
    expect((await tick(ctx)).did).toBe('changed')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('T-43 다른 앱의 키면 아무것도 바꾸지 않고 알린다', async () => {
    const ctx = await started()
    const ch = ctx.store.channel!
    const run = ctx.store.run
    ctx.store.put({ ...ch, app: 'blog' }, run.kind === 'run' ? run.run : null)
    ctx.store.log.length = 0
    const r = await tick(ctx)
    expect(r.events).toEqual([{ type: 'wrong-app', app: 'blog' }])
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey'])
  })
})

describe('tick: 유효 시간', () => {
  it('T-50 10분에 한 번 연장한다. 매번 쓰지 않는다', async () => {
    const ctx = await started({ guard: false, steps: null, lease: '30m' })
    const e0 = ctx.store.channel!.expires!
    ctx.clock.advance(5 * MIN)
    expect((await tick(ctx)).did).toBe('nothing')
    ctx.clock.advance(6 * MIN)
    expect((await tick(ctx)).did).toBe('renew')
    expect(ctx.store.channel!.expires).toBe(e0 + 11 * 60)
    expect((await tick(ctx)).did).toBe('nothing')
    // 연장은 이력에 남기지 않는다
    expect(ctx.storage.history.filter((h) => h.action !== 'canary')).toEqual([])
  })
  it('T-51 tick이 살아 있으면 승인을 기다리며 며칠이 지나도 꺼지지 않는다', async () => {
    const ctx = await started({ guard: false, steps: [{ weight: 5, pause: '1m' }, { weight: 50, approval: true }], lease: '30m' })
    for (let i = 0; i < 3 * 24 * 6; i++) {
      ctx.clock.advance(10 * MIN)
      await tick(ctx)
    }
    expect((await cli(ctx, 'status')).out).toContain('승인을 기다린다')
    expect(ctx.store.channel!.expires!).toBeGreaterThan(Math.floor(ctx.clock.now().getTime() / 1000))
  })
  it('T-52 연장을 두 번 놓쳐도 꺼지지 않고 다음에 다시 연장한다', async () => {
    const ctx = await started({ guard: false, steps: null, lease: '30m' })
    ctx.clock.advance(25 * MIN)
    expect((await tick(ctx)).did).toBe('renew')
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('T-53 tick이 멈춘 채 유효 시간이 지나면 엣지가 스스로 끈다. 다시 돈 tick은 되살리지 않고 정리한다', async () => {
    const ctx = await started({ guard: false, lease: '30m' })
    ctx.clock.advance(31 * MIN)
    const page = await ctx.site.fetch('https://shop.example.com/', { cookie: '__cv=visitor-000001' })
    expect(page.headers['x-canary-release']).toBeUndefined()
    const r = await tick(ctx)
    expect(r.did).toBe('expire')
    expect(r.events).toEqual([{ type: 'expired', release: A }])
    expect(ctx.store.channel!.canary).toBe(null)
    expect((await tick(ctx)).events).toEqual([])
  })
  it('T-54 지표를 읽지 못해도 연장은 한다 (지표 도구의 장애로 카나리가 꺼지지 않게)', async () => {
    const ctx = await started({ steps: null, lease: '30m' })
    ctx.stats.total = new Error('timeout')
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx)).did).toBe('renew')
  })
  it('T-55 유효 시간을 끈 카나리는 연장하지 않는다', async () => {
    const ctx = await started({ guard: false, steps: null, lease: false })
    ctx.clock.advance(3 * 24 * HOUR)
    expect((await tick(ctx)).did).toBe('nothing')
    expect(ctx.store.channel!.expires).toBe(null)
  })
})

describe('tick: 진행 상태를 읽을 수 없을 때', () => {
  it('T-60 유효 시간이 있으면 손대지 않는다. 연장하지 않으므로 저절로 꺼진다', async () => {
    const ctx = await started({ lease: '30m' })
    broken(ctx)
    ctx.store.values.set('state.run', '{oops')
    ctx.clock.advance(11 * MIN)
    const before = ctx.store.values.get('state')
    const r = await tick(ctx)
    expect(r.did).toBe('nothing')
    expect(r.events[0]).toMatchObject({ type: 'run-unreadable' })
    expect(ctx.store.values.get('state')).toBe(before)
  })
  it('T-61 유효 시간을 껐으면 롤백한다 (기준도 없고 저절로 꺼지지도 않는다)', async () => {
    const ctx = await started({ lease: false })
    ctx.store.values.set('state.run', '{oops')
    expect((await tick(ctx)).did).toBe('rollback')
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('T-62 더 새 형식이면 올리지도 연장하지도 롤백하지도 않고 올리라고 알린다', async () => {
    const ctx = await started({ lease: false })
    broken(ctx)
    ctx.store.values.set('state.run', JSON.stringify({ v: 99, r: 3 }))
    const r = await tick(ctx)
    expect(r.did).toBe('nothing')
    expect(r.events).toEqual([{ type: 'upgrade-needed', release: A, version: 99 }])
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('T-63 저장된 기준의 모양이 틀리면 깨진 것으로 본다 (기준 없이 올리지 않는다)', async () => {
    const ctx = await started({ lease: '30m' })
    const raw = JSON.parse(ctx.store.values.get('state.run')!) as Record<string, unknown>
    ctx.store.values.set('state.run', JSON.stringify({ ...raw, gd: { rules: 'none' } }))
    ctx.clock.advance(HOUR / 4)
    const r = await tick(ctx)
    expect(r.events[0]).toMatchObject({ type: 'run-unreadable' })
    expect(weight(ctx)).toBe(5)
  })
  it('T-64 KVS를 읽지 못하면 unknown이고 tick 명령은 1로 끝난다', async () => {
    const ctx = await started()
    ctx.store.down = new Error('timeout')
    expect((await tick(ctx)).did).toBe('unknown')
    const r = await cli(ctx, 'tick')
    expect(r.code).toBe(1)
    expect(r.last).toContain('확인하지 못했다')
  })
})

describe('KVS 호출 수 (24-3)', () => {
  it('T-70 카나리가 없으면 읽기 한 번 (진행 상태 키는 읽지 않는다)', async () => {
    const ctx = makeCtx()
    await tick(ctx)
    expect(ctx.store.log).toEqual(['GetKey'])
  })
  it('T-71 카나리 중 할 일이 없으면 읽기 두 번, 쓸 때는 여섯 번 이하', async () => {
    const ctx = await started({ guard: false })
    await tick(ctx)
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey'])
    ctx.store.log.length = 0
    ctx.clock.advance(11 * MIN)
    await tick(ctx)
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey', 'Describe', 'GetKey', 'GetKey', 'UpdateKeys'])
  })
})

describe('approve · pause · resume', () => {
  it('T-80 승인 대기에서 approve하면 다음 단계로 올라가고 다시 진행한다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(11 * MIN); await tick(ctx)
    ctx.clock.advance(11 * MIN); await tick(ctx)
    const r = await cli(ctx, `approve ${A} --to 50`)
    expect(r.code).toBe(0)
    expect(weight(ctx)).toBe(50)
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
    expect(weight(ctx)).toBe(100)
  })
  it('T-82 자동 진행이 그새 올린 값 그대로 set을 치면 일정에서 빠지지 않는다. 유효 시간만 늘린다', async () => {
    const ctx = await started({ guard: false, steps: [{ weight: 5, pause: '5m' }, { weight: 50, pause: '5m' }, { weight: 100 }] })
    ctx.clock.advance(6 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
    const r = await cli(ctx, `set 50 ${A}`)
    expect(r.code).toBe(0)
    expect(r.out + r.err).toContain('비율은 그대로다. 유효 시간만 다시 늘렸다')
    expect(ctx.store.run.kind === 'run' && ctx.store.run.run.step).toBe(1)
    ctx.clock.advance(6 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
    expect(weight(ctx)).toBe(100)
  })
  it('T-83 "이미 그 비율"이라고 거절할 때, 승인이 필요 없는 단계에는 approve를 권하지 않는다', async () => {
    const ctx = await started({ guard: false, steps: [{ weight: 5, pause: '10m' }, { weight: 50, approval: true }, { weight: 100, pause: '10m' }] })
    ctx.clock.advance(11 * MIN); await tick(ctx)
    expect((await cli(ctx, `approve ${A} --to 50`)).code).toBe(0)
    const again = await cli(ctx, `approve ${A} --to 50`)
    expect(again.code).toBe(3)
    expect(again.err).toContain('승인이 필요 없다')
    expect(again.err).not.toContain('--to 100')
  })
  it('T-81 (A5) 같은 승인을 두 번 쳐도, 두 사람이 연달아 쳐도 한 단계만 올라간다', async () => {
    const ctx = await started({ guard: false, steps: [{ weight: 5, pause: '10m' }, { weight: 25, approval: true }, { weight: 50, approval: true }, { weight: 100, approval: true }] })
    ctx.clock.advance(11 * MIN); await tick(ctx)
    expect((await cli(ctx, `approve ${A} --to 25`)).code).toBe(0)
    // 같은 명령을 한 번 더: 이미 25%라서 거절한다
    const again = await cli(ctx, `approve ${A} --to 25`)
    expect(again.code).toBe(3)
    expect(again.err).toContain('이미 25%다')
    expect(weight(ctx)).toBe(25)
    // 목표 없이는 몇 번을 쳐도 올라가지 않는다
    for (let i = 0; i < 2; i++) {
      const bare = await cli(ctx, `approve ${A}`)
      expect(bare.code).toBe(2)
      expect(bare.err).toContain('지금 25%이고 다음 단계는 50%다')
      expect(bare.last).toContain(`방문자: 아직 25%가 카나리 ${A}`)
    }
    expect(weight(ctx)).toBe(25)
    // 안내된 명령 그대로는 된다
    const hint = /kkanari approve [^\n]+/.exec(again.err)![0]
    expect(hint).toBe(`kkanari approve ${A} --to 50`)
    expect((await cli(ctx, hint)).code).toBe(0)
    expect(weight(ctx)).toBe(50)
  })
  it('T-82 --to가 다음 단계와 다르면 하지 않는다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(11 * MIN); await tick(ctx)
    ctx.clock.advance(11 * MIN); await tick(ctx)
    const r = await cli(ctx, `approve ${A} --to 100`)
    expect(r.code).toBe(3)
    expect(weight(ctx)).toBe(25)
  })
  it('T-83 승인이 필요 없는 단계에서 approve는 거절한다', async () => {
    const ctx = await started({ guard: false })
    expect((await cli(ctx, `approve ${A} --to 25`)).code).toBe(3)
    expect(weight(ctx)).toBe(5)
  })
  it('T-84 pause하면 대기 시간이 지나도 올리지 않고, resume하면 대기를 새로 센다', async () => {
    const ctx = await started({ guard: false })
    expect((await cli(ctx, `pause ${A}`)).code).toBe(0)
    ctx.clock.advance(HOUR)
    expect((await tick(ctx)).did).not.toBe('advance')
    expect(weight(ctx)).toBe(5)
    expect((await cli(ctx, `resume ${A}`)).code).toBe(0)
    expect((await tick(ctx)).did).not.toBe('advance')
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx)).did).toBe('advance')
  })
  it('T-85 set으로 수동이 된 뒤 pause → resume하면 비율을 바꾸지 않고 맞는 단계에서 이어 간다', async () => {
    const ctx = await started({ guard: false })
    await cli(ctx, `set 30 ${A}`)
    await cli(ctx, `pause ${A}`)
    const r = await cli(ctx, `resume ${A}`)
    expect(r.out).toContain('30%를 유지하고 10분 뒤 50%로 올리기 전에 승인을 기다린다')
    expect(weight(ctx)).toBe(30)
    expect(ctx.store.run.kind === 'run' && ctx.store.run.run.step).toBe(1)
    ctx.clock.advance(11 * MIN)
    expect((await tick(ctx)).did).toBe('await-approval')
  })
  it('T-86 멈춤 중에 set하면 멈춤은 그대로이고, resume하면 진행으로 간다', async () => {
    const ctx = await started({ guard: false })
    await cli(ctx, `pause ${A}`)
    await cli(ctx, `set 7 ${A}`)
    expect(ctx.store.run.kind === 'run' && ctx.store.run.run).toMatchObject({ phase: 'paused', resumePhase: 'progressing', step: null })
  })
  it('T-87 CI에서는 ID가 필요하고, 같은 명령을 두 번 쳐도 한 번만 된다', async () => {
    const ctx = await started({ guard: false })
    expect((await cli(ctx, 'pause', { env: { CI: 'true' } })).code).toBe(2)
    expect((await cli(ctx, `pause ${A}`)).code).toBe(0)
    const again = await cli(ctx, `pause ${A}`)
    expect(again.code).toBe(0)
    expect(again.out).toContain('이미 멈춰 있다')
    expect(ctx.storage.history.filter((h) => h.action === 'pause')).toHaveLength(1)
  })
  it('T-88 status가 일정의 어디에 있는지와 다음에 칠 명령을 보여 주고, 그 명령은 그대로 된다', async () => {
    const ctx = await started({ guard: false })
    const s1 = await cli(ctx, 'status')
    expect(s1.out).toContain('1/4단계 (5% → 25% → 50% → 100%). 10분 뒤 25%')
    expect(s1.out).toContain(`kkanari pause ${A}`)
    ctx.clock.advance(11 * MIN); await tick(ctx)
    ctx.clock.advance(11 * MIN); await tick(ctx)
    const s2 = await cli(ctx, 'status')
    expect(s2.out).toContain('50%로 올리기 전에 승인을 기다린다')
    const cmd = /kkanari approve \S+ --to \d+/.exec(s2.out)![0]
    expect(cmd).toBe(`kkanari approve ${A} --to 50`)
    expect((await cli(ctx, cmd)).code).toBe(0)
    expect(weight(ctx)).toBe(50)
  })
})

describe('watch: 내가 시작한 카나리의 결과로 끝난다 (18-9)', () => {
  const opts = { release: A, intervalMs: MIN, timeoutMs: 2 * HOUR }
  it('T-90 마지막 단계까지 올라가면 last-step, 0', async () => {
    const ctx = await started({ guard: false, steps: [{ weight: 5, pause: '5m' }, { weight: 50, pause: '5m' }, { weight: 100 }] })
    const r = await watch(ctx, opts)
    expect(r).toMatchObject({ outcome: 'last-step', exitCode: 0 })
    expect(weight(ctx)).toBe(100)
  })
  it('T-91 승인이 필요하면 awaiting-approval, 0', async () => {
    const ctx = await started({ guard: false })
    const r = await watch(ctx, opts)
    expect(r).toMatchObject({ outcome: 'awaiting-approval', exitCode: 0 })
    expect(weight(ctx)).toBe(25)
  })
  it('T-92 지표가 나빠 자동 롤백되면 rolled-back, 5', async () => {
    const ctx = await started()
    broken(ctx)
    expect(await watch(ctx, opts)).toMatchObject({ outcome: 'rolled-back', exitCode: 5 })
  })
  it('T-93 다른 사람(온콜)이 롤백하면 ended, 7', async () => {
    const ctx = await started({ guard: false })
    let n = 0
    const r = await watch(ctx, { ...opts, onTick: async () => { if (++n === 2) await cli(ctx, `rollback ${A} --reason 온콜`) } })
    expect(r).toMatchObject({ outcome: 'ended', exitCode: 7 })
    expect(r.detail).toContain('온콜')
  })
  it('T-94 스케줄러가 자동 롤백한 것을 뒤늦게 봐도 5다', async () => {
    const ctx = await started()
    broken(ctx)
    await tick(ctx) // 스케줄러가 먼저 롤백했다
    expect(await watch(ctx, opts)).toMatchObject({ outcome: 'rolled-back', exitCode: 5 })
  })
  it('T-95 다른 카나리로 교체되면 그것을 이어서 지켜보지 않는다. 7', async () => {
    const ctx = await started({ guard: false, steps: null })
    let n = 0
    const { cwd } = makeDist(B)
    const r = await watch(ctx, { ...opts, onTick: async () => { if (++n === 2) await cli(ctx, `canary --id ${B} --skip-build --replace --weight 5`, { cwd }) } })
    expect(r).toMatchObject({ outcome: 'ended', exitCode: 7 })
    expect(ctx.store.channel!.canary).toBe(B)
  })
  it('T-96 같은 릴리스를 누가 다시 시작해도 내 것이 아니다 (salt로 구분). 7', async () => {
    const ctx = await started({ guard: false, steps: null })
    const mine = ctx.store.channel!.salt
    ctx.clock.advance(MIN)
    await cli(ctx, `rollback ${A}`)
    await cli(ctx, `canary --release ${A} --weight 9`)
    expect(ctx.store.channel!.salt).not.toBe(mine)
    expect(await watch(ctx, { ...opts, salt: mine })).toMatchObject({ exitCode: 7 })
  })
  it('T-97 시간이 다 되면 timeout, 0. 카나리는 그대로다', async () => {
    const ctx = await started({ guard: false, steps: null })
    const r = await watch(ctx, { ...opts, timeoutMs: 10 * MIN })
    expect(r).toMatchObject({ outcome: 'timeout', exitCode: 0 })
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('T-98 마지막 확인이 실패였으면 "진행 중"이라고 하지 않는다. unknown, 1 (H7)', async () => {
    const ctx = await started({ guard: false, steps: null })
    let n = 0
    const r = await watch(ctx, { ...opts, timeoutMs: 5 * MIN, onTick: () => { if (++n === 3) { ctx.store.down = new Error('timeout'); ctx.site.down = new Error('timeout') } } })
    expect(r).toMatchObject({ outcome: 'unknown', exitCode: 1, status: null })
  })
  it('T-99 누가 finish로 끝내면 finished, 0', async () => {
    const ctx = await started({ guard: false, steps: null })
    let n = 0
    const r = await watch(ctx, { ...opts, onTick: async () => { if (++n === 2) { ctx.storage.deployRoot(); await cli(ctx, `finish ${A} --yes`) } } })
    expect(r).toMatchObject({ outcome: 'finished', exitCode: 0 })
  })
})

describe('명령줄: canary --watch, watch, tick', () => {
  it('T-100 canary --watch는 시작하고 끝까지 지켜본다. 마지막 줄은 방문자', async () => {
    const ctx = makeCtx({ config: { rollout: { steps: [{ weight: 5, pause: '5m' }, { weight: 100 }] } } })
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --watch`, { cwd })
    expect(r.code).toBe(0)
    expect(r.err).toContain('100%로 올렸다')
    // 방금 100%로 올리고 끝났다. 엣지 일부는 아직 5%다
    expect(r.last).toBe(justChanged(`방문자: 모두 카나리 ${A}를 본다 (앱 shop)`))
  })
  it('T-105 지켜보는 동안 남이 롤백했는데 엣지가 아직 옛 값이면, 시간이 다 돼 끝날 때 KVS를 직접 읽어 꺼졌다고 말한다', async () => {
    const ctx = await started({ guard: false, steps: null })
    const real = ctx.fetch
    const stale = JSON.stringify({ c: A, w: 500, e: null, g: [], f: {}, h: ctx.site.options.id, r: ctx.store.channel!.rev })
    const t0 = ctx.clock.now().getTime()
    ctx.fetch = async (url, h) => {
      if (!url.endsWith('/_canary/now')) return real(url, h)
      // 지켜보기 시작하고 15초 뒤 다른 사람이 롤백했다. 엣지는 아직 모른다
      if (ctx.store.channel!.canary && ctx.clock.now().getTime() - t0 >= 15_000) ctx.store.put({ ...ctx.store.channel!, canary: null, weight: 0, rev: ctx.store.channel!.rev + 1 }, null)
      return { status: 200, headers: {}, body: Buffer.from(stale) }
    }
    const r = await cli(ctx, `watch ${A} --interval 10s --timeout 40s`)
    expect(r.code).toBe(7)
    expect(r.out).toContain('그새 꺼졌거나 바뀌었다')
    expect(r.last).toContain('모두 사내 배포를 보게 된다')
    expect(r.last).toContain(`아직 카나리 ${A} 5%`)
  })
  it('T-101 자동 롤백되면 5로 끝나고 마지막 줄이 사내 배포다', async () => {
    const ctx = makeCtx({ config: { rollout: { steps: STEPS as never }, guard: GUARD } })
    broken(ctx)
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --watch`, { cwd })
    expect(r.code).toBe(5)
    expect(r.last).toBe(justChanged('방문자: 모두 사내 배포를 본다 (앱 shop)'))
  })
  it('T-102 --json에는 outcome이 있다', async () => {
    const ctx = makeCtx({ config: { rollout: { steps: [{ weight: 5, pause: '5m' }, { weight: 50, approval: true }] } } })
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --watch --json`, { cwd })
    const last = JSON.parse(r.out.trim().split('\n').at(-1)!) as { outcome: string; exitCode: number }
    expect(last).toMatchObject({ outcome: 'awaiting-approval', exitCode: 0 })
  })
  it('T-103 지켜보는 시간보다 긴 일정은 시작하기 전에 거절한다', async () => {
    const ctx = makeCtx({ config: { rollout: { steps: [{ weight: 5, pause: '3h' }, { weight: 100 }] } } })
    const { cwd } = makeDist(A)
    const r = await cli(ctx, `canary --id ${A} --skip-build --watch --timeout 1h`, { cwd })
    expect(r.code).toBe(2)
    expect(ctx.store.channel!.canary).toBe(null)
    expect(ctx.storage.releases.size).toBe(0)
  })
  it('T-104 watch: 카나리가 없거나 ID가 다르면 3', async () => {
    const ctx = makeCtx()
    expect((await cli(ctx, 'watch')).code).toBe(3)
    const live = await started({ guard: false, steps: null })
    expect((await cli(live, `watch ${B}`)).code).toBe(3)
  })
  it('T-105 --interval, --timeout의 값이 틀리면 아무것도 하지 않는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    expect((await cli(ctx, `canary --id ${A} --skip-build --watch --timeout soon`, { cwd })).code).toBe(2)
    expect((await cli(ctx, `canary --id ${A} --skip-build --timeout 1h`, { cwd })).code).toBe(2)
    expect(ctx.store.channel!.canary).toBe(null)
  })
  it('T-106 tick --dry-run은 무엇을 할지만 말하고 바꾸지 않는다', async () => {
    const ctx = await started({ guard: false })
    ctx.clock.advance(11 * MIN)
    const r = await cli(ctx, 'tick --dry-run')
    expect(r.out).toContain('25%로 올렸다')
    expect(r.out).toContain('--dry-run')
    expect(weight(ctx)).toBe(5)
  })
})
