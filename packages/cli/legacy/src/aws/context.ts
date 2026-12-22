import { userInfo } from 'node:os'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts'
import type { Ctx } from '../commands/context.js'
import type { ResolvedConfig } from '../core/config.js'
import type { Logger, MetricProvider, Notifier } from '../ports/index.js'
import { LogNotifier, MultiNotifier, SlackNotifier, WebhookNotifier, reportNotifyProblem } from '../providers/notify.js'
import { createCloudWatchProvider } from '../providers/cloudwatch.js'
import { DatadogRumMetricProvider } from '../providers/datadog.js'
import { HttpMetricProvider } from '../providers/http.js'
import { SentryMetricProvider } from '../providers/sentry.js'
import { KvsChannelStore } from './kvs.js'
import { S3ReleaseStorage } from './s3.js'

/** 기록에 남길 실행 주체. CI에서는 GitHub 사용자, 로컬에서는 AWS 호출자 */
async function resolveActor(region: string): Promise<string> {
  if (process.env.GITHUB_ACTOR) return `github:${process.env.GITHUB_ACTOR}`
  try {
    const id = await new STSClient({ region }).send(new GetCallerIdentityCommand({}))
    if (id.Arn) return id.Arn
  } catch {
    // 권한이 없으면 로컬 사용자 이름으로
  }
  return `local:${userInfo().username}`
}

export async function createMetrics(config: ResolvedConfig, configPath: string): Promise<MetricProvider | null> {
  const guard = config.guard
  if (!guard) return null
  if (guard.provider.type === 'sentry') {
    const env = guard.provider.tokenEnv ?? 'SENTRY_AUTH_TOKEN'
    const token = process.env[env]
    if (!token) throw new Error(`guard를 쓰려면 환경변수 ${env}에 Sentry 토큰이 있어야 한다`)
    return new SentryMetricProvider({
      org: guard.provider.org,
      project: guard.provider.project,
      token,
      host: guard.provider.host ?? 'https://sentry.io',
      ...(guard.provider.environment ? { environment: guard.provider.environment } : {}),
    })
  }
  if (guard.provider.type === 'datadog-rum') {
    const p = guard.provider
    const apiKey = process.env[p.apiKeyEnv ?? 'DD_API_KEY']
    const appKey = process.env[p.appKeyEnv ?? 'DD_APP_KEY']
    if (!apiKey || !appKey) {
      throw new Error(`guard를 쓰려면 환경변수 ${p.apiKeyEnv ?? 'DD_API_KEY'}, ${p.appKeyEnv ?? 'DD_APP_KEY'}에 Datadog 키가 있어야 한다`)
    }
    return new DatadogRumMetricProvider({
      applicationId: p.applicationId,
      site: p.site ?? 'datadoghq.com',
      apiKey,
      appKey,
      versionQuery: p.versionQuery ?? 'version:{release}',
      issueFacet: p.issueFacet ?? '@issue.id',
      ...(p.extraQuery ? { extraQuery: p.extraQuery } : {}),
    })
  }
  if (guard.provider.type === 'cloudwatch') {
    const p = guard.provider
    return createCloudWatchProvider(
      {
        namespace: p.namespace,
        samplesMetric: p.samplesMetric,
        errorsMetric: p.errorsMetric,
        releaseDimension: p.releaseDimension ?? 'Release',
        dimensions: p.dimensions ?? {},
        errorsAre: p.errorsAre ?? 'sessions',
      },
      p.region ?? config.provider.region,
    )
  }
  if (guard.provider.type === 'http') {
    const headers: Record<string, string> = {}
    for (const [name, envName] of Object.entries(guard.provider.headersEnv ?? {})) {
      const value = process.env[envName]
      if (!value) throw new Error(`guard의 지표 엔드포인트 헤더 ${name}에 쓸 환경변수 ${envName}가 없다`)
      headers[name] = value
    }
    return new HttpMetricProvider(guard.provider.url, headers)
  }
  const file = resolve(dirname(configPath), guard.provider.module)
  const mod = (await import(pathToFileURL(file).href)) as { default?: MetricProvider }
  if (typeof mod.default?.getStats !== 'function') {
    throw new Error(`${file}은 getStats를 가진 객체를 default export해야 한다`)
  }
  return mod.default
}

export interface NotifyChannel {
  name: 'slack' | 'webhook'
  envName: string
  /** 환경변수가 없으면 null */
  notifier: Notifier | null
}

/** 설정된 알림 채널. 환경변수가 없는 채널은 notifier가 null이다 */
export function notifyChannels(config: ResolvedConfig): NotifyChannel[] {
  const channels: NotifyChannel[] = []
  if (config.notify.slack) {
    const url = process.env[config.notify.slack.webhookEnv]
    channels.push({ name: 'slack', envName: config.notify.slack.webhookEnv, notifier: url ? new SlackNotifier(url) : null })
  }
  if (config.notify.webhook) {
    const url = process.env[config.notify.webhook.urlEnv]
    channels.push({ name: 'webhook', envName: config.notify.webhook.urlEnv, notifier: url ? new WebhookNotifier(url) : null })
  }
  return channels
}

function createNotifier(config: ResolvedConfig, log: Logger): Notifier {
  const targets: Notifier[] = [new LogNotifier(log)]
  for (const ch of notifyChannels(config)) {
    if (ch.notifier) targets.push(ch.notifier)
    else {
      log.warn(`환경변수 ${ch.envName}가 없어 ${ch.name} 알림을 건너뛴다`)
      reportNotifyProblem(`환경변수 ${ch.envName}가 없어 ${ch.name} 알림을 보내지 않는다`)
    }
  }
  return new MultiNotifier(targets)
}

export async function createAwsContext(
  config: ResolvedConfig,
  opts: { configPath: string; log: Logger; dryRun: boolean; needMetrics: boolean },
): Promise<Ctx> {
  return {
    config,
    store: new KvsChannelStore(config.provider.kvsArn, config.provider.key),
    storage: new S3ReleaseStorage(config.provider.bucket, config.provider.prefix, config.provider.region),
    metrics: opts.needMetrics ? await createMetrics(config, opts.configPath) : null,
    notifier: createNotifier(config, opts.log),
    clock: { now: () => new Date(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
    actor: await resolveActor(config.provider.region),
    log: opts.log,
    dryRun: opts.dryRun,
  }
}
