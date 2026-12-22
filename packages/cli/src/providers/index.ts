import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MetricProviderConfig } from '../core/config.js'
import type { MetricProvider } from '../ports/index.js'
import { createCloudWatchProvider } from './cloudwatch.js'
import { DatadogRumMetricProvider } from './datadog.js'
import { HttpMetricProvider } from './http.js'
import { SentryMetricProvider } from './sentry.js'

/**
 * 지표 연결 정보로 공급자를 만든다. 비밀값은 환경변수에서만 읽는다.
 * CLI는 설정 파일의 `guard.provider`를, 스케줄러는 환경변수 `KKANARI_METRICS`의 JSON을 넘긴다.
 * 만들지 못하면(환경변수 없음 등) 던진다. 호출자는 그것을 "지표를 읽지 못했다"로 다룬다.
 */
export async function createMetrics(
  provider: MetricProviderConfig,
  o: { region: string; env: Record<string, string | undefined>; configPath?: string },
): Promise<MetricProvider> {
  const need = (name: string, what: string): string => {
    const value = o.env[name]
    if (!value) throw new Error(`환경변수 ${name}에 ${what}가 있어야 한다`)
    return value
  }
  if (provider.type === 'sentry') {
    return new SentryMetricProvider({
      org: provider.org,
      project: provider.project,
      token: need(provider.tokenEnv ?? 'SENTRY_AUTH_TOKEN', 'Sentry 토큰'),
      host: provider.host ?? 'https://sentry.io',
      ...(provider.environment ? { environment: provider.environment } : {}),
    })
  }
  if (provider.type === 'datadog-rum') {
    return new DatadogRumMetricProvider({
      applicationId: provider.applicationId,
      site: provider.site ?? 'datadoghq.com',
      apiKey: need(provider.apiKeyEnv ?? 'DD_API_KEY', 'Datadog API 키'),
      appKey: need(provider.appKeyEnv ?? 'DD_APP_KEY', 'Datadog 앱 키'),
      versionQuery: provider.versionQuery ?? 'version:{release}',
      ...(provider.extraQuery ? { extraQuery: provider.extraQuery } : {}),
    })
  }
  if (provider.type === 'cloudwatch') {
    return createCloudWatchProvider(
      {
        namespace: provider.namespace,
        samplesMetric: provider.samplesMetric,
        errorsMetric: provider.errorsMetric,
        releaseDimension: provider.releaseDimension ?? 'Release',
        dimensions: provider.dimensions ?? {},
        errorsAre: provider.errorsAre ?? 'sessions',
      },
      provider.region ?? o.region,
    )
  }
  if (provider.type === 'http') {
    const headers: Record<string, string> = {}
    for (const [name, envName] of Object.entries(provider.headersEnv ?? {})) headers[name] = need(envName, `지표 엔드포인트의 ${name} 헤더 값`)
    return new HttpMetricProvider(provider.url, headers)
  }
  if (!o.configPath) throw new Error('custom 지표 공급자는 설정 파일의 위치를 알아야 불러올 수 있다')
  const file = resolve(dirname(o.configPath), provider.module)
  const mod = (await import(pathToFileURL(file).href)) as { default?: MetricProvider }
  if (typeof mod.default?.getStats !== 'function') throw new Error(`${file}은 getStats를 가진 객체를 default export해야 한다`)
  return mod.default
}
