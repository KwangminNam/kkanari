import { describe, expect, it } from 'vitest'
import { newSchedulerState, runScheduled, settingsFromEnv, type Notice } from '../src/scheduler.js'
import { A, HOUR, MIN, cli, makeCtx, makeDist, type TestCtx } from './helpers.js'

const GUARD = { provider: { type: 'http' as const, url: 'https://metrics.example.com' }, rules: [{ metric: 'errorRate' as const, max: 0.2 }] }
const STEPS = [{ weight: 5, pause: '10m' }, { weight: 50, approval: true, pause: '10m' }, { weight: 100 }]

async function started(opts: { guard?: boolean; steps?: boolean; lease?: string | false } = {}): Promise<TestCtx> {
  const ctx = makeCtx({
    config: {
      rollout: { ...(opts.steps === false ? {} : { steps: STEPS as never }), ...(opts.lease !== undefined ? { lease: opts.lease as never } : {}) },
      ...(opts.guard === false ? {} : { guard: GUARD }),
    },
  })
  const { cwd } = makeDist(A)
  const r = await cli(ctx, `canary --id ${A} --skip-build${opts.steps === false ? ' --weight 5' : ''}`, { cwd })
  if (r.code !== 0) throw new Error(r.err)
  ctx.store.log.length = 0
  // Lambda는 실행자 이름이 다르다
  Object.assign(ctx, { actor: 'scheduler' })
  return ctx
}
const healthy = (ctx: TestCtx) => {
  ctx.stats.byRelease.set(A, { samples: 400, errored: 4 })
  ctx.stats.total = { samples: 8400, errored: 84 }
}
const broken = (ctx: TestCtx) => {
  ctx.stats.byRelease.set(A, { samples: 300, errored: 200 })
  ctx.stats.total = { samples: 8300, errored: 280 }
}
/** 알림을 모으는 가짜 SNS */
function inbox(): { sent: Notice[]; notify: (n: Notice) => Promise<void> } {
  const sent: Notice[] = []
  return { sent, notify: async (n) => void sent.push(n) }
}

describe('스케줄러: 환경변수로만 설정을 받는다', () => {
  const env = { KKANARI_APP: 'shop', KKANARI_BUCKET: 'shop-site', KKANARI_KVS_ARN: 'arn:aws:cloudfront::123456789012:key-value-store/abcd', AWS_REGION: 'ap-northeast-2' }
  it('S-01 필요한 값만 있으면 기본값(키 state, 폴더 _kk)으로 만든다', () => {
    const { config, metrics } = settingsFromEnv({ ...env, KKANARI_SITE_URL: 'https://shop.example.com' })
    expect(config).toMatchObject({ app: 'shop', provider: { key: 'state', prefix: '_kk', siteUrl: 'https://shop.example.com', publicStatus: true } })
    expect(metrics).toBe(null)
  })
  it('S-02 사이트 주소가 없으면 상태 주소를 쓰지 않는다 (매번 KVS API로 읽는다)', () => {
    expect(settingsFromEnv(env).config.provider).toMatchObject({ siteUrl: null, publicStatus: false })
  })
  it('S-03 빠진 값은 이름을 말하며 던진다', () => {
    expect(() => settingsFromEnv({ ...env, KKANARI_KVS_ARN: undefined })).toThrow('KKANARI_KVS_ARN')
    expect(() => settingsFromEnv({ ...env, KKANARI_KVS_ARN: 'not-an-arn' })).toThrow('kvsArn')
  })
  it('S-04 지표 연결은 JSON이고 모양을 검사한다. custom은 거절한다', () => {
    const ok = settingsFromEnv({ ...env, KKANARI_METRICS: JSON.stringify({ type: 'cloudwatch', namespace: 'Shop', samplesMetric: 'S', errorsMetric: 'E' }) })
    expect(ok.metrics).toMatchObject({ type: 'cloudwatch' })
    expect(() => settingsFromEnv({ ...env, KKANARI_METRICS: '{oops' })).toThrow('JSON')
    expect(() => settingsFromEnv({ ...env, KKANARI_METRICS: JSON.stringify({ type: 'custom', module: './m.mjs' }) })).toThrow('custom')
    expect(() => settingsFromEnv({ ...env, KKANARI_METRICS: JSON.stringify({ type: 'http', url: 'ftp://x' }) })).toThrow('url')
  })
  it('S-05 지표 연결에 토큰 값을 직접 넣으면 거절한다', () => {
    expect(() => settingsFromEnv({ ...env, KKANARI_METRICS: JSON.stringify({ type: 'sentry', org: 'a', project: 'b', token: 'secret' }) })).toThrow()
  })
})

