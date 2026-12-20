import type { ReleaseStats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'

/**
 * 직접 만든 HTTP 엔드포인트에서 지표를 받는다. 사내 로그나 내장되지 않은 도구를 연결할 때 쓴다.
 *
 *   GET <url>?release=<id>&since=<ISO>&until=<ISO>
 *   → 200 { "samples": 1234, "errored": 5, "issueIds": ["abc"] }   (issueIds는 생략 가능)
 */
export class HttpMetricProvider implements MetricProvider {
  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getStats(input: { release: string; since: Date; until: Date }): Promise<ReleaseStats> {
    const url = new URL(this.url)
    url.searchParams.set('release', input.release)
    url.searchParams.set('since', input.since.toISOString())
    url.searchParams.set('until', input.until.toISOString())
    const res = await this.fetchImpl(url, { headers: { accept: 'application/json', ...this.headers } })
    if (!res.ok) throw new Error(`지표 엔드포인트 ${res.status} ${res.statusText}`)
    const body = (await res.json()) as Record<string, unknown>
    const samples = body.samples
    const errored = body.errored
    if (typeof samples !== 'number' || typeof errored !== 'number') {
      throw new Error('지표 엔드포인트는 { samples: 숫자, errored: 숫자 }를 돌려줘야 한다')
    }
    const issueIds = Array.isArray(body.issueIds) ? body.issueIds.map(String) : []
    return { samples, errored, issueIds }
  }
}
