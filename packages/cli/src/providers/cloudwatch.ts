import { CloudWatchClient, GetMetricDataCommand, type Dimension } from '@aws-sdk/client-cloudwatch'
import type { ReleaseStats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'

export interface CloudWatchOptions {
  namespace: string
  samplesMetric: string
  errorsMetric: string
  releaseDimension: string
  dimensions: Record<string, string>
  errorsAre: 'sessions' | 'events'
}

type Send = Pick<CloudWatchClient, 'send'>

/**
 * CloudWatch 지표에서 릴리스별 표본·오류 수를 합산한다.
 *
 * 지표에 릴리스 ID 차원(기본 `Release`)이 붙어 있어야 한다. CloudWatch RUM의 기본 지표에는 버전 차원이 없으므로
 * 직접 남긴 지표(PutMetricData, CloudWatch Logs 지표 필터의 차원 등)를 쓴다.
 * 오류 종류(issueIds)는 알 수 없어 비어 있다 — `newIssues` 규칙과는 함께 쓰지 않는다.
 */
export class CloudWatchMetricProvider implements MetricProvider {
  constructor(
    private readonly opts: CloudWatchOptions,
    private readonly client: Send,
  ) {}

  async getStats(input: { release: string; since: Date; until: Date }): Promise<ReleaseStats> {
    const dims: Dimension[] = [
      { Name: this.opts.releaseDimension, Value: input.release },
      ...Object.entries(this.opts.dimensions).map(([Name, Value]) => ({ Name, Value })),
    ]
    const span = Math.max(60, Math.ceil((input.until.getTime() - input.since.getTime()) / 1000))
    // 지표 보존 규칙상 15일이 넘는 구간은 1시간 단위만 남는다. 구간 전체를 한 칸으로 합산한다
    const period = Math.ceil(span / 60) * 60
    const metric = (Id: string, MetricName: string) => ({
      Id,
      MetricStat: { Metric: { Namespace: this.opts.namespace, MetricName, Dimensions: dims }, Period: period, Stat: 'Sum' },
      ReturnData: true,
    })

    const sums: Record<string, number> = { samples: 0, errors: 0 }
    let token: string | undefined
    do {
      const res = await this.client.send(
        new GetMetricDataCommand({
          StartTime: input.since,
          EndTime: input.until,
          MetricDataQueries: [metric('samples', this.opts.samplesMetric), metric('errors', this.opts.errorsMetric)],
          NextToken: token,
        }),
      )
      for (const r of res.MetricDataResults ?? []) {
        if (r.Id && r.Id in sums) sums[r.Id]! += (r.Values ?? []).reduce((a, b) => a + b, 0)
      }
      token = res.NextToken
    } while (token)

    const samples = Math.round(sums.samples!)
    let errored = Math.round(sums.errors!)
    if (this.opts.errorsAre === 'events') errored = Math.min(errored, samples)
    return { samples, errored, issueIds: [] }
  }
}

export function createCloudWatchProvider(opts: CloudWatchOptions, region: string): CloudWatchMetricProvider {
  return new CloudWatchMetricProvider(opts, new CloudWatchClient({ region }))
}