describe('스케줄러: 한 번 도는 것', () => {
  it('S-10 카나리가 없으면 KVS API를 부르지 않고, 알리지 않고, 정상으로 끝난다', async () => {
    const ctx = makeCtx()
    const box = inbox()
    const run = await runScheduled(ctx, newSchedulerState(), box.notify)
    expect(run).toEqual({ did: 'nothing', source: 'edge', events: [], notified: 0, kvsCalls: 0 })
    expect(ctx.store.log).toEqual([])
  })
  it('S-11 롤백은 실패가 아니다. 던지지 않고 알림을 한 번 보낸다', async () => {
    const ctx = await started()
    broken(ctx)
    const box = inbox()
    const state = newSchedulerState()
    const run = await runScheduled(ctx, state, box.notify)
    expect(run.did).toBe('rollback')
    expect(box.sent).toHaveLength(1)
    expect(box.sent[0]!.subject).toBe(`[kkanari] shop: 카나리 ${A} 자동 롤백`)
    expect(box.sent[0]!.body).toContain('오류율')
    expect(box.sent[0]!.body.trim().split('\n').at(-1)).toBe('방문자: 모두 사내 배포를 본다 (앱 shop)')
    // 다음 실행에서 또 보내지 않는다
    ctx.clock.advance(MIN)
    await runScheduled(ctx, state, box.notify)
    expect(box.sent).toHaveLength(1)
    expect(ctx.storage.history.at(-1)).toMatchObject({ action: 'auto-rollback', actor: 'scheduler' })
  })
  it('S-12 단계를 올리고, 승인이 필요하면 한 번 알린다', async () => {
    const ctx = await started({ guard: false })
    const box = inbox()
    const state = newSchedulerState()
    for (let i = 0; i < 40; i++) {
      ctx.clock.advance(MIN)
      await runScheduled(ctx, state, box.notify)
    }
    expect(box.sent.map((n) => n.subject)).toEqual([`[kkanari] shop: 카나리 ${A} 승인 필요 (50%)`])
    expect(box.sent[0]!.body).toContain(`kkanari approve ${A}`)
  })
  it('S-13 롤백을 쓰지 못하면 알리고 던진다 (CloudWatch 알람이 잡는다)', async () => {
    const ctx = await started()
    broken(ctx)
    ctx.store.write = async () => {
      throw new Error('ServiceUnavailable')
    }
    const box = inbox()
    await expect(runScheduled(ctx, newSchedulerState(), box.notify)).rejects.toThrow('자동 롤백 실패')
    expect(box.sent[0]!.subject).toContain('자동 롤백 실패')
    expect(box.sent[0]!.body).toContain('kkanari rollback')
  })
  it('S-14 KVS를 못 읽으면 매번 던지고, 세 번째와 그 뒤 30번마다 알린다', async () => {
    const ctx = await started()
    ctx.store.down = new Error('timeout')
    ctx.site.down = new Error('timeout')
    const box = inbox()
    const state = newSchedulerState()
    for (let i = 1; i <= 40; i++) {
      await expect(runScheduled(ctx, state, box.notify)).rejects.toThrow('KVS')
      expect(box.sent.length, `${i}번째`).toBe(i < 3 ? 0 : i < 33 ? 1 : 2)
    }
    // 다시 읽히면 처음부터 센다
    ctx.store.down = null
    ctx.site.down = null
    healthy(ctx)
    await runScheduled(ctx, state, box.notify)
    expect(state.unknownStreak).toBe(0)
  })
  it('S-15 알림을 보내다 실패해도 롤백은 되고 던지지 않는다', async () => {
    const ctx = await started()
    broken(ctx)
    const run = await runScheduled(ctx, newSchedulerState(), async () => {
      throw new Error('SNS AccessDenied')
    })
    expect(run).toMatchObject({ did: 'rollback', notified: 0 })
    expect(ctx.store.channel!.canary).toBe(null)
    expect(ctx.logs.join('\n')).toContain('알림을 보내지 못했다')
  })
  it('S-16 S3가 죽어도 롤백과 알림은 된다 (알림이 S3에 기대지 않는다)', async () => {
    const ctx = await started()
    broken(ctx)
    ctx.storage.down = new Error('S3 503')
    const box = inbox()
    const run = await runScheduled(ctx, newSchedulerState(), box.notify)
    expect(run.did).toBe('rollback')
    expect(box.sent.map((n) => n.subject)).toEqual([`[kkanari] shop: 카나리 ${A} 자동 롤백`, '[kkanari] shop: 이력을 남기지 못함'])
  })
})

