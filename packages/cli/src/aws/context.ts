import { userInfo } from 'node:os'
import { limits } from './limits.js'
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts'
import type { Ctx } from '../commands/context.js'
import { rootKeys, type ResolvedConfig } from '../core/config.js'
import type { Logger, MetricProvider, SiteFetch } from '../ports/index.js'
import { createMetrics } from '../providers/index.js'
import { AwsInfra } from './infra.js'
import { KvsChannelStore } from './kvs.js'
import { S3ReleaseStorage } from './s3.js'

/** 기록에 남길 실행자. 확인하지 못해도 명령은 계속한다 (STS가 고장 나도 롤백은 돼야 한다) */
async function resolveActor(region: string): Promise<string> {
  if (process.env.GITHUB_ACTOR) return `github:${process.env.GITHUB_ACTOR}`
  const local = `local:${userInfo().username}`
  try {
    const sts = new STSClient({ region, maxAttempts: 1, requestHandler: limits(3_000, 2_000) })
    const id = await Promise.race([
      sts.send(new GetCallerIdentityCommand({})),
      new Promise<null>((done) => setTimeout(() => done(null), 3_500).unref()),
    ])
    if (id && id.Arn) return id.Arn
  } catch {
    // 권한이 없거나 응답이 없으면 로컬 사용자 이름으로
  }
  return local
}

/** 방문자가 쓰는 주소로 요청한다. 리다이렉트는 따라가지 않는다 */
export const siteFetch: SiteFetch = async (url, headers) => {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000), ...(headers ? { headers } : {}) })
  const out: Record<string, string> = {}
  res.headers.forEach((value, name) => {
    out[name.toLowerCase()] = value
  })
  const cookies = res.headers.getSetCookie?.() ?? []
  if (cookies.length) out['set-cookie'] = cookies.join('\n')
  return { status: res.status, headers: out, body: Buffer.from(await res.arrayBuffer()) }
}

export async function createAwsContext(config: ResolvedConfig, opts: { log: Logger; dryRun: boolean; configPath?: string }): Promise<Ctx> {
  let metrics: Promise<MetricProvider> | undefined
  return {
    metrics: () => {
      if (!config.guard) return Promise.reject(new Error('설정에 guard가 없어 어느 지표 도구를 볼지 모른다'))
      return (metrics ??= createMetrics(config.guard.provider, { region: config.provider.region, env: process.env, ...(opts.configPath ? { configPath: opts.configPath } : {}) }))
    },
    config,
    store: new KvsChannelStore(config.provider.kvsArn, config.provider.key),
    storage: new S3ReleaseStorage(config.provider.bucket, config.provider.prefix, config.provider.region, undefined, rootKeys(config), config.rollback.fast),
    clock: { now: () => new Date(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
    actor: await resolveActor(config.provider.region),
    log: opts.log,
    dryRun: opts.dryRun,
    infra: new AwsInfra(config.provider.region),
    fetch: siteFetch,
  }
}
