/**
 * Lambda 진입점을 만든다. `packages/scheduler`가 이것을 묶어 zip으로 만든다.
 * 프로세스가 살아 있는 동안(Lambda는 같은 프로세스를 다시 쓴다) 지난번에 읽은 KVS 값과 알림 기록을 들고 있는다.
 */
import { rootKeys } from '../core/config.js'
import type { Ctx } from '../commands/context.js'
import type { MetricProvider } from '../ports/index.js'
import { createMetrics } from '../providers/index.js'
import { newSchedulerState, runScheduled, settingsFromEnv, type Notice, type ScheduledRun, type SchedulerState } from '../scheduler.js'
import { siteFetch } from './context.js'
import { AwsInfra } from './infra.js'
import { limits } from './limits.js'
import { KvsChannelStore } from './kvs.js'
import { S3ReleaseStorage } from './s3.js'

export interface HandlerDeps {
  /** 알림을 보낸다 (SNS) */
  publish: (notice: Notice) => Promise<void>
  /** 비밀값을 읽어 `{ 환경변수 이름: 값 }`으로 돌려준다 (SSM). 없으면 빈 객체 */
  loadSecrets: () => Promise<Record<string, string>>
  env?: Record<string, string | undefined>
}

export function createHandler(deps: HandlerDeps): () => Promise<ScheduledRun> {
  const env = deps.env ?? process.env
  let ready: Promise<{ ctx: Ctx; state: SchedulerState }> | undefined

  const init = async (): Promise<{ ctx: Ctx; state: SchedulerState }> => {
    const { config, metrics } = settingsFromEnv(env)
    let provider: Promise<MetricProvider> | undefined
    const ctx: Ctx = {
      config,
      store: new KvsChannelStore(config.provider.kvsArn, config.provider.key),
      storage: new S3ReleaseStorage(config.provider.bucket, config.provider.prefix, config.provider.region, undefined, rootKeys(config), config.rollback.fast),
      clock: { now: () => new Date(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
      actor: 'scheduler',
      log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
      dryRun: false,
      infra: new AwsInfra(config.provider.region),
      fetch: siteFetch,
      metrics: () => {
        if (!metrics) return Promise.reject(new Error('스케줄러에 지표 연결(KKANARI_METRICS)이 없다. Terraform 모듈의 scheduler.metrics에 넣는다'))
        // 비밀값은 처음 쓸 때 읽는다. 실패하면 다음 실행에서 다시 시도한다
        provider ??= deps
          .loadSecrets()
          .then((secrets) => createMetrics(metrics, { region: config.provider.region, env: { ...env, ...secrets } }))
          .catch((e) => {
            provider = undefined
            throw e
          })
        return provider
      },
    }
    return { ctx, state: newSchedulerState() }
  }

  return async () => {
    // 설정이 틀리면 매번 던진다. 오류 알람이 알려 준다
    ready ??= init().catch((e) => {
      ready = undefined
      throw e
    })
    const { ctx, state } = await ready
    const run = await runScheduled(ctx, state, deps.publish)
    console.log(JSON.stringify(run))
    return run
  }
}

export { limits }
