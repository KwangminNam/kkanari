/**
 * 스케줄러(EventBridge Scheduler → Lambda)가 1분마다 부르는 본체.
 *
 * - 설정은 **환경변수로만** 받는다. 레포의 설정 파일도, S3의 파일도 읽지 않는다.
 *   S3의 파일로 설정을 받으면 그 파일을 쓸 수 있는 쪽이 지표 주소를 바꿔 토큰을 다른 곳으로 보낼 수 있다.
 * - 단계와 롤백 기준은 카나리를 시작할 때 KVS에 저장된 것을 쓴다(`tick`이 읽는다).
 * - 롤백은 실패가 아니다. 정상으로 끝내고 알림만 보낸다.
 *   KVS를 읽지 못했거나 롤백을 쓰지 못했을 때만 던진다. 그러면 Lambda의 오류 지표가 올라가고 CloudWatch 알람이 이메일을 보낸다.
 *   그 경로는 S3에도, 이 프로그램의 알림 코드에도 기대지 않는다.
 */
import type { Ctx } from './commands/context.js'
import { describeEvent, newTickCache, tick, type TickCache, type TickResult } from './commands/tick.js'
import { validateConfig, type MetricProviderConfig, type ResolvedConfig } from './core/config.js'
import type { TickEvent } from './core/tick.js'
import { visitorsLine } from './format.js'

export interface SchedulerSettings {
  config: ResolvedConfig
  /** 지표 연결. 없으면 롤백 기준이 있는 카나리에서 "지표를 읽지 못했다"가 된다 */
  metrics: MetricProviderConfig | null
}

/** 환경변수 → 설정. 틀리면 무엇이 틀렸는지 모아 던진다 */
export function settingsFromEnv(env: Record<string, string | undefined>): SchedulerSettings {
  const need = (name: string): string => {
    const v = env[name]
    if (!v) throw new Error(`환경변수 ${name}이 없다. Terraform 모듈이 넣는 값이다`)
    return v
  }
  let metrics: MetricProviderConfig | null = null
  if (env.KKANARI_METRICS) {
    try {
      metrics = JSON.parse(env.KKANARI_METRICS) as MetricProviderConfig
    } catch {
      throw new Error('환경변수 KKANARI_METRICS가 JSON이 아니다')
    }
    // 레포의 파일을 불러오는 공급자는 Lambda에서 쓸 수 없다
    if ((metrics as { type?: unknown }).type === 'custom') {
      throw new Error("지표 공급자 'custom'은 스케줄러에서 쓸 수 없다(레포의 파일을 불러온다). 'http'로 바꾸거나 kkanari watch를 쓴다")
    }
  }
  const res = validateConfig({
    app: need('KKANARI_APP'),
    provider: {
      type: 'aws',
      region: env.KKANARI_REGION || need('AWS_REGION'),
      bucket: need('KKANARI_BUCKET'),
      kvsArn: need('KKANARI_KVS_ARN'),
      ...(env.KKANARI_KEY ? { key: env.KKANARI_KEY } : {}),
      ...(env.KKANARI_PREFIX ? { prefix: env.KKANARI_PREFIX } : {}),
      // 비어 있으면 상태 주소를 쓰지 않고 매번 KVS API로 읽는다
      ...(env.KKANARI_SITE_URL ? { siteUrl: env.KKANARI_SITE_URL } : { publicStatus: false }),
    },
    build: { command: '-', outDir: '-' },
    // 규칙은 KVS에 저장된 것을 쓴다. 여기서는 연결 정보의 모양만 검사한다
    ...(metrics ? { guard: { provider: metrics, rules: [{ metric: 'errorRate', max: 1 }] } } : {}),
  }, { skipEdgeSize: true })
  if (!res.ok) throw new Error(`스케줄러의 환경변수가 틀렸다: ${res.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`)
  return { config: res.config, metrics }
}

/** 되풀이되는 알림은 이만큼에 한 번만 보낸다 */
export const REPEAT_NOTIFY_MS = 3_600_000
/** 표본 부족은 이만큼 이어졌을 때 한 번 알린다 */
export const INSUFFICIENT_NOTIFY_MS = 3_600_000
/** KVS를 연속으로 이만큼 못 읽으면 알리고, 그 뒤로는 30번마다 알린다 */
export const UNKNOWN_NOTIFY_AT = 3

export interface Notice {
  subject: string
  body: string
}

export interface SchedulerState {
  cache: TickCache
  /** 되풀이되는 알림을 마지막으로 보낸 시각(ms). 열쇠는 종류와 릴리스 */
  sent: Map<string, number>
  /** 표본 부족이 처음 보인 시각(ms). 릴리스별 */
  insufficientSince: Map<string, number>
  /** KVS를 연속으로 못 읽은 횟수 */
  unknownStreak: number
}

export const newSchedulerState = (): SchedulerState => ({ cache: newTickCache(), sent: new Map(), insufficientSince: new Map(), unknownStreak: 0 })

/** 한 번만 일어나는 일. 일어날 때마다 알린다 */
const ONCE: ReadonlySet<TickEvent['type']> = new Set(['expired', 'rolled-back', 'paused', 'advanced', 'approval-needed'])