describe('스케줄러: 같은 일을 분마다 알리지 않는다', () => {
  it('S-20 지표를 읽지 못하는 동안: 한 시간에 한 번만 알린다', async () => {
    const ctx = await started({ steps: false })
    ctx.stats.total = new Error('502')
    const box = inbox()
    const state = newSchedulerState()
    for (let i = 0; i < 150; i++) {
      ctx.clock.advance(MIN)
      await runScheduled(ctx, state, box.notify)
    }
    expect(box.sent.map((n) => n.subject)).toEqual(Array(3).fill(`[kkanari] shop: 카나리 ${A} 지표를 읽지 못함`))
    expect(ctx.store.channel!.canary).toBe(A)
  })
  it('S-21 표본 부족은 한 시간 이어졌을 때 알리고, 풀리면 다시 처음부터 센다', async () => {
    const ctx = await started({ steps: false })
    ctx.stats.byRelease.set(A, { samples: 10, errored: 0 })
    ctx.stats.total = { samples: 5000, errored: 50 }
    const box = inbox()
    const state = newSchedulerState()
    for (let i = 0; i < 59; i++) {
      ctx.clock.advance(MIN)
      await runScheduled(ctx, state, box.notify)
    }
    expect(box.sent).toEqual([])
    ctx.clock.advance(2 * MIN)
    await runScheduled(ctx, state, box.notify)
    expect(box.sent.map((n) => n.subject)).toEqual([`[kkanari] shop: 카나리 ${A} 표본 부족이 이어짐`])
    healthy(ctx)
    ctx.clock.advance(MIN)
    await runScheduled(ctx, state, box.notify)
    expect(state.insufficientSince.size).toBe(0)
  })
  it('S-22 유효 시간이 지나 꺼진 카나리는 한 번 알리고 정리한다', async () => {
    const ctx = await started({ guard: false, steps: false, lease: '30m' })
    const box = inbox()
    const state = newSchedulerState()
    await runScheduled(ctx, state, box.notify)
    // 스케줄러가 40분 멈췄다 다시 돈다
    ctx.clock.advance(40 * MIN)
    await runScheduled(ctx, state, box.notify)
    ctx.clock.advance(MIN)
    await runScheduled(ctx, state, box.notify)
    expect(box.sent.map((n) => n.subject)).toEqual([`[kkanari] shop: 카나리 ${A} 유효 시간이 지나 꺼짐`])
    expect(ctx.store.channel!.canary).toBe(null)
  })
})

describe('스케줄러: 하루 동안의 KVS API 호출', () => {
  it('S-30 카나리 없는 하루: 0번', async () => {
    const ctx = makeCtx()
    const state = newSchedulerState()
    for (let i = 0; i < 24 * 60; i++) {
      ctx.clock.advance(MIN)
      await runScheduled(ctx, state, async () => undefined)
    }
    expect(ctx.store.log.length).toBe(0)
  })
  it('S-31 카나리가 나가는 하루(유효 시간 30분): 700번 이하', async () => {
    const ctx = await started({ guard: false, steps: false, lease: '30m' })
    const state = newSchedulerState()
    for (let i = 0; i < 24 * 60; i++) {
      ctx.clock.advance(MIN)
      await runScheduled(ctx, state, async () => undefined)
    }
    expect(ctx.store.channel!.canary).toBe(A)
    expect(ctx.store.log.length).toBeLessThanOrEqual(700)
  })
  it('S-32 Lambda가 새로 뜨면(기억이 없으면) 카나리 중에는 한 번 읽고 시작한다', async () => {
    const ctx = await started({ guard: false, steps: false, lease: false })
    await runScheduled(ctx, newSchedulerState(), async () => undefined)
    await runScheduled(ctx, newSchedulerState(), async () => undefined)
    expect(ctx.store.log).toEqual(['GetKey', 'GetKey', 'GetKey', 'GetKey'])
    void HOUR
  })
})
