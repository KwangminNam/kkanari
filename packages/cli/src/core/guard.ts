import type { GuardRule } from './config.js'

/** 한 구간의 표본 수와 그중 오류가 난 수 */
export interface Stats {
  samples: number
  errored: number
}

/**
 * 롤백 기준. 카나리를 시작할 때 KVS(`<key>.run`의 `gd`)에 저장하고, 끝날 때까지 그것을 쓴다.
 * 도중에 설정 파일을 바꿔도 나가고 있는 카나리의 기준은 바뀌지 않는다.
 * 지표 주소와 토큰 변수 이름은 넣지 않는다.
 */
export interface GuardSpec {
  rules: GuardRule[]
  minSamples: number
  /** 지표를 보는 구간(밀리초). null이면 카나리 시작부터 */
  windowMs: number | null
  confidence: number
  onFail: 'rollback' | 'pause'
}

export type Verdict =
  /** 이 카나리에는 롤백 기준이 없다 */
  | { status: 'disabled' }
  /** 지표를 읽지 못했거나 값이 이상하다. 올리지도 롤백하지도 않는다 */
  | { status: 'unavailable'; error: string }
  /** 판단하기에 표본이 모자라다. side는 어느 쪽이 모자란지 */
  | { status: 'insufficient'; side: 'canary' | 'rest'; samples: number; need: number; canary: Stats; rest: Stats }
  | { status: 'pass'; canary: Stats; rest: Stats }
  | { status: 'fail'; rule: GuardRule; canary: Stats; rest: Stats; detail: string }

/** 카나리 표본이 이보다 적으면 실패 판정을 하지 않는다 */
export const MIN_SAMPLES_TO_FAIL = 20

function valid(s: Stats): boolean {
  return !!s && Number.isFinite(s.samples) && Number.isFinite(s.errored) && s.samples >= 0 && s.errored >= 0 && s.errored <= s.samples
}

/**
 * 지표 → 판정. 카나리와 **나머지**(전체 − 카나리)를 비교한다.
 *
 * "카나리가 아닌 것"을 따로 조회하지 않고 전체에서 뺀다. 사내 빌드가 릴리스 ID를 보내지 않아도 나머지에 들어간다.
 *
 * - 실패는 **우연으로 보기 어려울 때만** 낸다. "실제 오류율이 기준과 같다면 이만큼의 오류가 나올 확률"
 *   (정확 이항 검정)이 1 - confidence보다 작아야 한다. 그래서 명백히 망가진 릴리스는 minSamples를 채우기 전에도
 *   롤백되고, 세션 30개 중 오류 1건 같은 우연으로는 롤백되지 않는다.
 * - 통과는 카나리 표본이 minSamples 이상일 때만 낸다.
 * - 비교 규칙은 나머지 표본이 minSamples보다 적으면 판정하지 않는다. 표본 10개의 오류율 0%를 기준으로 삼으면
 *   멀쩡한 카나리가 롤백된다. 이때는 통과도 아니고 "나머지 표본 부족"이다. 상한 규칙(max)은 나머지와 상관없이 판정한다.
 * - 값이 이상하면(오류가 표본보다 많다, 전체가 카나리보다 훨씬 적다) 판단하지 않는다.
 */
export function evaluate(guard: GuardSpec | null, canary: Stats | Error, total: Stats | Error): Verdict {
  if (!guard) return { status: 'disabled' }
  if (canary instanceof Error) return { status: 'unavailable', error: `카나리 지표를 읽지 못했다: ${canary.message}` }
  if (total instanceof Error) return { status: 'unavailable', error: `전체 지표를 읽지 못했다: ${total.message}` }
  if (!valid(canary)) return { status: 'unavailable', error: '카나리 지표의 값이 이상하다 (음수이거나 오류가 표본보다 많다)' }
  if (!valid(total)) return { status: 'unavailable', error: '전체 지표의 값이 이상하다 (음수이거나 오류가 표본보다 많다)' }

  // 두 조회 사이에 값이 늘면 조금 모자랄 수 있다. 그 정도는 0으로 두고, 크게 모자라면 전체 조회가 틀린 것이다
  const slack = Math.max(5, canary.samples * 0.05)
  if (canary.samples - total.samples > slack || canary.errored - total.errored > slack) {
    return { status: 'unavailable', error: `전체(${total.samples}개, 오류 ${total.errored})가 카나리(${canary.samples}개, 오류 ${canary.errored})보다 적다. 전체 지표의 조회 조건이 틀렸다` }
  }
  const restSamples = Math.max(0, total.samples - canary.samples)
  const rest: Stats = { samples: restSamples, errored: Math.min(restSamples, Math.max(0, total.errored - canary.errored)) }

  let restShort = false
  const alpha = 1 - guard.confidence
  const rate = canary.samples > 0 ? canary.errored / canary.samples : 0
  /** 실제 오류율이 threshold일 때 지금만큼(또는 더 많이) 오류가 나올 확률 */
  const chance = (threshold: number) => binomialUpperTail(canary.errored, canary.samples, threshold)
  const observed = `${pct(rate)} (${canary.samples}개 중 ${canary.errored}개)`
  const canFail = canary.samples >= MIN_SAMPLES_TO_FAIL

  for (const rule of guard.rules) {
    if (rule.metric !== 'errorRate') continue
    if ('compare' in rule) {
      const floor = rule.minErrorRate ?? 0.005
      if (rest.samples < guard.minSamples) {
        restShort = true
        continue
      }
      if (!canFail || rate < floor) continue
      const restRate = rest.errored / rest.samples
      const threshold = Math.max(restRate * (1 + rule.maxIncrease), floor)
      if (rate > threshold && chance(threshold) < alpha) {
        return { status: 'fail', rule, canary, rest, detail: `카나리 오류율 ${observed}가 기준 ${pct(threshold)}를 넘었다 (나머지 ${pct(restRate)}, ${rest.samples}개)` }
      }
    } else if (canFail && rate > rule.max && chance(rule.max) < alpha) {
      return { status: 'fail', rule, canary, rest, detail: `카나리 오류율 ${observed}가 상한 ${pct(rule.max)}를 넘었다` }
    }
  }

  if (canary.samples < guard.minSamples) return { status: 'insufficient', side: 'canary', samples: canary.samples, need: guard.minSamples, canary, rest }
  if (restShort) return { status: 'insufficient', side: 'rest', samples: rest.samples, need: guard.minSamples, canary, rest }
  return { status: 'pass', canary, rest }
}

/**
 * 이항분포의 위쪽 꼬리 P(X >= k), X ~ Binomial(n, p).
 * 항을 로그로 이어 계산해 n이 커도 넘치지 않는다.
 */
export function binomialUpperTail(k: number, n: number, p: number): number {
  if (k <= 0) return 1
  if (k > n || p <= 0) return 0
  if (p >= 1) return 1
  const logRatio = Math.log(p) - Math.log1p(-p)
  let logTerm = n * Math.log1p(-p) // P(X = 0)
  let below = 0
  for (let i = 0; i < k; i++) {
    below += Math.exp(logTerm)
    logTerm += Math.log(n - i) - Math.log(i + 1) + logRatio
  }
  return Math.min(1, Math.max(0, 1 - below))
}

export function pct(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`
}