function headline(e: TickEvent): string {
  switch (e.type) {
    case 'rolled-back':
      return `카나리 ${e.release} 자동 롤백`
    case 'paused':
      return `카나리 ${e.release} 자동 진행 멈춤`
    case 'expired':
      return `카나리 ${e.release} 유효 시간이 지나 꺼짐`
    case 'advanced':
      return `카나리 ${e.release} ${e.weight}%로 올림`
    case 'approval-needed':
      return `카나리 ${e.release} 승인 필요 (${e.weight}%)`
    case 'run-unreadable':
      return `카나리 ${e.release} 진행 상태를 읽을 수 없음`
    case 'upgrade-needed':
      return `스케줄러를 새 버전으로 올려야 함`
    case 'wrong-app':
      return `KVS 키가 다른 앱의 것`
    case 'metrics-unavailable':
      return `카나리 ${e.release} 지표를 읽지 못함`
    case 'insufficient':
      return `카나리 ${e.release} 표본 부족이 이어짐`
  }
}

/** 이번 실행에서 알릴 것을 고른다. 같은 일을 분마다 보내지 않는다 */
export function selectNotices(result: TickResult, app: string, nowMs: number, state: SchedulerState): Notice[] {
  const visitors = result.status ? visitorsLine(result.status) : `방문자: 확인하지 못했다 (앱 ${app})`
  const notices: Notice[] = []
  const live = new Set<string>()
  for (const e of result.events) {
    const release = 'release' in e ? e.release : ''
    if (e.type === 'insufficient') {
      live.add(release)
      const since = state.insufficientSince.get(release) ?? nowMs
      state.insufficientSince.set(release, since)
      if (nowMs - since < INSUFFICIENT_NOTIFY_MS) continue
    }
    if (!ONCE.has(e.type)) {
      const key = `${e.type}:${release}`
      const last = state.sent.get(key)
      if (last !== undefined && nowMs - last < REPEAT_NOTIFY_MS) continue
      state.sent.set(key, nowMs)
    }
    notices.push({ subject: `[kkanari] ${app}: ${headline(e)}`, body: `${describeEvent(e)}\n\n${visitors}` })
  }
  // 표본 부족이 풀렸으면 다음에는 처음부터 다시 센다
  for (const release of [...state.insufficientSince.keys()]) if (!live.has(release)) state.insufficientSince.delete(release)
  if (result.recordFailed) {
    const last = state.sent.get('record-failed')
    if (last === undefined || nowMs - last >= REPEAT_NOTIFY_MS) {
      state.sent.set('record-failed', nowMs)
      notices.push({ subject: `[kkanari] ${app}: 이력을 남기지 못함`, body: `${result.recordFailed}. 방문자에게는 반영됐다.\n\n${visitors}` })
    }
  }
  return notices
}

export interface ScheduledRun {
  did: TickResult['did']
  source: TickResult['source']
  events: TickEvent['type'][]
  notified: number
  /** 이번 실행에서 부른 KVS API 횟수 (1,000번에 1달러). 로그에 남겨 실제 요금과 맞춰 본다 */
  kvsCalls: number
}

/**
 * 한 번 돈다. 정상이면 요약을 돌려주고, KVS를 못 읽었거나 롤백을 쓰지 못했으면 던진다.
 * 알림을 보내다 실패해도 던지지 않는다(알림 때문에 다음 실행이 막히면 안 된다).
 */
export async function runScheduled(ctx: Ctx, state: SchedulerState, notify: (n: Notice) => Promise<void>): Promise<ScheduledRun> {
  const app = ctx.config.app
  const callsBefore = ctx.store.calls
  const result = await tick(ctx, { cache: state.cache, trustEmpty: true })
  const nowMs = ctx.clock.now().getTime()
  const notices = selectNotices(result, app, nowMs, state)

  if (result.did === 'rollback-failed') {
    notices.unshift({
      subject: `[kkanari] ${app}: 자동 롤백 실패. 직접 꺼야 한다`,
      body: `롤백해야 하는데 KVS에 쓰지 못했다: ${result.error ?? ''}\n직접 끈다: kkanari rollback\n\n${result.status ? visitorsLine(result.status) : `방문자: 확인하지 못했다 (앱 ${app})`}`,
    })
  }
  if (result.did === 'unknown') {
    state.unknownStreak++
    if (state.unknownStreak === UNKNOWN_NOTIFY_AT || (state.unknownStreak > UNKNOWN_NOTIFY_AT && (state.unknownStreak - UNKNOWN_NOTIFY_AT) % 30 === 0)) {
      notices.unshift({
        subject: `[kkanari] ${app}: 자동 진행이 KVS를 읽지 못함 (${state.unknownStreak}번 연속)`,
        body: `${result.error ?? ''}\n이 동안에는 자동 롤백과 유효 시간 연장이 되지 않는다. 카나리가 나가고 있다면 유효 시간이 지나 저절로 꺼진다.\n\n방문자: 확인하지 못했다 (앱 ${app})`,
      })
    }
  } else {
    state.unknownStreak = 0
  }

  let notified = 0
  for (const n of notices) {
    try {
      await notify(n)
      notified++
    } catch (e) {
      ctx.log.warn(`알림을 보내지 못했다 (${n.subject}): ${(e as Error).message}`)
    }
  }

  const summary: ScheduledRun = { did: result.did, source: result.source, events: result.events.map((e) => e.type), notified, kvsCalls: ctx.store.calls - callsBefore }
  if (result.did === 'rollback-failed') throw new Error(`자동 롤백 실패: ${result.error ?? ''}`)
  if (result.did === 'unknown') throw new Error(result.error ?? 'KVS를 읽지 못했다')
  return summary
}
