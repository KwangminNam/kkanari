import { GetMetricDataCommand } from '@aws-sdk/client-cloudwatch'
import { describe, expect, it } from 'vitest'
import { validateConfig } from '../src/core/config.js'
import { CloudWatchMetricProvider } from '../src/providers/cloudwatch.js'
import { DatadogRumMetricProvider } from '../src/providers/datadog.js'
import { HttpMetricProvider } from '../src/providers/http.js'
import { SentryMetricProvider } from '../src/providers/sentry.js'
import { SlackNotifier, WebhookNotifier, describeEvent } from '../src/providers/notify.js'
import { baseConfig } from './helpers.js'

const since = new Date('2026-12-20T01:00:00Z')
const until = new Date('2026-12-20T01:30:00Z')
const window = { release: 'c3d4e5f', since, until }

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('설정: 지표 공급자', () => {
  const guardWith = (provider: unknown, rules: unknown[] = [{ metric: 'errorRate', max: 0.05 }]) =>
    validateConfig({ ...baseConfig, guard: { provider, rules } })

  it('Datadog RUM 기본값', () => {
    const r = guardWith({ type: 'datadog-rum', applicationId: 'app-1' })
    expect(r.ok && r.config.guard?.provider).toEqual({
      type: 'datadog-rum',
      applicationId: 'app-1',
      site: 'datadoghq.com',
      apiKeyEnv: 'DD_API_KEY',
      appKeyEnv: 'DD_APP_KEY',
      versionQuery: 'version:{release}',
      issueFacet: '@issue.id',
    })
  })
  it('Datadog: 키를 설정 파일에 적으면 거부하고, 버전 검색어에는 {release}가 있어야 한다', () => {
    const r = guardWith({ type: 'datadog-rum', applicationId: 'a', apiKey: 'abc', versionQuery: 'version:1' })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      const paths = Object.fromEntries(r.errors.map((e) => [e.path, e.message]))
      expect(paths['guard.provider.apiKey']).toContain('자격증명')
      expect(paths['guard.provider.versionQuery']).toContain('{release}')
    }
  })
  it('CloudWatch 기본값과 newIssues 규칙 거부', () => {
    const ok = guardWith({ type: 'cloudwatch', namespace: 'Shop', samplesMetric: 'Sessions', errorsMetric: 'ErrorSessions' })
    expect(ok.ok && ok.config.guard?.provider).toMatchObject({ releaseDimension: 'Release', dimensions: {}, errorsAre: 'sessions' })
    const bad = guardWith({ type: 'cloudwatch', namespace: 'Shop', samplesMetric: 'S', errorsMetric: 'E' }, [{ metric: 'newIssues', max: 0 }])
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors[0]?.message).toContain('newIssues')
  })
  it('HTTP: 주소 형식, 헤더 값은 환경변수 이름', () => {
    expect(guardWith({ type: 'http', url: 'ftp://x' }).ok).toBe(false)
    const r = guardWith({ type: 'http', url: 'https://metrics.internal/kkanari', headersEnv: { Authorization: 'METRICS_TOKEN' } })
    expect(r.ok && r.config.guard?.provider).toEqual({
      type: 'http',
      url: 'https://metrics.internal/kkanari',
      headersEnv: { Authorization: 'METRICS_TOKEN' },
    })
  })
  it('모르는 공급자 종류', () => {
    const r = guardWith({ type: 'newrelic' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0]?.message).toContain('datadog-rum')
  })
})

