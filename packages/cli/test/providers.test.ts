import type { GetMetricDataCommand } from '@aws-sdk/client-cloudwatch'
import { describe, expect, it } from 'vitest'
import { validateConfig } from '../src/core/config.js'
import { CloudWatchMetricProvider } from '../src/providers/cloudwatch.js'
import { DatadogRumMetricProvider } from '../src/providers/datadog.js'
import { HttpMetricProvider } from '../src/providers/http.js'
import { createMetrics } from '../src/providers/index.js'
import { SentryMetricProvider } from '../src/providers/sentry.js'
import { baseConfig } from './helpers.js'

const since = new Date('2027-01-15T02:00:00Z')
const until = new Date('2027-01-15T03:00:00Z')
const canary = { release: 'c3d4e5f', since, until }
const total = { since, until }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('HTTP 공급자', () => {
  const make = (answer: () => Response) => {
    const urls: URL[] = []
    const headers: Record<string, string>[] = []
    const p = new HttpMetricProvider('https://metrics.internal/kkanari?app=shop', { Authorization: 'Bearer t' }, (async (url: URL, init: RequestInit) => {
      urls.push(new URL(String(url)))
      headers.push(init.headers as Record<string, string>)
      expect(init.signal).toBeInstanceOf(AbortSignal)
      return answer()
    }) as unknown as typeof fetch)
    return { p, urls, headers }
  }
  it('P-01 카나리는 release를 붙이고, 전체는 release 없이 부른다', async () => {
    const { p, urls, headers } = make(() => json({ samples: 500, errored: 3 }))
    expect(await p.getStats(canary)).toEqual({ samples: 500, errored: 3 })
    await p.getStats(total)
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ app: 'shop', release: 'c3d4e5f', since: since.toISOString(), until: until.toISOString() })
    expect(urls[1]!.searchParams.has('release')).toBe(false)
    expect(headers[0]).toMatchObject({ Authorization: 'Bearer t' })
  })
  it('P-02 형식이 틀리거나 실패하면 던진다 (0으로 읽지 않는다)', async () => {
    await expect(make(() => json({ samples: '1' })).p.getStats(canary)).rejects.toThrow('samples')
    await expect(make(() => json({}, 502)).p.getStats(canary)).rejects.toThrow('502')
  })
})

