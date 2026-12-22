import { describe, expect, it } from 'vitest'
import { validateConfig } from '../src/core/config.js'
import { binomialUpperTail, evaluate, type GuardSpec, type Stats } from '../src/core/guard.js'
import { baseConfig } from './helpers.js'

const guard = (patch: Partial<GuardSpec> = {}): GuardSpec => ({
  rules: [{ metric: 'errorRate', compare: 'rest', maxIncrease: 0.5, minErrorRate: 0.005 }],
  minSamples: 200,
  windowMs: null,
  confidence: 0.95,
  onFail: 'rollback',
  ...patch,
})
const s = (samples: number, errored: number): Stats => ({ samples, errored })
/** 카나리와 나머지를 주면 전체를 만들어 판정한다 */
const judge = (g: GuardSpec | null, canary: Stats, rest: Stats) => evaluate(g, canary, s(canary.samples + rest.samples, canary.errored + rest.errored))

describe('지표 판정: 카나리와 나머지(전체 − 카나리)', () => {
  it('G-01 기준이 없으면 disabled', () => {
    expect(evaluate(null, s(1, 1), s(1, 1)).status).toBe('disabled')
  })
  it('G-02 나머지와 같은 오류율이면 통과', () => {
    expect(judge(guard(), s(200, 6), s(4000, 120)).status).toBe('pass')
  })
  it('G-03 나머지 표본이 0이면 비교 규칙으로 롤백하지 않는다 (원래 오류율 3%인 앱)', () => {
    const v = judge(guard(), s(200, 6), s(0, 0))
    expect(v.status).toBe('insufficient')
    expect(v).toMatchObject({ side: 'rest', samples: 0, need: 200 })
  })
  it('G-04 나머지 표본이 10개뿐이어도 롤백하지 않는다', () => {
    expect(judge(guard(), s(200, 6), s(10, 0))).toMatchObject({ status: 'insufficient', side: 'rest' })
  })
  it('G-05 나머지 표본이 없어도 상한 규칙(max)은 판정한다', () => {
    const g = guard({ rules: [{ metric: 'errorRate', compare: 'rest', maxIncrease: 0.5 }, { metric: 'errorRate', max: 0.1 }] })
    const v = judge(g, s(200, 60), s(0, 0))
    expect(v.status).toBe('fail')
    expect(v.status === 'fail' && v.detail).toContain('상한 10.00%')
  })
  it('G-06 명백히 망가진 카나리는 minSamples를 채우기 전에도 롤백된다', () => {
    const v = judge(guard(), s(40, 20), s(4000, 40))
    expect(v.status).toBe('fail')
    expect(v.status === 'fail' && v.detail).toMatch(/나머지 1\.00%, 4000개/)
  })
  it('G-07 세션 30개 중 오류 1건 같은 우연으로는 롤백되지 않는다', () => {
    expect(judge(guard(), s(30, 1), s(4000, 40)).status).toBe('insufficient')
  })
  it('G-08 카나리 표본이 20개 미만이면 전부 오류여도 판정하지 않는다', () => {
    expect(judge(guard({ rules: [{ metric: 'errorRate', max: 0.1 }] }), s(19, 19), s(4000, 40))).toMatchObject({ status: 'insufficient', side: 'canary' })
  })
  it('G-09 API 장애로 양쪽 오류율이 함께 오르면 비교 규칙으로는 롤백하지 않는다', () => {
    expect(judge(guard(), s(400, 120), s(8000, 2400)).status).toBe('pass')
  })
  it('G-10 카나리 오류율이 minErrorRate 아래면 나머지가 0%여도 통과', () => {
    expect(judge(guard(), s(1000, 3), s(20000, 0)).status).toBe('pass')
  })
  it('G-11 통과는 카나리 표본이 minSamples 이상일 때만 낸다', () => {
    expect(judge(guard(), s(199, 0), s(4000, 0))).toMatchObject({ status: 'insufficient', side: 'canary', samples: 199, need: 200 })
    expect(judge(guard(), s(200, 0), s(4000, 0)).status).toBe('pass')
  })
  it('G-12 사내 배포가 오류를 고쳐 나머지가 내려가면 기준이 엄격해진다', () => {
    expect(judge(guard(), s(1000, 30), s(20000, 600)).status).toBe('pass')
    expect(judge(guard(), s(1000, 30), s(20000, 100)).status).toBe('fail')
  })
})

