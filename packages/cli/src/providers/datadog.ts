import type { ReleaseStats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'

export interface DatadogOptions {
  applicationId: string
  site: string
  apiKey: string
  appKey: string
  /** `{release}`가 릴리스 ID로 바뀐다 */
  versionQuery: string
  issueFacet: string
  extraQuery?: string
}

interface AggregateResponse {
  data?: { buckets?: { by?: Record<string, unknown>; computes?: Record<string, unknown> }[] }
}

/**
 * Datadog RUM의 "Aggregate RUM events" API로 릴리스별 세션 수를 센다.
 * 앱에서 `datadogRum.init({ version: release })`로 릴리스 ID를 넘겨야 한다.
 *
 * - 표본 = `@type:session` 수
 * - 오류 = 그중 `@session.error.count:>0`인 세션 수
 * - 오류 종류 = `@type:error`를 issueFacet으로 묶은 값
 *
 * 문서로 확인한 것: 엔드포인트, 요청·응답 형식, `@session.error.count`.
 * 확인하지 못한 것: 브라우저 RUM의 버전 검색어(`version:`)와 오류 종류 속성(`@issue.id`) — 그래서 설정으로 바꿀 수 있다.
 * 실제 Datadog 계정에서 돌려 보지 않았다.
 */
const ISSUE_GROUP_LIMIT = 1000

export class DatadogRumMetricProvider implements MetricProvider {
  constructor(
    private readonly opts: DatadogOptions,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async aggregate(body: unknown): Promise<AggregateResponse> {
    const res = await this.fetchImpl(`https://api.${this.opts.site}/api/v2/rum/analytics/aggregate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'DD-API-KEY': this.opts.apiKey,
        'DD-APPLICATION-KEY': this.opts.appKey,
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`Datadog ${res.status} ${res.statusText}`)
    return (await res.json()) as AggregateResponse
  }

  private query(release: string, extra: string): string {
    const parts = [
      `@application.id:${this.opts.applicationId}`,
      this.opts.versionQuery.split('{release}').join(release),
      extra,
      this.opts.extraQuery ?? '',
    ]
    return parts.filter(Boolean).join(' ')
  }

  private async count(release: string, extra: string, since: Date, until: Date): Promise<number> {
    const res = await this.aggregate({
      compute: [{ aggregation: 'count', type: 'total' }],
      filter: { query: this.query(release, extra), from: since.toISOString(), to: until.toISOString() },
    })
    const value = res.data?.buckets?.[0]?.computes?.c0
    if (value === undefined) return 0 // 맞는 이벤트가 없으면 버킷이 비어 온다
    if (typeof value !== 'number') throw new Error('Datadog 응답의 count 형식이 예상과 다르다')
    return value
  }

  async getStats(input: { release: string; since: Date; until: Date }): Promise<ReleaseStats> {
    const { release, since, until } = input
    const [samples, errored, issues] = await Promise.all([
      this.count(release, '@type:session', since, until),
      this.count(release, '@type:session @session.error.count:>0', since, until),
      this.aggregate({
        compute: [{ aggregation: 'count', type: 'total' }],
        filter: { query: this.query(release, '@type:error'), from: since.toISOString(), to: until.toISOString() },
        group_by: [{ facet: this.opts.issueFacet, limit: ISSUE_GROUP_LIMIT }],
      }),
    ])
    const buckets = issues.data?.buckets ?? []
    const issueIds = buckets
      .map((b) => b.by?.[this.opts.issueFacet])
      .filter((v): v is string | number => (typeof v === 'string' && v !== '') || typeof v === 'number')
      .map(String)
    // 그룹 상한(1000)에 닿으면 나머지 오류 종류를 모른다
    return { samples, errored, issueIds, ...(buckets.length >= ISSUE_GROUP_LIMIT ? { issuesTruncated: true } : {}) }
  }
}
