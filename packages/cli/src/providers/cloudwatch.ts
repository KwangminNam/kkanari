import { CloudWatchClient, GetMetricDataCommand, type Dimension } from '@aws-sdk/client-cloudwatch'
import { limits } from '../aws/limits.js'
import { explaining } from '../aws/errors.js'
import type { Stats } from '../core/guard.js'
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
 * CloudWatch 지표에서 표본·오류 수를 합산한다.
 *
 * 앱이 같은 지표를 **두 벌** 남겨야 한다. CloudWatch는 "이 차원을 뺀 나머지"를 조회할 수 없다.
 * - 릴리스 차원(기본 `Release`)이 붙은 것: 카나리의 수
 * - 릴리스 차원이 없는 것(고정 차원 `dimensions`만): 전체의 수. 사내 빌드도 이것은 남겨야 한다
 *
 * 전체 지표가 없으면 전체가 0으로 나오고, 판정은 "전체가 카나리보다 적다"로 보류된다(롤백하지 않는다).
 */
export class CloudWatchMetricProvider implements MetricProvider {
  constructor(
    private readonly opts: CloudWatchOptions,
    private readonly client: Send,
  ) {}

  async getStats(input: { release?: string; since: Date; until: Date }): Promise<Stats> {
    const dims: Dimension[] = [
      ...(input.release !== undefined ? [{ Name: this.opts.releaseDimension, Value: input.release }] : []),
      ...Object.entries(this.opts.dimensions).map(([Name, Value]) => ({ Name, Value })),
    ]
    const span = Math.max(60, Math.ceil((input.until.getTime() - input.since.getTime()) / 1000))
    // 구간 전체를 한 칸으로 합산한다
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
    return { samples, errored }
  }
}

export function createCloudWatchProvider(opts: CloudWatchOptions, region: string): CloudWatchMetricProvider {
  return new CloudWatchMetricProvider(opts, explaining(new CloudWatchClient({ region, requestHandler: limits(10_000, 3_000) }), () => ({ doing: 'CloudWatch 지표를 읽다가' })))
}
