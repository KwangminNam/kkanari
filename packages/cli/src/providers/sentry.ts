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
 * - 전체 = release 조건 없이 같은 조회. 사내 빌드도 release를 넣어야 한다 (아래).
 *   개발 환경이 섞이지 않게 `environment`를 주는 것이 좋다.
 *
 * 실제 Sentry에서 확인한 것 (2026-12-23, 브라우저 SDK 8):
 * - 응답 형식과 release, environment 조건이 맞다. 상태는 healthy, errored, crashed, abnormal, unhandled로 온다.
 * - Sentry는 start와 end를 조회 간격(interval) 단위로 바깥쪽으로 넓힌다. 1d로 물으면 10분 구간이 그날 전체가 된다.
 *   그래서 간격을 구간에 맞춰 잘게 잡는다. 1m이면 양끝이 1분 안쪽으로만 넓어진다.
 * - 구간 ÷ 간격이 너무 크면 400을 준다 (865개는 되고 1440개는 안 됐다).
 * - release가 없는 빌드는 SDK가 세션을 보내지 않는다. 사내 배포도 release를 넣어야 "전체"에 들어간다.
 * - 처리한 오류가 errored로 반영되기까지 1~2분 걸렸다.
 * - environment를 파라미터로 주면 오류 이벤트가 없던 환경에서 404가 난다. 검색어(environment:"…")로 주면 된다.
 * - 토큰(Bearer) 인증은 Personal Token의 org:read, project:read로 된다.
 */
const INTERVALS: [string, number][] = [
  ['1m', 60_000],
  ['5m', 5 * 60_000],
  ['15m', 15 * 60_000],
  ['1h', 3_600_000],
  ['1d', 86_400_000],
]
/** 한 번에 받는 칸 수의 상한. Sentry의 한도보다 넉넉히 작게 잡는다 */
const MAX_BUCKETS = 700

export function sentryInterval(rangeMs: number): string {
  for (const [name, ms] of INTERVALS) if (rangeMs / ms <= MAX_BUCKETS) return name
  return '1d'
}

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
    const quote = (v: string): string => `"${v.replace(/["\\]/g, '\\$&')}"`
    // 환경은 검색어에 넣는다. environment 파라미터로 주면 Sentry가 "환경 목록"에서 찾는데,
    // 이 목록은 오류 이벤트가 와야 생긴다. 세션만 있는 환경은 404(Unknown environments)가 된다
    const query = [environment ? `environment:${quote(environment)}` : '', input.release !== undefined ? `release:${quote(input.release)}` : ''].filter(Boolean).join(' ')
    const sessions = (await this.get(`api/0/organizations/${org}/sessions/`, {
      start: input.since.toISOString(),
      end: input.until.toISOString(),
      field: 'sum(session)',
      groupBy: 'session.status',
      ...(query ? { query } : {}),
      project: await this.projectId(),
      interval: sentryInterval(input.until.getTime() - input.since.getTime()),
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
