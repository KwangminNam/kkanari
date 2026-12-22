import type { Stats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'
import { METRICS_TIMEOUT_MS } from './http.js'

export interface DatadogOptions {
  applicationId: string
  site: string
  apiKey: string
  appKey: string
  /** `{release}`가 릴리스 ID로 바뀐다 */
  versionQuery: string
  extraQuery?: string
}

interface AggregateResponse {
  data?: { buckets?: { computes?: Record<string, unknown> }[] }
}

/**
 * Datadog RUM의 "Aggregate RUM events" API로 세션 수를 센다.
 * 앱에서 `datadogRum.init({ version: release })`로 릴리스 ID를 넘겨야 카나리가 따로 세어진다.
 *
 * - 표본 = `@type:session` 수, 오류 = 그중 `@session.error.count:>0`인 세션 수
 * - 전체 = 버전 조건 없이 같은 조회. 개발 환경이 섞이지 않게 `extraQuery: 'env:production'`을 주는 것이 좋다.
 *
 * 문서로 확인한 것: 엔드포인트, 요청·응답 형식, `@session.error.count`.
 * 확인하지 못한 것: 브라우저 RUM의 버전 검색어(`version:`). 그래서 설정으로 바꿀 수 있다. 실제 계정에서 돌려 보지 않았다.
 */
export class DatadogRumMetricProvider implements MetricProvider {
  constructor(
    private readonly opts: DatadogOptions,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private query(release: string | undefined, extra: string): string {
    return [
      `@application.id:${this.opts.applicationId}`,
      release !== undefined ? this.opts.versionQuery.split('{release}').join(release) : '',
      extra,
      this.opts.extraQuery ?? '',
    ]
      .filter(Boolean)
      .join(' ')
  }

  private async count(release: string | undefined, extra: string, since: Date, until: Date): Promise<number> {
    const res = await this.fetchImpl(`https://api.${this.opts.site}/api/v2/rum/analytics/aggregate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'DD-API-KEY': this.opts.apiKey, 'DD-APPLICATION-KEY': this.opts.appKey },
      body: JSON.stringify({
        compute: [{ aggregation: 'count', type: 'total' }],
        filter: { query: this.query(release, extra), from: since.toISOString(), to: until.toISOString() },
      }),
      signal: AbortSignal.timeout(METRICS_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`Datadog ${res.status} ${res.statusText}`)
    const value = ((await res.json()) as AggregateResponse).data?.buckets?.[0]?.computes?.c0
    if (value === undefined) return 0 // 맞는 이벤트가 없으면 버킷이 비어 온다
    if (typeof value !== 'number') throw new Error('Datadog 응답의 count 형식이 예상과 다르다')
    return value
  }

  async getStats(input: { release?: string; since: Date; until: Date }): Promise<Stats> {
    const { release, since, until } = input
    const [samples, errored] = await Promise.all([
      this.count(release, '@type:session', since, until),
      this.count(release, '@type:session @session.error.count:>0', since, until),
    ])
    return { samples, errored }
  }
}