describe('Datadog RUM 공급자', () => {
  function fake(counts: { sessions: number; errored: number; issues: (string | null)[] }) {
    const calls: { url: string; headers: Record<string, string>; body: any }[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      calls.push({ url, headers: init.headers as Record<string, string>, body })
      if (body.group_by) {
        return json({ data: { buckets: counts.issues.map((id) => ({ by: { '@issue.id': id }, computes: { c0: 3 } })) } })
      }
      const n = body.filter.query.includes('@session.error.count:>0') ? counts.errored : counts.sessions
      return json({ data: { buckets: n === 0 ? [] : [{ by: {}, computes: { c0: n } }] } })
    }) as unknown as typeof fetch
    const provider = new DatadogRumMetricProvider(
      { applicationId: 'app-1', site: 'datadoghq.eu', apiKey: 'K', appKey: 'A', versionQuery: 'version:{release}', issueFacet: '@issue.id', extraQuery: 'env:prod' },
      fetchImpl,
    )
    return { provider, calls }
  }

  it('세션 수, 오류 세션 수, 오류 종류를 모은다', async () => {
    const { provider, calls } = fake({ sessions: 4812, errored: 10, issues: ['i-1', 'i-2', null] })
    expect(await provider.getStats(window)).toEqual({ samples: 4812, errored: 10, issueIds: ['i-1', 'i-2'] })
    expect(calls).toHaveLength(3)
    for (const c of calls) {
      expect(c.url).toBe('https://api.datadoghq.eu/api/v2/rum/analytics/aggregate')
      expect(c.headers).toMatchObject({ 'DD-API-KEY': 'K', 'DD-APPLICATION-KEY': 'A' })
      expect(c.body.filter).toMatchObject({ from: since.toISOString(), to: until.toISOString() })
      expect(c.body.filter.query).toContain('@application.id:app-1')
      expect(c.body.filter.query).toContain('version:c3d4e5f')
      expect(c.body.filter.query).toContain('env:prod')
    }
    expect(calls.map((c) => c.body.filter.query.split(' ').filter((t: string) => t.startsWith('@type') || t.startsWith('@session')))).toEqual([
      ['@type:session'],
      ['@type:session', '@session.error.count:>0'],
      ['@type:error'],
    ])
  })
  it('맞는 이벤트가 없으면 0', async () => {
    const { provider } = fake({ sessions: 0, errored: 0, issues: [] })
    expect(await provider.getStats(window)).toEqual({ samples: 0, errored: 0, issueIds: [] })
  })
  it('HTTP 오류는 던진다 (판정 보류로 이어진다)', async () => {
    const provider = new DatadogRumMetricProvider(
      { applicationId: 'a', site: 'datadoghq.com', apiKey: 'K', appKey: 'A', versionQuery: 'version:{release}', issueFacet: '@issue.id' },
      (async () => json({ errors: ['Forbidden'] }, 403)) as unknown as typeof fetch,
    )
    await expect(provider.getStats(window)).rejects.toThrow('Datadog 403')
  })
})

describe('CloudWatch 공급자', () => {
  function fake(pages: { samples: number[]; errors: number[] }[]) {
    const inputs: any[] = []
    let i = 0
    const client = {
      send: async (cmd: GetMetricDataCommand) => {
        inputs.push(cmd.input)
        const page = pages[i]!
        i++
        return {
          MetricDataResults: [
            { Id: 'samples', Values: page.samples },
            { Id: 'errors', Values: page.errors },
          ],
          NextToken: i < pages.length ? `t${i}` : undefined,
        }
      },
    }
    return { client, inputs }
  }
  const opts = { namespace: 'Shop/Web', samplesMetric: 'Sessions', errorsMetric: 'ErrorSessions', releaseDimension: 'Release', dimensions: { Environment: 'production' }, errorsAre: 'sessions' as const }

  it('릴리스 차원으로 거르고, 여러 쪽에 걸친 값을 합산한다', async () => {
    const { client, inputs } = fake([
      { samples: [100, 200], errors: [1] },
      { samples: [50], errors: [2, 1] },
    ])
    expect(await new CloudWatchMetricProvider(opts, client as never).getStats(window)).toEqual({ samples: 350, errored: 4, issueIds: [] })
    expect(inputs).toHaveLength(2)
    expect(inputs[1].NextToken).toBe('t1')
    const q = inputs[0].MetricDataQueries[0].MetricStat
    expect(q.Metric).toEqual({
      Namespace: 'Shop/Web',
      MetricName: 'Sessions',
      Dimensions: [
        { Name: 'Release', Value: 'c3d4e5f' },
        { Name: 'Environment', Value: 'production' },
      ],
    })
    expect(q.Stat).toBe('Sum')
    expect(q.Period % 60).toBe(0)
    expect(q.Period).toBeGreaterThanOrEqual(30 * 60) // 구간 전체를 한 칸으로
  })
  it("errorsAre: 'events'면 오류 횟수를 표본 수 안으로 자른다", async () => {
    const { client } = fake([{ samples: [10], errors: [25] }])
    const p = new CloudWatchMetricProvider({ ...opts, errorsAre: 'events' }, client as never)
    expect(await p.getStats(window)).toMatchObject({ samples: 10, errored: 10 })
  })
})

