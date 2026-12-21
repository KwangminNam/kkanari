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
/** 이슈 목록을 읽는 최대 쪽 수 (쪽당 100개) */
const ISSUE_PAGE_LIMIT = 10

export class SentryMetricProvider implements MetricProvider {
  constructor(
    private readonly opts: SentryOptions,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async get(path: string, params: Record<string, string | string[]>): Promise<unknown> {
    return (await this.page(this.url(path, params))).body
  }

  private url(path: string, params: Record<string, string | string[]>): URL {
    const url = new URL(path, this.opts.host.replace(/\/$/, '') + '/')
    for (const [k, v] of Object.entries(params)) {
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, item)
    }
    return url
  }

  /** 응답과 다음 쪽 주소. Sentry는 Link 헤더에 `rel="next"; results="true"`로 다음 쪽을 알린다 */
  private async page(url: URL | string): Promise<{ body: unknown; next: string | null }> {
    const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.opts.token}` } })
    if (!res.ok) throw new Error(`Sentry ${res.status} ${res.statusText} (${new URL(String(url)).pathname})`)
    const link = res.headers.get('link') ?? ''
    const next = link
      .split(',')
      .map((part) => part.trim())
      .find((part) => /rel="next"/.test(part) && /results="true"/.test(part))
    return { body: await res.json(), next: next ? (/<([^>]+)>/.exec(next)?.[1] ?? null) : null }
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

    // 이슈는 쪽을 넘기며 끝까지 읽는다. 상한을 넘으면 잘렸다고 알린다 (잘린 목록으로 "새 오류"를 판정하면 오판한다)
    const issueIds: string[] = []
    let next: string | URL | null = this.url(`api/0/projects/${org}/${project}/issues/`, {
      ...range,
      ...env,
      query: `release:"${input.release}"`,
      limit: '100',
    })
    let pages = 0
    while (next && pages < ISSUE_PAGE_LIMIT) {
      const res = await this.page(next)
      for (const issue of Array.isArray(res.body) ? (res.body as { id?: unknown }[]) : []) {
        if (issue.id !== undefined) issueIds.push(String(issue.id))
      }
      next = res.next
      pages++
    }

    return { samples, errored, issueIds, ...(next ? { issuesTruncated: true } : {}) }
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
