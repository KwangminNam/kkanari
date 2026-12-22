import type { Stats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'

export const METRICS_TIMEOUT_MS = 10_000

/**
 * 직접 만든 HTTP 엔드포인트에서 지표를 받는다. 사내 로그나 내장되지 않은 도구를 연결할 때 쓴다.
 *
 *   GET <url>?release=<id>&since=<ISO>&until=<ISO>   → 그 릴리스
 *   GET <url>?since=<ISO>&until=<ISO>                → 전체 (release가 없으면 모든 화면을 센다)
 *   → 200 { "samples": 1234, "errored": 5 }
 */
export class HttpMetricProvider implements MetricProvider {
  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getStats(input: { release?: string; since: Date; until: Date }): Promise<Stats> {
    const url = new URL(this.url)
    if (input.release !== undefined) url.searchParams.set('release', input.release)
    url.searchParams.set('since', input.since.toISOString())
    url.searchParams.set('until', input.until.toISOString())
    const res = await this.fetchImpl(url, { headers: { accept: 'application/json', ...this.headers }, signal: AbortSignal.timeout(METRICS_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`지표 엔드포인트 ${res.status} ${res.statusText}`)
    const body = (await res.json()) as Record<string, unknown>
    const { samples, errored } = body
    if (typeof samples !== 'number' || typeof errored !== 'number') {
      throw new Error('지표 엔드포인트는 { samples: 숫자, errored: 숫자 }를 돌려줘야 한다')
    }
    return { samples, errored }
  }
}
