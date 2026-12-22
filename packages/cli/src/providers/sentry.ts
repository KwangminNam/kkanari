import type { Stats } from '../core/guard.js'
import type { MetricProvider } from '../ports/index.js'
import { METRICS_TIMEOUT_MS } from './http.js'

export interface SentryOptions {
  org: string
  project: string
  token: string
  host: string
  environment?: string
}

/**
 * Sentry Release Health(세션)로 오류율을 본다.
 * 앱에서 `Sentry.init({ release })`에 @kkanari/runtime의 release를 넣어야 카나리가 따로 세어진다.
 *
 * - 표본 = 세션 수, 오류 = healthy가 아닌 세션(errored, crashed, abnormal)
 * - 전체 = release 조건 없이 같은 조회. 사내 빌드가 release를 보내지 않아도 들어간다.
 *   개발 환경이 섞이지 않게 `environment`를 주는 것이 좋다.
 *
 * 주의: 실제 Sentry API에 대고 검증하지 않았다. 응답 형식이 다르면 여기만 고치면 된다.
 */
export class SentryMetricProvider implements MetricProvider {
  constructor(
    private readonly opts: SentryOptions,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async get(path: string, params: Record<string, string>): Promise<unknown> {
    const url = new URL(path, this.opts.host.replace(/\/$/, '') + '/')
    for (const [k, v] of Object.entries(params)) url.searchParams.append(k, v)
    const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.opts.token}` }, signal: AbortSignal.timeout(METRICS_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`Sentry ${res.status} ${res.statusText} (${url.pathname})`)
    return res.json()
  }

  async getStats(input: { release?: string; since: Date; until: Date }): Promise<Stats> {
    const { org, environment } = this.opts
    const sessions = (await this.get(`api/0/organizations/${org}/sessions/`, {
      start: input.since.toISOString(),
      end: input.until.toISOString(),
      ...(environment ? { environment } : {}),
      field: 'sum(session)',
      groupBy: 'session.status',
      ...(input.release !== undefined ? { query: `release:"${input.release}"` } : {}),
      project: await this.projectId(),
      interval: '1d',
    })) as { groups?: { by?: Record<string, string>; totals?: Record<string, number> }[] }
    if (!Array.isArray(sessions.groups)) throw new Error('Sentry 세션 응답의 형식이 예상과 다르다 (groups가 없다)')

    let samples = 0
    let errored = 0
    for (const group of sessions.groups) {
      const count = group.totals?.['sum(session)'] ?? 0
      samples += count
      if (group.by?.['session.status'] !== 'healthy') errored += count
    }
    return { samples, errored }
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
