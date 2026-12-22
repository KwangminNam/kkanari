import type { NotifyEvent } from '../core/state.js'
import type { Logger, Notifier } from '../ports/index.js'

const UNGUARDED = ' — 오류율을 보지 않고 대기 시간만으로 올렸다 (guard 없음)'

/** 사람이 읽을 한 줄 */
export function describeEvent(event: NotifyEvent): string {
  switch (event.type) {
    case 'deployed':
      return `${event.release} 배포. canary ${event.weight}% (stable ${event.stable ?? '없음'})`
    case 'weight-changed':
      return `${event.release} ${event.from}% → ${event.to}%${event.segments?.length ? ` + 대상 ${event.segments.join(', ')}` : ''}${event.auto ? ' (자동)' : ''}${event.unguarded ? UNGUARDED : ''}`
    case 'segment-changed':
      return `${event.release} 대상 ${event.segment} ${event.on ? '켬. 이 대상은 비율과 상관없이 canary를 받는다' : '끔'}`
    case 'fixed':
      return event.release ? `대상 ${event.segment}를 ${event.release}에 고정했다` : `대상 ${event.segment} 고정을 풀었다`
    case 'awaiting-approval':
      return `${event.release} 다음 단계 ${event.nextWeight}%는 승인이 필요하다 (kkanari approve)`
    case 'promoted':
      return `${event.release}가 stable이 됐다 (이전 ${event.previous ?? '없음'})${event.unguarded ? UNGUARDED : ''}`
    case 'rolled-back':
      return `${event.release} ${event.auto ? '자동 ' : ''}롤백. ${event.reason}`
    case 'reverted':
      return `stable을 ${event.from}에서 ${event.release}로 되돌렸다`
    case 'paused':
      return `${event.release} 진행을 멈췄다${event.auto ? ' (자동)' : ''}. ${event.reason}`
    case 'resumed':
      return `${event.release} 진행을 재개했다`
    case 'test':
      return '알림 시험 메시지다. 이 메시지가 보이면 kkanari 알림이 동작한다'
    case 'undeployed-commit':
      return `${event.stable}가 stable이 됐지만 최신 커밋 ${event.commit}는 아직 배포되지 않았다. 다음 머지나 kkanari deploy로 내보낸다`
    case 'guard-insufficient':
      return event.stableSamples > 0 && event.canarySamples === 0
        ? `${event.release} 지표가 ${event.minutes}분째 0이다. stable에는 표본 ${event.stableSamples}개가 있으니 canary의 릴리스 ID가 지표 도구에 안 붙고 있을 가능성이 크다. 이대로면 자동 롤백이 동작하지 않는다`
        : `${event.release} 표본이 ${event.minutes}분째 부족하다 (canary ${event.canarySamples}, stable ${event.stableSamples}). 자동 판단을 못 하고 있다. 비율을 올리거나 minSamples를 낮춘다`
    case 'guard-unavailable':
      return `${event.release} 지표를 ${event.consecutive}회 연속 읽지 못했다. 자동 롤백이 동작하지 않는 상태다. ${event.error}`
  }
}

const URGENT: NotifyEvent['type'][] = ['rolled-back', 'reverted', 'guard-unavailable', 'guard-insufficient', 'awaiting-approval', 'paused', 'undeployed-commit']

function isUrgent(event: NotifyEvent): boolean {
  return URGENT.includes(event.type) || ('unguarded' in event && event.unguarded === true)
}

export class LogNotifier implements Notifier {
  constructor(private readonly log: Logger) {}
  async send(event: NotifyEvent): Promise<void> {
    this.log.info(describeEvent(event))
  }
}

export class SlackNotifier implements Notifier {
  constructor(
    private readonly webhookUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  async send(event: NotifyEvent, info: { app: string; actor: string }): Promise<void> {
    const mark = isUrgent(event) ? ':warning:' : ':rocket:'
    const res = await this.fetchImpl(this.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `${mark} *[${info.app}]* ${describeEvent(event)} — ${info.actor}` }),
    })
    if (!res.ok) throw new Error(`Slack ${res.status}`)
  }
}

/** 이벤트를 JSON 그대로 보낸다. 사내 메신저나 배포 기록 시스템 연동용 */
export class WebhookNotifier implements Notifier {
  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  async send(event: NotifyEvent, info: { app: string; actor: string }): Promise<void> {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...info, event, text: describeEvent(event), at: new Date().toISOString() }),
    })
    if (!res.ok) throw new Error(`webhook ${res.status}`)
  }
}

// ───────────────────────── 알림 문제 모으기 ─────────────────────────
// 알림이 빠지거나 실패해도 명령(특히 롤백)은 끝까지 한다. 대신 끝에서 눈에 띄게 알리고, CI에서는 종료 코드 6으로 끝낸다

const problems: string[] = []

export function reportNotifyProblem(message: string): void {
  problems.push(message)
}

/** 지금까지 모인 알림 문제 */
export function notifyProblems(): readonly string[] {
  return problems
}

export function clearNotifyProblems(): void {
  problems.length = 0
}

/** 하나가 실패해도 나머지는 보낸다 */
export class MultiNotifier implements Notifier {
  constructor(private readonly targets: Notifier[]) {}
  async send(event: NotifyEvent, info: { app: string; actor: string }): Promise<void> {
    const results = await Promise.allSettled(this.targets.map((t) => t.send(event, info)))
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed.length) throw new Error(failed.map((f) => (f.reason as Error).message).join('; '))
  }
}