describe('지표 판정: 값이 이상하면 판단하지 않는다', () => {
  it('G-20 읽지 못하면 unavailable이고 어느 쪽인지 말한다', () => {
    expect(evaluate(guard(), new Error('timeout'), s(1, 0))).toMatchObject({ status: 'unavailable', error: expect.stringContaining('카나리') })
    expect(evaluate(guard(), s(1, 0), new Error('403'))).toMatchObject({ status: 'unavailable', error: expect.stringContaining('전체') })
  })
  it.each([
    ['음수', s(-1, 0), s(100, 0)],
    ['오류가 표본보다 많다', s(10, 11), s(100, 11)],
    ['숫자가 아니다', { samples: NaN, errored: 0 }, s(100, 0)],
    ['전체의 오류가 표본보다 많다', s(10, 1), s(100, 101)],
  ])('G-21 %s', (_name, canary, total) => {
    expect(evaluate(guard(), canary, total).status).toBe('unavailable')
  })
  it('G-22 전체가 카나리보다 훨씬 적으면 전체 조회가 틀린 것이다. 롤백하지 않는다', () => {
    const v = evaluate(guard(), s(500, 250), s(100, 2))
    expect(v).toMatchObject({ status: 'unavailable', error: expect.stringContaining('전체 지표의 조회 조건') })
  })
  it('G-23 두 조회 사이에 조금 늘어 전체가 살짝 모자라면 0으로 두고 계속한다', () => {
    const v = evaluate(guard({ rules: [{ metric: 'errorRate', max: 0.5 }] }), s(300, 3), s(298, 3))
    expect(v).toMatchObject({ status: 'pass', rest: { samples: 0, errored: 0 } })
  })
  it('G-24 뺀 값의 오류가 표본보다 많아지지 않는다', () => {
    const v = evaluate(guard({ rules: [{ metric: 'errorRate', max: 0.9 }] }), s(300, 0), s(302, 50))
    expect(v.status === 'pass' && v.rest).toEqual({ samples: 2, errored: 2 })
  })
})

describe('이항 검정', () => {
  it('G-30 알려진 값', () => {
    expect(binomialUpperTail(0, 10, 0.5)).toBe(1)
    expect(binomialUpperTail(11, 10, 0.5)).toBe(0)
    expect(binomialUpperTail(1, 10, 0.5)).toBeCloseTo(1 - 1 / 1024, 10)
    expect(binomialUpperTail(10, 10, 0.5)).toBeCloseTo(1 / 1024, 10)
  })
  it('G-31 표본이 커도 넘치지 않는다', () => {
    const p = binomialUpperTail(60_000, 1_000_000, 0.05)
    expect(p).toBeGreaterThanOrEqual(0)
    expect(p).toBeLessThan(1e-6)
  })
})

describe('설정의 규칙', () => {
  const rules = (r: unknown[]) => validateConfig({ ...baseConfig, guard: { provider: { type: 'http', url: 'https://m.example.com' }, rules: r } } as never)
  it("G-40 compare: 'stable'은 'rest'로 바꾸라고 한다", () => {
    const res = rules([{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }])
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).toContain("'rest'로 바꾼다")
  })
  it('G-41 newIssues 규칙은 거절한다', () => {
    const res = rules([{ metric: 'newIssues', max: 0 }])
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).toContain('newIssues')
  })
  it('G-42 rest와 max는 받는다', () => {
    expect(rules([{ metric: 'errorRate', compare: 'rest', maxIncrease: 0.5 }, { metric: 'errorRate', max: 0.1 }]).ok).toBe(true)
  })
})
