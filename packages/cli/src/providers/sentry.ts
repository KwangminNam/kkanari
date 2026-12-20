import type { ReleaseStats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'

export interface SentryOptions {
  org: string
  project: string
  token: string
  host: string
  environment?: string
}

/**
 * Sentry Release Health(세션)로 릴리스별 오류율을 본다.
 * 앱에서 `Sentry.init({ release })`에 @kkanari/runtime의 release를 넣어야 릴리스별로 갈린다.
 *
 * - 표본 = 세션 수, 오류 = healthy가 아닌 세션(errored, crashed, abnormal)
 * - 오류 종류 = 그 릴리스에서 발생한 이슈 ID
 *
 * 주의: 실제 Sentry API에 대고 검증하지 않았다. 응답 형식이 다르면 여기만 고치면 된다.
 */
export class SentryMetricProvider implements MetricProvider {
  constructor(
    private readonly opts: SentryOptions,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async get(path: string, params: Record<string, string | string[]>): Promise<unknown> {
    const url = new URL(path, this.opts.host.replace(/\/$/, '') + '/')
    for (const [k, v] of Object.entries(params)) {
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, item)
    }
    const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.opts.token}` } })
    if (!res.ok) throw new Error(`Sentry ${res.status} ${res.statusText} (${url.pathname})`)
    return res.json()
  }

  async getStats(input: { release: string; since: Date; until: Date }): Promise<ReleaseStats> {
    const { org, project, environment } = this.opts
    const range = { start: input.since.toISOString(), end: input.until.toISOString() }
    const env: Record<string, string> = environment ? { environment } : {}

    const sessions = (await this.get(`api/0/organizations/${org}/sessions/`, {
      ...range,
      ...env,
      field: 'sum(session)',
      groupBy: 'session.status',
      query: `release:"${input.release}"`,
      project: await this.projectId(),
      interval: '1d',
    })) as { groups?: { by?: Record<string, string>; totals?: Record<string, number> }[] }

    let samples = 0
    let errored = 0
    for (const group of sessions.groups ?? []) {
      const count = group.totals?.['sum(session)'] ?? 0
      samples += count
      if (group.by?.['session.status'] !== 'healthy') errored += count
    }

    const issues = (await this.get(`api/0/projects/${org}/${project}/issues/`, {
      ...range,
      ...env,
      query: `release:"${input.release}"`,
      limit: '100',
    })) as { id?: string }[]

    return { samples, errored, issueIds: (Array.isArray(issues) ? issues : []).map((i) => String(i.id)) }
  }

  private cachedProjectId: string | undefined
  /** 세션 API는 프로젝트를 숫자 ID로 받는다 */
  private async projectId(): Promise<string> {
    if (!this.cachedProjectId) {
      const p = (await this.get(`api/0/projects/${this.opts.org}/${this.opts.project}/`, {})) as { id?: string }
      if (!p.id) throw new Error(`Sentry 프로젝트 ${this.opts.project}를 찾지 못했다`)
      this.cachedProjectId = String(p.id)
    }
    return this.cachedProjectId
  }
}