describe('HTTP 공급자', () => {
  it('릴리스와 구간을 쿼리로 보내고 헤더를 붙인다', async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), headers: init.headers as Record<string, string> }
      return json({ samples: 500, errored: 3, issueIds: ['x', 7] })
    }) as unknown as typeof fetch
    const p = new HttpMetricProvider('https://metrics.internal/kkanari?app=shop', { Authorization: 'Bearer t' }, fetchImpl)
    expect(await p.getStats(window)).toEqual({ samples: 500, errored: 3, issueIds: ['x', '7'] })
    const url = new URL(seen!.url)
    expect(Object.fromEntries(url.searchParams)).toEqual({ app: 'shop', release: 'c3d4e5f', since: since.toISOString(), until: until.toISOString() })
    expect(seen!.headers).toMatchObject({ Authorization: 'Bearer t' })
  })
  it('형식이 틀리거나 실패하면 던진다', async () => {
    const bad = new HttpMetricProvider('https://m', {}, (async () => json({ samples: '1' })) as unknown as typeof fetch)
    await expect(bad.getStats(window)).rejects.toThrow('samples')
    const down = new HttpMetricProvider('https://m', {}, (async () => json({}, 502)) as unknown as typeof fetch)
    await expect(down.getStats(window)).rejects.toThrow('502')
  })
})

describe('알림기 (외부 검토 7번)', () => {
  const info = { app: 'shop', actor: 'tick' }
  function recorder(status = 200) {
    const calls: { url: string; init: RequestInit }[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response('ok', { status })
    }) as unknown as typeof fetch
    return { calls, fetchImpl }
  }

  it('Slack: Incoming Webhook 형식으로 POST하고, 급한 알림은 경고 표시를 붙인다', async () => {
    const { calls, fetchImpl } = recorder()
    const slack = new SlackNotifier('https://hooks.slack.com/services/T/B/x', fetchImpl)
    await slack.send({ type: 'rolled-back', release: 'c3d4e5f', reason: '오류율 2.1%', auto: true }, info)
    await slack.send({ type: 'deployed', release: 'c3d4e5f', weight: 5, stable: 'a1b2c3d' }, info)
    expect(calls[0]!.url).toBe('https://hooks.slack.com/services/T/B/x')
    expect(calls[0]!.init.method).toBe('POST')
    expect(calls[0]!.init.headers).toMatchObject({ 'content-type': 'application/json' })
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ text: ':warning: *[shop]* c3d4e5f 자동 롤백. 오류율 2.1% — tick' })
    expect(JSON.parse(String(calls[1]!.init.body)).text).toMatch(/^:rocket: /)
  })
  it('Slack: 실패 응답이면 던진다', async () => {
    const slack = new SlackNotifier('https://hooks.slack.com/x', recorder(404).fetchImpl)
    await expect(slack.send({ type: 'test' }, info)).rejects.toThrow('Slack 404')
  })
  it('webhook: 이벤트를 JSON 그대로 보낸다', async () => {
    const { calls, fetchImpl } = recorder()
    await new WebhookNotifier('https://hooks.internal/kkanari', fetchImpl).send({ type: 'promoted', release: 'c3d4e5f', previous: 'a1b2c3d' }, info)
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body).toMatchObject({ app: 'shop', actor: 'tick', event: { type: 'promoted', release: 'c3d4e5f' }, text: 'c3d4e5f가 stable이 됐다 (이전 a1b2c3d)' })
    expect(typeof body.at).toBe('string')
    await expect(new WebhookNotifier('https://x', recorder(500).fetchImpl).send({ type: 'test' }, info)).rejects.toThrow('webhook 500')
  })
  it('시험·미배포 커밋 알림 문구', () => {
    expect(describeEvent({ type: 'test' })).toContain('동작한다')
    expect(describeEvent({ type: 'undeployed-commit', commit: 'e5f6a7b', stable: 'c3d4e5f' })).toContain('e5f6a7b는 아직 배포되지 않았다')
  })
})