describe('CloudWatch 공급자', () => {
  function fake(pages: { samples: number[]; errors: number[] }[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inputs: any[] = []
    let i = 0
    const client = {
      send: async (cmd: GetMetricDataCommand) => {
        inputs.push(cmd.input)
        const page = pages[i % pages.length]!
        i++
        return { MetricDataResults: [{ Id: 'samples', Values: page.samples }, { Id: 'errors', Values: page.errors }], NextToken: i < pages.length ? `t${i}` : undefined }
      },
    }
    return { client, inputs }
  }
  const opts = { namespace: 'Shop/Web', samplesMetric: 'Sessions', errorsMetric: 'ErrorSessions', releaseDimension: 'Release', dimensions: { Environment: 'production' }, errorsAre: 'sessions' as const }

  it('P-10 카나리는 릴리스 차원으로 거르고 여러 쪽의 값을 합산한다', async () => {
    const { client, inputs } = fake([{ samples: [100, 200], errors: [1] }, { samples: [50], errors: [2, 1] }])
    expect(await new CloudWatchMetricProvider(opts, client as never).getStats(canary)).toEqual({ samples: 350, errored: 4 })
    expect(inputs[1].NextToken).toBe('t1')
    const q = inputs[0].MetricDataQueries[0].MetricStat
    expect(q.Metric.Dimensions).toEqual([{ Name: 'Release', Value: 'c3d4e5f' }, { Name: 'Environment', Value: 'production' }])
    expect(q.Stat).toBe('Sum')
    expect(q.Period).toBeGreaterThanOrEqual(3600)
  })
  it('P-11 전체는 릴리스 차원 없이 고정 차원만으로 조회한다', async () => {
    const { client, inputs } = fake([{ samples: [900], errors: [9] }])
    expect(await new CloudWatchMetricProvider(opts, client as never).getStats(total)).toEqual({ samples: 900, errored: 9 })
    expect(inputs[0].MetricDataQueries[0].MetricStat.Metric.Dimensions).toEqual([{ Name: 'Environment', Value: 'production' }])
  })
  it("P-12 errorsAre: 'events'면 오류 횟수를 표본 수 안으로 자른다", async () => {
    const { client } = fake([{ samples: [10], errors: [25] }])
    expect(await new CloudWatchMetricProvider({ ...opts, errorsAre: 'events' }, client as never).getStats(canary)).toEqual({ samples: 10, errored: 10 })
  })
})

describe('Datadog RUM 공급자', () => {
  function fake(counts: { sessions: number; errored: number }, status = 200) {
    const queries: string[] = []
    const p = new DatadogRumMetricProvider(
      { applicationId: 'app-1', site: 'datadoghq.eu', apiKey: 'K', appKey: 'A', versionQuery: 'version:{release}', extraQuery: 'env:prod' },
      (async (url: string, init: RequestInit) => {
        expect(url).toBe('https://api.datadoghq.eu/api/v2/rum/analytics/aggregate')
        expect(init.headers).toMatchObject({ 'DD-API-KEY': 'K', 'DD-APPLICATION-KEY': 'A' })
        if (status !== 200) return json({ errors: ['Forbidden'] }, status)
        const body = JSON.parse(String(init.body)) as { filter: { query: string; from: string } }
        expect(body.filter.from).toBe(since.toISOString())
        queries.push(body.filter.query)
        const n = body.filter.query.includes('@session.error.count:>0') ? counts.errored : counts.sessions
        return json({ data: { buckets: n === 0 ? [] : [{ computes: { c0: n } }] } })
      }) as unknown as typeof fetch,
    )
    return { p, queries }
  }
  it('P-20 카나리는 버전 조건을 붙이고, 전체는 뺀다. 고정 조건은 둘 다 붙는다', async () => {
    const { p, queries } = fake({ sessions: 4812, errored: 10 })
    expect(await p.getStats(canary)).toEqual({ samples: 4812, errored: 10 })
    expect(queries.every((q) => q.includes('version:c3d4e5f') && q.includes('env:prod') && q.includes('@application.id:app-1'))).toBe(true)
    queries.length = 0
    await p.getStats(total)
    expect(queries).toHaveLength(2)
    expect(queries.every((q) => !q.includes('version:') && q.includes('env:prod'))).toBe(true)
  })
  it('P-21 맞는 이벤트가 없으면 0, HTTP 오류는 던진다', async () => {
    expect(await fake({ sessions: 0, errored: 0 }).p.getStats(canary)).toEqual({ samples: 0, errored: 0 })
    await expect(fake({ sessions: 1, errored: 0 }, 403).p.getStats(canary)).rejects.toThrow('Datadog 403')
  })
})

describe('Sentry 공급자', () => {
  function fake(o: { sessions?: unknown; projectStatus?: number } = {}) {
    const urls: URL[] = []
    const p = new SentryMetricProvider({ org: 'acme', project: 'shop', token: 'T', host: 'https://sentry.io', environment: 'production' }, (async (input: URL | string, init: RequestInit) => {
      const url = new URL(String(input))
      urls.push(url)
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer T')
      if (url.pathname === '/api/0/projects/acme/shop/') return o.projectStatus ? json({}, o.projectStatus) : json({ id: '42' })
      return json(
        o.sessions ?? {
          groups: [
            { by: { 'session.status': 'healthy' }, totals: { 'sum(session)': 990 } },
            { by: { 'session.status': 'errored' }, totals: { 'sum(session)': 8 } },
            { by: { 'session.status': 'crashed' }, totals: { 'sum(session)': 2 } },
          ],
        },
      )
    }) as unknown as typeof fetch)
    return { p, urls }
  }
  it('P-30 세션을 상태별로 합산한다 (정상이 아닌 세션 = 오류). 카나리는 release로 거른다', async () => {
    const { p, urls } = fake()
    expect(await p.getStats(canary)).toEqual({ samples: 1000, errored: 10 })
    const sessions = urls.find((u) => u.pathname.endsWith('/sessions/'))!
    expect(Object.fromEntries(sessions.searchParams)).toMatchObject({ query: 'environment:"production" release:"c3d4e5f"', project: '42', start: since.toISOString(), end: until.toISOString() })
    // environment 파라미터로 주면, 오류 이벤트가 한 번도 없던 환경에서 Sentry가 404를 준다 (실제 Sentry에서 확인)
    expect(sessions.searchParams.has('environment')).toBe(false)
  })
  it('P-31 전체는 release 조건 없이 조회한다', async () => {
    const { p, urls } = fake()
    await p.getStats(total)
    const sessions = urls.find((u) => u.pathname.endsWith('/sessions/'))!
    expect(sessions.searchParams.get('query')).toBe('environment:"production"')
    expect(sessions.searchParams.has('environment')).toBe(false)
  })
  it('P-33 조회 간격은 구간이 작을수록 잘게 잡는다. 1d로 물으면 Sentry가 구간을 하루 단위로 넓힌다 (실제 Sentry에서 확인)', async () => {
    const until = new Date('2026-12-23T11:50:30Z')
    const interval = async (ms: number) => {
      const { p, urls } = fake()
      await p.getStats({ release: 'r', since: new Date(until.getTime() - ms), until })
      return urls.find((u) => u.pathname.endsWith('/sessions/'))!.searchParams.get('interval')
    }
    const m = 60_000
    const h = 60 * m
    expect(await interval(10 * m)).toBe('1m')
    expect(await interval(11 * h)).toBe('1m')
    expect(await interval(48 * h)).toBe('5m')
    expect(await interval(5 * 24 * h)).toBe('15m')
    expect(await interval(20 * 24 * h)).toBe('1h')
    expect(await interval(60 * 24 * h)).toBe('1d')
  })
  it('P-32 세션이 없으면 0, 응답 모양이 다르거나 프로젝트를 못 찾으면 던진다', async () => {
    expect(await fake({ sessions: { groups: [] } }).p.getStats(canary)).toEqual({ samples: 0, errored: 0 })
    await expect(fake({ sessions: {} }).p.getStats(canary)).rejects.toThrow('형식')
    await expect(fake({ projectStatus: 403 }).p.getStats(canary)).rejects.toThrow('Sentry 403')
  })
})

describe('공급자 만들기', () => {
  const opts = { region: 'ap-northeast-2', env: {} as Record<string, string | undefined> }
  it('P-40 비밀값은 환경변수에서만 읽고, 없으면 어느 변수인지 말하며 던진다', async () => {
    await expect(createMetrics({ type: 'sentry', org: 'a', project: 'b' }, opts)).rejects.toThrow('SENTRY_AUTH_TOKEN')
    await expect(createMetrics({ type: 'datadog-rum', applicationId: 'a', apiKeyEnv: 'MY_DD' }, opts)).rejects.toThrow('MY_DD')
    await expect(createMetrics({ type: 'http', url: 'https://m', headersEnv: { Authorization: 'METRICS_TOKEN' } }, opts)).rejects.toThrow('METRICS_TOKEN')
    expect(await createMetrics({ type: 'sentry', org: 'a', project: 'b' }, { ...opts, env: { SENTRY_AUTH_TOKEN: 't' } })).toBeInstanceOf(SentryMetricProvider)
    expect(await createMetrics({ type: 'cloudwatch', namespace: 'n', samplesMetric: 's', errorsMetric: 'e' }, opts)).toBeInstanceOf(CloudWatchMetricProvider)
  })
  it('P-41 설정 파일에 키를 직접 적으면 거절한다', () => {
    const res = validateConfig({ ...baseConfig, guard: { provider: { type: 'datadog-rum', applicationId: 'a', apiKey: 'secret' }, rules: [{ metric: 'errorRate', max: 0.1 }] } } as never)
    expect(res.ok).toBe(false)
  })
})
