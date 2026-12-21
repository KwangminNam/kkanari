import type { GuardRule, ResolvedGuard } from './config.js'

export interface ReleaseStats {
  /** 표본 수 (세션 또는 페이지뷰) */
  samples: number
  /** 오류가 난 표본 수 */
  errored: number
  /** 오류 종류 식별자 목록 (newIssues 규칙용) */
  issueIds: string[]
  /** 오류 종류 목록이 상한에서 잘렸다. 그러면 "canary에만 있는 오류"를 판정할 수 없다 */
  issuesTruncated?: boolean
}

export type Verdict =
  | { status: 'disabled' }
  /** 이 명령은 지표를 읽지 않았다 (status·tick만 읽는다) */
  | { status: 'skipped' }
  | { status: 'insufficient'; samples: number; need: number; canary: ReleaseStats; stable: ReleaseStats }
  | { status: 'unavailable'; error: string }
  | { status: 'pass'; canary: ReleaseStats; stable: ReleaseStats }
  | { status: 'fail'; rule: GuardRule; canary: ReleaseStats; stable: ReleaseStats; detail: string }

/** 이보다 표본이 적으면 어떤 판정도 하지 않는다 */
export const MIN_SAMPLES_TO_FAIL = 20

/**
 * 지표 → 판정.
 *
 * 실패 판정은 **우연으로 보기 어려울 때만** 낸다. "실제 오류율이 기준과 같다면 이만큼의 오류가
 * 나올 확률"(정확 이항 검정)이 1 - confidence보다 작아야 실패다.
 * 그래서 오류가 명백한 릴리스는 minSamples를 채우기 전에도 롤백되고(빠른 실패),
 * 세션 30개 중 오류 1건 같은 우연으로는 롤백되지 않는다.
 *
 * 통과 판정은 minSamples를 채워야 낸다. 모르면 올리지도 내리지도 않는다.
 */
export function evaluate(
  guard: ResolvedGuard | null,
  canary: ReleaseStats | Error,
  stable: ReleaseStats | Error,
): Verdict {
  if (!guard) return { status: 'disabled' }
  if (canary instanceof Error) return { status: 'unavailable', error: canary.message }
  if (stable instanceof Error) return { status: 'unavailable', error: stable.message }
  if (!validStats(canary) || !validStats(stable)) {
    return { status: 'unavailable', error: '지표 공급자가 돌려준 값의 형식이 틀리다' }
  }

  if (canary.samples >= MIN_SAMPLES_TO_FAIL) {
    const alpha = 1 - guard.confidence
    const rate = canary.errored / canary.samples
    /** 실제 오류율이 threshold일 때 지금만큼(또는 더 많이) 오류가 나올 확률 */
    const chance = (threshold: number) => binomialUpperTail(canary.errored, canary.samples, threshold)
    const observed = `${pct(rate)} (${canary.samples}개 중 ${canary.errored}개)`

    for (const rule of guard.rules) {
      if (rule.metric === 'errorRate' && 'compare' in rule) {
        const floor = rule.minErrorRate ?? 0.005
        if (rate < floor) continue
        // stable 표본이 없으면 비교할 기준이 없다. 절댓값 하한만 기준으로 삼는다
        const stableRate = stable.samples > 0 ? stable.errored / stable.samples : 0
        const threshold = Math.max(stableRate * (1 + rule.maxIncrease), floor)
        if (rate > threshold && chance(threshold) < alpha) {
          return {
            status: 'fail',
            rule,
            canary,
            stable,
            detail: `canary 오류율 ${observed}가 기준 ${pct(threshold)}를 넘었다 (stable ${pct(stableRate)})`,
          }
        }
      } else if (rule.metric === 'errorRate') {
        if (rate > rule.max && chance(rule.max) < alpha) {
          return {
            status: 'fail',
            rule,
            canary,
            stable,
            detail: `canary 오류율 ${observed}가 상한 ${pct(rule.max)}를 넘었다`,
          }
        }
      } else {
        // 목록이 잘렸으면 잘려 나간 기존 오류를 새 오류로 셀 수 있다. 이 규칙으로는 판정하지 않는다
        if (canary.issuesTruncated || stable.issuesTruncated) continue
        const known = new Set(stable.issueIds)
        const fresh = canary.issueIds.filter((id) => !known.has(id))
        if (fresh.length > rule.max) {
          return {
            status: 'fail',
            rule,
            canary,
            stable,
            detail: `canary에만 있는 오류 ${fresh.length}종 (허용 ${rule.max}): ${fresh.slice(0, 5).join(', ')}`,
          }
        }
      }
    }
  }

  if (canary.samples < guard.minSamples) {
    return { status: 'insufficient', samples: canary.samples, need: guard.minSamples, canary, stable }
  }
  return { status: 'pass', canary, stable }
}

function validStats(s: ReleaseStats): boolean {
  return (
    !!s &&
    Number.isFinite(s.samples) &&
    Number.isFinite(s.errored) &&
    s.samples >= 0 &&
    s.errored >= 0 &&
    s.errored <= s.samples &&
    Array.isArray(s.issueIds)
  )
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