describe('Sentry 공급자 (외부 검토 18번: 테스트가 없었다)', () => {
  const opts = { org: 'acme', project: 'shop', token: 'T', host: 'https://sentry.io' }
  function fake(o: { sessions?: unknown; pages?: unknown[][]; projectStatus?: number; extraLink?: boolean } = {}) {
    const urls: URL[] = []
    const fetchImpl = (async (input: URL | string, init: RequestInit) => {
      const url = new URL(String(input))
      urls.push(url)
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer T')
      if (url.pathname === '/api/0/projects/acme/shop/') return o.projectStatus ? json({}, o.projectStatus) : json({ id: '42' })
      if (url.pathname === '/api/0/organizations/acme/sessions/') {
        return json(o.sessions ?? { groups: [{ by: { 'session.status': 'healthy' }, totals: { 'sum(session)': 990 } }, { by: { 'session.status': 'errored' }, totals: { 'sum(session)': 8 } }, { by: { 'session.status': 'crashed' }, totals: { 'sum(session)': 2 } }] })
      }
      if (url.pathname === '/api/0/projects/acme/shop/issues/') {
        const pages = o.pages ?? [[{ id: 'i1' }, { id: 'i2' }]]
        const n = Number(url.searchParams.get('cursor') ?? 0)
        const hasNext = n + 1 < pages.length || (o.extraLink === true && n + 1 === pages.length)
        const link = `<https://sentry.io/api/0/projects/acme/shop/issues/?cursor=${n + 1}>; rel="next"; results="${hasNext}"; cursor="${n + 1}"`
        return new Response(JSON.stringify(pages[n] ?? []), { status: 200, headers: { 'content-type': 'application/json', link } })
      }
      return json({}, 404)
    }) as unknown as typeof fetch
    return { provider: new SentryMetricProvider(opts, fetchImpl), urls }
  }

  it('세션을 상태별로 합산하고(정상이 아닌 세션 = 오류), 이슈를 모은다', async () => {
    const { provider, urls } = fake()
    expect(await provider.getStats(window)).toEqual({ samples: 1000, errored: 10, issueIds: ['i1', 'i2'] })
    const sessions = urls.find((u) => u.pathname.endsWith('/sessions/'))!
    expect(Object.fromEntries(sessions.searchParams)).toMatchObject({
      query: 'release:"c3d4e5f"',
      project: '42',
      field: 'sum(session)',
      groupBy: 'session.status',
      start: since.toISOString(),
      end: until.toISOString(),
    })
    expect(urls.find((u) => u.pathname.endsWith('/issues/'))!.searchParams.get('query')).toBe('release:"c3d4e5f"')
  })
  it('이슈는 쪽을 넘기며 읽고, 10쪽을 넘으면 잘렸다고 표시한다', async () => {
    const pages = Array.from({ length: 3 }, (_, p) => Array.from({ length: 2 }, (_, i) => ({ id: `p${p}-${i}` })))
    expect((await fake({ pages }).provider.getStats(window)).issueIds).toHaveLength(6)
    const many = Array.from({ length: 10 }, (_, p) => [{ id: `p${p}` }])
    expect(await fake({ pages: many, extraLink: true }).provider.getStats(window)).toMatchObject({ issuesTruncated: true })
    expect((await fake({ pages: many }).provider.getStats(window)).issuesTruncated).toBeUndefined()
  })
  it('세션이 없으면 0 (doctor와 표본 부족 알림이 이것을 잡는다), 프로젝트를 못 찾으면 던진다', async () => {
    expect(await fake({ sessions: {} }).provider.getStats(window)).toMatchObject({ samples: 0, errored: 0 })
    await expect(fake({ projectStatus: 403 }).provider.getStats(window)).rejects.toThrow('Sentry 403')
  })
})
