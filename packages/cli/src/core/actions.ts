import { isReleaseId, serializeState, type ChannelState } from '@kkanari/edge'
import type { HistoryEntry, KvsView, RootInfo } from '../ports/index.js'
import { DEFAULT_PLAN, isValidWeight, rootAt, rootName, type ResolvedConfig } from './config.js'
import type { GuardSpec } from './guard.js'
import { serializeRun, type PlanStep, type RunRead, type RunState } from './run.js'

/** 사람이 친 명령 */
export type Action =
  /** 카나리를 시작한다. root는 지금 버킷 루트의 index.html (finish가 그 뒤 사내 배포가 있었는지 본다) */
  | { type: 'canary'; release: string; weight?: number; /** 이름 붙인 일정. 없으면 기본 일정 */ plan?: string; replace?: boolean; root: RootInfo | null; reason?: string }
  | { type: 'set'; weight: number; reason?: string }
  /** 승인이 필요한 다음 단계로 올린다. to는 올릴 비율(%)이고 늘 있어야 한다. 없으면 맞는 명령을 알려 주고 거절한다 */
  | { type: 'approve'; to?: number; reason?: string }
  | { type: 'pause'; reason?: string }
  | { type: 'resume'; reason?: string }
  /** 대상을 켜거나 끈다. 켜면 그 대상에 드는 방문자는 비율과 상관없이 카나리를 본다 */
  | { type: 'segment'; name: string; on: boolean; reason?: string }
  /** 대상을 릴리스에 고정한다. 카나리와 상관없이 그 대상은 그 릴리스를 본다. 그 릴리스가 올라가 있는지는 부르는 쪽이 확인한다 */
  | { type: 'fix'; segment: string; release: string; reason?: string }
  | { type: 'unfix'; segment: string; reason?: string }
  /** 링크로만 볼 수 있는 미리 보기. on이 false면 지운다 */
  | { type: 'preview'; release: string; on: boolean; reason?: string }
  /** force: 다른 앱의 카나리이거나 값을 읽을 수 없어도 끈다 */
  | { type: 'rollback'; reason: string; force?: boolean }
  /** 사내 배포가 이 기능을 내보낸 뒤 카나리를 끝낸다. root는 지금의 루트 index.html */
  | { type: 'finish'; root: RootInfo | null; force?: boolean; reason?: string }

export type Outcome =
  | {
      ok: true
      /** 쓸 값. 바꾸지 않으면 null (KVS를 쓰지 않는다) */
      channel: ChannelState | null
      /** 함께 쓸 진행 상태. null이면 비운다. channel이 null이면 무시한다 */
      run: RunState | null
      history: HistoryEntry | null
      /** 함께 남길 이력. 이 명령 때문에 끝난 앞 카나리의 것이다(만료, 교체). history보다 먼저 적는다 */
      also: HistoryEntry[]
      notes: string[]
      noop: boolean
    }
  /** invalid: 입력이 틀렸다(2). conflict: 지금 상태에서 할 수 없다(3). unknown: 상태를 확인하지 못했다(1) */
  | { ok: false; code: 'invalid' | 'conflict' | 'unknown'; message: string }

export interface ActionContext {
  config: ResolvedConfig
  now: Date
  actor: string
}

/** CloudFront KeyValueStore 값 하나의 한도 */
export const KVS_VALUE_LIMIT = 1024

export const seconds = (d: Date): number => Math.floor(d.getTime() / 1000)

/** 만료됐으면 카나리가 없는 것과 같다. 엣지와 같은 식으로 본다 */
export function liveCanary(channel: ChannelState | null, now: Date): string | null {
  if (!channel || !channel.canary) return null
  if (channel.expires !== null && seconds(now) >= channel.expires) return null
  return channel.canary
}

/** 카나리가 없는 값 */
export function emptyChannel(app: string, rev: number, keep?: ChannelState | null): ChannelState {
  return {
    canary: null,
    weight: 0,
    salt: '',
    previews: keep ? keep.previews : [],
    segments: [],
    fixed: keep ? keep.fixed : {},
    expires: null,
    app,
    rev,
  }
}

/** 시작할 때 KVS에 저장할 롤백 기준. 지표 주소와 토큰 변수 이름은 넣지 않는다 */
/** 롤백했지만 그 카나리는 이미 엣지에서 꺼져 있었다는 참고. 이때는 빠른 롤백(첫 화면 덮어쓰기)을 하지 않는다 */
export const ALREADY_EXPIRED = '이 카나리는 이미 유효 시간이 지나 꺼져 있었다'

export function guardSpecOf(config: ResolvedConfig): GuardSpec | null {
  const g = config.guard
  return g ? { rules: g.rules, minSamples: g.minSamples, windowMs: g.windowMs, confidence: g.confidence, onFail: g.onFail } : null
}

/**
 * 설정의 단계를 저장하는 모양으로. name이 없으면 기본 일정(`rollout.steps`)이다.
 * 단계를 고르는 곳은 여기 하나다. 다른 곳에서 설정의 단계를 직접 읽으면 화면과 실제 진행이 달라진다
 */
export function planOf(config: ResolvedConfig, name?: string): PlanStep[] | null {
  const steps = name === undefined || name === DEFAULT_PLAN ? config.rollout.steps : config.rollout.plans[name]
  return steps && steps.length ? steps.map((s) => ({ weight: s.weight, pauseSec: Math.round(s.pauseMs / 1000), approval: s.approval, segments: s.segments })) : null
}

/** 없는 일정 이름이면 무엇을 쓸 수 있는지 알려 주는 메시지. 있으면 null */
export function unknownPlan(config: ResolvedConfig, name: string): string | null {
  if (name !== DEFAULT_PLAN && Object.hasOwn(config.rollout.plans, name)) return null
  const names = Object.keys(config.rollout.plans)
  if (name === DEFAULT_PLAN) return `'${DEFAULT_PLAN}'는 --plan으로 고르지 않는다. 기본 일정은 --plan 없이 시작한다`
  return names.length
    ? `일정 '${name}'이 설정에 없다. 쓸 수 있는 이름: ${names.join(', ')} (기본 일정은 --plan 없이 시작한다)`
    : `일정 '${name}'이 설정에 없다. 설정의 rollout.plans에 이름 붙인 일정이 하나도 없다`
}

export { DEFAULT_PLAN }

/** 미리 보기 릴리스의 최대 개수 (KVS 값 크기) */
export const MAX_PREVIEWS = 10

/**
 * 사람에게 안내하는 `kkanari canary …` 명령. 안내는 모두 이것으로 만든다.
 * 처음에 준 일정이나 비율을 빠뜨리면 안내대로 쳤을 때 다른 비율로 나간다
 */
export function canaryCommand(o: { release?: string; id?: string; plan?: string | null; weight?: number | null; replace?: boolean; preview?: boolean }): string {
  let cmd = 'kkanari canary'
  if (o.preview) cmd += ' --preview'
  if (o.release) cmd += ` --release ${o.release}`
  else if (o.id) cmd += ` --id ${o.id}`
  if (o.weight !== undefined && o.weight !== null) cmd += ` --weight ${o.weight}`
  else if (o.plan && o.plan !== DEFAULT_PLAN) cmd += ` --plan ${o.plan}`
  if (o.replace) cmd += ' --replace'
  return cmd
}

/**
 * `resume`이 돌아갈 단계. 비율이 지금 이하이고 그 단계의 대상이 모두 켜져 있는 가장 높은 단계다.
 * 지금 비율보다 낮은 단계로 내려가지 않고, 승인을 건너뛰지도 않는다. 맞는 단계가 없으면 -1
 */
export function resumeStep(plan: PlanStep[], channel: ChannelState): number {
  let found = -1
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i] as PlanStep
    if (step.weight <= channel.weight && step.segments.every((name) => channel.segments.includes(name))) found = i
  }
  return found
}

/** 진행 상태가 이 카나리의 것인지 */
function runOf(run: RunRead | undefined, channel: ChannelState): RunState | null {
  if (!run || run.kind !== 'run') return null
  return run.run.canary === channel.canary && run.run.salt === channel.salt ? run.run : null
}

/**
 * 명령 하나가 무엇을 바꿀지 계산한다. 아무것도 읽거나 쓰지 않는다.
 * view.run은 롤백에서는 없어도 된다(롤백은 진행 상태를 읽지 않는다).
 */
export function applyAction(view: Pick<KvsView, 'channel' | 'channelState'> & { run?: RunRead }, action: Action, ctx: ActionContext): Outcome {
  const { config, now } = ctx
  const app = config.app
  const at = now.toISOString()
  const nowSec = seconds(now)
  const invalid = (message: string): Outcome => ({ ok: false, code: 'invalid', message })
  const conflict = (message: string): Outcome => ({ ok: false, code: 'conflict', message })
  const unknown = (message: string): Outcome => ({ ok: false, code: 'unknown', message })
  const where = `설정의 provider.kvsArn과 provider.key('${config.provider.key}')`
  const force = (action.type === 'rollback' || action.type === 'finish') && action.force === true

  // 키가 아예 없으면 설정이 틀렸을 수 있다. 엉뚱한 곳에 쓰거나 "카나리가 없다"고 말하지 않는다
  if (view.channelState === 'missing') {
    return unknown(
      `KVS에 '${config.provider.key}' 값이 없어 지금 상태를 확인하지 못했다. 아무것도 바꾸지 않았다.\n` +
        `${where}가 이 사이트의 것인지 확인한다. 맞다면 Terraform 모듈이 첫 값을 넣는다(terraform apply)`,
    )
  }
  if (view.channelState === 'broken' || !view.channel) {
    if (action.type === 'rollback' && force) {
      return {
        ok: true,
        channel: emptyChannel(app, 1),
        run: null,
        history: { at, action: 'rollback', release: '(알 수 없음)', weight: 0, actor: ctx.actor, reason: `읽을 수 없는 값을 덮어씀. ${action.reason}` },
        also: [],
        notes: ['읽을 수 없는 KVS 값을 "카나리 없음"으로 덮어썼다. 미리 보기와 대상 고정은 남지 않는다'],
        noop: false,
      }
    }
    return unknown(
      `KVS의 '${config.provider.key}' 값을 읽을 수 없다(손상됐거나 이 CLI보다 새 형식이다). 아무것도 바꾸지 않았다.\n` +
        `엣지 함수는 읽을 수 없는 값을 카나리가 없는 것으로 본다. 값을 "카나리 없음"으로 덮어쓰려면: kkanari rollback --force`,
    )
  }
  const channel = view.channel
  if (channel.app !== app && !(action.type === 'rollback' && force)) {
    return conflict(
      `이 KVS 키('${config.provider.key}')는 앱 '${channel.app}'의 것이다. 이 설정의 앱은 '${app}'이다. 아무것도 바꾸지 않았다.\n` +
        `앱마다 provider.key를 다르게 준다` +
        (action.type === 'rollback' ? `\n그래도 지금 나가는 카나리를 꺼야 하면: kkanari rollback --force` : ''),
    )
  }

  const live = liveCanary(channel, now)
  const rev = channel.rev + 1
  const lease = config.rollout.leaseMs === null ? null : Math.round(config.rollout.leaseMs / 1000)

  const done = (
    next: ChannelState,
    run: RunState | null,
    entry: { action: string; release: string; weight: number; reason?: string },
    notes: string[] = [],
  ): Outcome => {
    for (const [name, value] of [[config.provider.key, serializeState(next)], [`${config.provider.key}.run`, serializeRun(run, rev)]] as const) {
      const size = Buffer.byteLength(value)
      if (size > KVS_VALUE_LIMIT) {
        return invalid(`KVS 값 '${name}'이 ${size}B로 한도 ${KVS_VALUE_LIMIT}B를 넘는다. 미리 보기나 대상 고정, 일정의 단계 수를 줄인다`)
      }
    }
    // 이 쓰기로 끝나는 앞 카나리. 이력에 남기지 않으면 "언제 왜 꺼졌는지"가 사라지고,
    // 정리(prune)는 그 릴리스가 방금까지 쓰였다는 것을 알 수 없다
    const also: HistoryEntry[] = []
    const gone = next.canary !== channel.canary || next.salt !== channel.salt
    if (channel.canary && gone && !live && channel.expires !== null) {
      // 만료를 정리해 줄 자동 진행이 돌지 않았다. 만료된 시각으로 적는다
      also.push({ at: new Date(channel.expires * 1000).toISOString(), action: 'expire', release: channel.canary, weight: 0, from: channel.weight, actor: ctx.actor, reason: '유효 시간이 지남' })
    }
    if (live && gone && entry.action === 'canary') {
      also.push({ at, action: 'replaced', release: live, weight: 0, from: channel.weight, actor: ctx.actor, reason: `${entry.release}로 교체` })
    }
    return {
      ok: true,
      channel: next,
      run,
      history: {
        at,
        action: entry.action,
        release: entry.release,
        weight: entry.weight,
        ...(live && entry.release === live && !also.length ? { from: channel.weight } : {}),
        actor: ctx.actor,
        ...(entry.reason ? { reason: entry.reason } : {}),
      },
      also,
      notes,
      noop: false,
    }
  }
  const nothing = (notes: string[]): Outcome => ({ ok: true, channel: null, run: null, history: null, also: [], notes, noop: true })

  /**
   * 카나리를 끈 값. 그 릴리스에 묶인 대상 고정과 미리 보기도 함께 끈다.
   * 남겨 두면 "모두 사내 배포를 본다"고 말한 뒤에도 그 대상과 링크를 연 사람은 문제의 릴리스를 계속 본다
   */
  const ended = (release: string): { next: ChannelState; notes: string[] } => {
    const fixed: Record<string, string> = {}
    const unfixed: string[] = []
    for (const [name, id] of Object.entries(channel.fixed)) {
      if (id === release) unfixed.push(name)
      else fixed[name] = id
    }
    const previews = channel.previews.filter((p) => p !== release)
    const notes: string[] = []
    if (unfixed.length) notes.push(`이 릴리스에 묶여 있던 대상 고정을 풀었다: ${unfixed.join(', ')}`)
    if (previews.length !== channel.previews.length) notes.push('이 릴리스의 미리 보기 링크도 껐다')
    return { next: { ...emptyChannel(channel.app, rev, channel), fixed, previews }, notes }
  }

  /** 진행 상태를 읽을 수 없을 때 새로 적는 값. 일정 없이 수동이다 */
  const freshRun = (canary: string): RunState => ({
    canary,
    salt: channel.salt,
    phase: 'progressing',
    resumePhase: null,
    step: null,
    stepAt: nowSec,
    planName: null,
    plan: null,
    guard: null,
    leaseSec: lease,
    startedAt: nowSec,
    by: ctx.actor,
    initialWeight: channel.weight,
    rootEtag: null,
    rootModified: null,
  })
  /** 카나리의 비율·단계와 상관없는 변경(고정, 미리 보기)에서 그대로 둘 진행 상태 */
  const keptRun = (): RunState | null => (channel.canary ? (runOf(view.run, channel) ?? freshRun(channel.canary)) : null)
  const segmentNames = Object.keys(config.segments)
  const unknownSegment = (name: string): string =>
    segmentNames.length ? `대상 '${name}'이 설정에 없다. 쓸 수 있는 이름: ${segmentNames.join(', ')}` : `대상 '${name}'이 설정에 없다. 설정의 segments에 대상이 하나도 없다`
  const because = (what: string, reason?: string) => ({ reason: reason ? `${what}. ${reason}` : what })

  switch (action.type) {
    case 'canary': {
      if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다 (영문 소문자·숫자·- 32자 이내)`)
      if (action.weight !== undefined && !isValidWeight(action.weight)) return invalid('--weight는 0~100 사이여야 한다 (소수 둘째 자리까지)')
      if (action.plan !== undefined && action.weight !== undefined) return invalid('--plan과 --weight는 함께 쓸 수 없다. --weight는 일정 없이 비율을 직접 정하는 것이다')
      if (action.plan !== undefined) {
        const bad = unknownPlan(config, action.plan)
        if (bad) return invalid(bad)
      }
      // 이미 나가고 있는 릴리스를 다시 시작하면 비율이 처음으로 돌아가고 방문자도 다시 뽑힌다. --replace여도 하지 않는다
      if (live === action.release) {
        return conflict(`${action.release}는 이미 카나리로 나가고 있다 (${channel.weight}%). 아무것도 바꾸지 않았다.\n비율을 바꾸려면: kkanari set <비율> ${action.release}`)
      }
      if (live && live !== action.release && !action.replace) {
        return conflict(`카나리 ${live}가 진행 중이다 (${channel.weight}%). 먼저 끝내거나(rollback, finish) --replace로 교체한다`)
      }
      // --weight를 주면 수동이다(일정을 따르지 않는다). 안 주면 설정의 단계를 저장해 두고 그것을 따른다.
      // 도중에 설정 파일이 바뀌어도 나가고 있는 카나리의 일정과 기준은 바뀌지 않는다
      const plan = action.weight === undefined ? planOf(config, action.plan) : null
      const first = plan ? (plan[0] as PlanStep) : null
      // 첫 단계에 승인이 있으면 0%로 올려 두고 기다린다
      const gated = first !== null && first.approval
      const weight = action.weight ?? (first ? (gated ? 0 : first.weight) : config.rollout.initialWeight)
      // salt는 카나리마다 바뀐다. 같은 릴리스를 다시 시작해도 다른 방문자가 뽑힌다
      const salt = `${action.release}.${nowSec.toString(36)}`
      const next: ChannelState = {
        canary: action.release,
        weight,
        salt,
        previews: channel.previews.filter((p) => p !== action.release),
        segments: first && !gated ? first.segments : [],
        fixed: channel.fixed,
        expires: lease === null ? null : nowSec + lease,
        app: channel.app,
        rev,
      }
      const run: RunState = {
        canary: action.release,
        salt,
        phase: gated ? 'awaiting-approval' : 'progressing',
        resumePhase: null,
        step: plan ? (gated ? -1 : 0) : null,
        stepAt: nowSec,
        planName: plan ? (action.plan ?? DEFAULT_PLAN) : null,
        plan,
        guard: guardSpecOf(config) as Record<string, unknown> | null,
        leaseSec: lease,
        startedAt: nowSec,
        by: ctx.actor,
        initialWeight: weight,
        rootEtag: action.root ? action.root.etag : null,
        rootModified: action.root ? action.root.modified : null,
      }
      const notes: string[] = []
      if (channel.canary && channel.canary !== action.release) {
        notes.push(live ? `진행 중이던 카나리 ${channel.canary}를 교체했다` : `만료된 카나리 ${channel.canary}를 정리했다`)
      }
      if (gated) notes.push(`첫 단계(${(first as PlanStep).weight}%)에 승인이 필요해 0%로 올려 두었다. 내보내려면: kkanari approve ${action.release} --to ${(first as PlanStep).weight}`)
      const replaced = live && live !== action.release ? `${live} ${channel.weight}%를 교체` : ''
      const why = [replaced, action.reason ?? ''].filter(Boolean).join('. ')
      return done(next, run, { action: 'canary', release: action.release, weight, ...(why ? { reason: why } : {}) }, notes)
    }

    case 'approve':
    case 'pause':
    case 'resume': {
      if (action.type === 'approve' && action.to !== undefined && !isValidWeight(action.to)) return invalid('--to는 0~100 사이의 비율이어야 한다')
      if (!channel.canary) return conflict('카나리가 없다. 먼저 시작한다: kkanari canary')
      if (!live) return conflict(`카나리 ${channel.canary}는 유효 시간이 지나 꺼졌다. 방문자는 모두 사내 배포를 본다.\n정리하려면: kkanari rollback ${channel.canary}`)
      const prev = runOf(view.run, channel)
      if (!prev) return conflict(`카나리 ${channel.canary}의 진행 상태를 읽을 수 없다. 비율은 kkanari set으로 직접 바꾸고, 끄려면 kkanari rollback을 쓴다`)
      const reason = action.reason ? { reason: action.reason } : {}
      const renewed = { expires: lease === null ? null : nowSec + lease, rev }

      if (action.type === 'pause') {
        if (prev.phase === 'paused') return nothing(['이미 멈춰 있다. 바꾼 것이 없다'])
        return done({ ...channel, ...renewed }, { ...prev, phase: 'paused', resumePhase: prev.phase, leaseSec: lease }, { action: 'pause', release: channel.canary, weight: channel.weight, ...reason }, [
          '자동으로 올리는 것만 멈춘다. 지금 비율은 그대로 나가고, 지표가 나쁘면 자동 롤백은 계속된다',
        ])
      }

      if (action.type === 'resume') {
        if (prev.phase !== 'paused') return nothing(['멈춰 있지 않다. 바꾼 것이 없다'])
        if (prev.step === null && prev.plan) {
          // set으로 수동이 된 뒤다. 비율을 바꾸지 않고 맞는 단계를 찾아 거기서부터 다시 센다
          const n = resumeStep(prev.plan, channel)
          const following = prev.plan[n + 1]
          const waitSec = n >= 0 ? (prev.plan[n] as PlanStep).pauseSec : (prev.plan[0] as PlanStep).pauseSec
          const notes = [
            following
              ? `${channel.weight}%를 유지하고 ${Math.ceil(waitSec / 60)}분 뒤 ${following.weight}%로 ${following.approval ? '올리기 전에 승인을 기다린다' : '올린다'}`
              : `${channel.weight}%를 유지한다. 일정의 마지막 단계를 지났다`,
          ]
          return done({ ...channel, ...renewed }, { ...prev, phase: 'progressing', resumePhase: null, step: n, stepAt: nowSec, leaseSec: lease }, { action: 'resume', release: channel.canary, weight: channel.weight, ...reason }, notes)
        }
        const back = prev.resumePhase ?? 'progressing'
        return done({ ...channel, ...renewed }, { ...prev, phase: back, resumePhase: null, stepAt: back === 'progressing' ? nowSec : prev.stepAt, leaseSec: lease }, { action: 'resume', release: channel.canary, weight: channel.weight, ...reason }, [
          back === 'awaiting-approval' ? '승인을 기다리는 상태로 돌아갔다' : prev.plan && prev.step !== null ? '이 단계의 대기 시간을 지금부터 다시 센다' : '일정 없이 수동으로 진행 중이다',
        ])
      }

      // approve
      if (prev.phase === 'paused') return conflict(`멈춰 있다. 먼저 다시 시작한다: kkanari resume ${channel.canary}`)
      if (!prev.plan || prev.step === null) return conflict(`일정을 따르는 중이 아니다(비율을 직접 정했다). 비율은 kkanari set <비율> ${channel.canary}로 바꾼다`)
      const target = prev.plan[prev.step + 1]
      if (!target) return conflict('일정의 마지막 단계다. 승인할 것이 없다')
      // 목표를 늘 적는다. 없으면 같은 명령을 두 번 쳤을 때(또는 두 사람이 연달아 쳤을 때) 두 단계가 올라간다.
      // 목표가 있으면 두 번째는 "이미 그 비율"이라서 거절된다
      if (action.to === undefined) {
        return invalid(`올릴 비율을 적어야 한다. 지금 ${channel.weight}%이고 다음 단계는 ${target.weight}%다. 아무것도 바꾸지 않았다.\n승인하려면: kkanari approve ${channel.canary} --to ${target.weight}`)
      }
      if (action.to !== target.weight) {
        if (action.to === channel.weight) {
          // 안내한 명령은 그대로 쳐서 되어야 한다. 승인이 필요 없는 단계에 approve를 권하면 그 명령도 거절된다
          const needs = prev.phase === 'awaiting-approval' || target.approval
          return conflict(
            needs
              ? `이미 ${channel.weight}%다. 아무것도 바꾸지 않았다. 다음 단계(${target.weight}%)로 올리려면: kkanari approve ${channel.canary} --to ${target.weight}`
              : `이미 ${channel.weight}%다. 아무것도 바꾸지 않았다. 다음 단계(${target.weight}%)는 승인이 필요 없다. 대기 시간이 지나면 저절로 올라간다`,
          )
        }
        return conflict(`다음 단계는 ${target.weight}%다. ${action.to}%가 아니다. 아무것도 바꾸지 않았다. 일정에 없는 비율은 kkanari set으로 바꾼다`)
      }
      if (prev.phase !== 'awaiting-approval' && !target.approval) return conflict(`다음 단계(${target.weight}%)는 승인이 필요 없다. 대기 시간이 지나면 저절로 올라간다`)
      const step = prev.step + 1
      return done(
        { ...channel, weight: target.weight, segments: target.segments, ...renewed },
        { ...prev, phase: 'progressing', resumePhase: null, step, stepAt: nowSec, leaseSec: lease },
        { action: 'approve', release: channel.canary, weight: target.weight, ...reason },
        target.weight === 100 ? ['모든 방문자가 카나리를 보지만 사내 배포는 그대로다. 사내 배포로 내보낸 뒤 kkanari finish로 끝낸다'] : [],
      )
    }

    case 'set': {
      if (!isValidWeight(action.weight)) return invalid('비율은 0~100 사이여야 한다 (소수 둘째 자리까지)')
      if (!channel.canary) return conflict('카나리가 없다. 먼저 시작한다: kkanari canary')
      if (!live) {
        return conflict(
          `카나리 ${channel.canary}는 유효 시간이 지나 꺼졌다. 방문자는 모두 사내 배포를 본다.\n` +
            `다시 시작하려면: ${canaryCommand({ release: channel.canary, weight: action.weight })}`,
        )
      }
      const prev = runOf(view.run, channel)
      const notes: string[] = []
      if (!prev) notes.push('진행 상태를 읽을 수 없어 시작 정보를 새로 적었다 (시작 시각과 실행자는 이 명령의 것이다)')
      // 지금 비율 그대로면 유효 시간만 늘린다. 일정에서 빼지 않는다(자동 진행이 그새 올린 값을 친 것일 수 있다)
      const same = action.weight === channel.weight
      const run: RunState = prev
        ? same
          ? { ...prev, leaseSec: lease }
          : {
            ...prev,
            // 사람이 비율을 정했으니 일정을 따르지 않는다. 멈춤 중이면 멈춤은 그대로 두고, 풀면 진행으로 간다
            step: null,
            stepAt: nowSec,
            resumePhase: prev.phase === 'paused' ? 'progressing' : null,
            phase: prev.phase === 'paused' ? 'paused' : 'progressing',
            leaseSec: lease,
          }
        : freshRun(channel.canary)
      const next: ChannelState = { ...channel, weight: action.weight, expires: lease === null ? null : nowSec + lease, rev }
      if (action.weight === channel.weight) notes.push('비율은 그대로다. 유효 시간만 다시 늘렸다')
      // 보던 값과 지금 값이 달랐을 수 있다(자동 진행이 그새 올렸다). 얼마에서 얼마로 바꿨는지 적는다
      else notes.push(`비율을 ${channel.weight}%에서 ${action.weight}%로 ${action.weight < channel.weight ? '내렸다' : '올렸다'}`)
      if (action.weight === 100) notes.push('모든 방문자가 카나리를 보지만 사내 배포는 그대로다. 유효 시간이 지나거나 롤백하면 사내 배포로 돌아간다')
      return done(next, run, { action: 'set', release: channel.canary, weight: action.weight, ...(action.reason ? { reason: action.reason } : {}) }, notes)
    }

    case 'segment': {
      if (!Object.hasOwn(config.segments, action.name)) return invalid(unknownSegment(action.name))
      if (!channel.canary) return conflict('카나리가 없다. 대상은 나가고 있는 카나리에 켠다. 먼저 시작한다: kkanari canary')
      if (!live) return conflict(`카나리 ${channel.canary}는 유효 시간이 지나 꺼졌다. 방문자는 모두 사내 배포를 본다. 바꾼 것이 없다`)
      const has = channel.segments.includes(action.name)
      if (has === action.on) return nothing([`대상 ${action.name}은 이미 ${action.on ? '켜져' : '꺼져'} 있다. 바꾼 것이 없다`])
      const prev = runOf(view.run, channel)
      const notes: string[] = []
      if (!prev) notes.push('진행 상태를 읽을 수 없어 시작 정보를 새로 적었다 (시작 시각과 실행자는 이 명령의 것이다)')
      else if (prev.plan && prev.step !== null) notes.push('대상을 직접 바꿨으니 일정은 더 따르지 않는다. 다시 따르려면 pause 뒤 resume')
      // set과 같다. 사람이 직접 바꿨으니 일정을 따르지 않고, 멈춤 중이면 멈춤은 그대로 둔다
      const run: RunState = prev
        ? { ...prev, step: null, stepAt: nowSec, resumePhase: prev.phase === 'paused' ? 'progressing' : null, phase: prev.phase === 'paused' ? 'paused' : 'progressing', leaseSec: lease }
        : freshRun(channel.canary)
      const segments = action.on ? [...channel.segments, action.name] : channel.segments.filter((n) => n !== action.name)
      return done(
        { ...channel, segments, expires: lease === null ? null : nowSec + lease, rev },
        run,
        { action: 'segment', release: channel.canary, weight: channel.weight, ...because(`${action.name} ${action.on ? '켬' : '끔'}`, action.reason) },
        notes,
      )
    }

    case 'fix': {
      if (!Object.hasOwn(config.segments, action.segment)) return invalid(unknownSegment(action.segment))
      if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다 (영문 소문자·숫자·- 32자 이내)`)
      if (channel.fixed[action.segment] === action.release) return nothing([`대상 ${action.segment}은 이미 ${action.release}에 고정돼 있다. 바꾼 것이 없다`])
      const before = channel.fixed[action.segment]
      return done(
        { ...channel, fixed: { ...channel.fixed, [action.segment]: action.release }, rev },
        keptRun(),
        { action: 'fix', release: action.release, weight: live ? channel.weight : 0, ...because(action.segment, action.reason) },
        [
          ...(before ? [`대상 ${action.segment}의 고정을 ${before}에서 ${action.release}로 바꿨다`] : []),
          `대상 ${action.segment}은 카나리나 비율과 상관없이 ${action.release}를 본다. 유효 시간이 지나도 남는다. 풀려면: kkanari unfix ${action.segment}`,
        ],
      )
    }

    case 'unfix': {
      const before = channel.fixed[action.segment]
      if (before === undefined) return nothing([`대상 ${action.segment}은 고정돼 있지 않다. 바꾼 것이 없다`])
      const fixed = { ...channel.fixed }
      delete fixed[action.segment]
      return done({ ...channel, fixed, rev }, keptRun(), { action: 'unfix', release: before, weight: live ? channel.weight : 0, ...because(action.segment, action.reason) })
    }

    case 'preview': {
      if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다 (영문 소문자·숫자·- 32자 이내)`)
      const has = channel.previews.includes(action.release)
      if (!action.on) {
        if (!has) return nothing([`${action.release}는 미리 보기가 아니다. 바꾼 것이 없다`])
        return done(
          { ...channel, previews: channel.previews.filter((p) => p !== action.release), rev },
          keptRun(),
          { action: 'preview-rm', release: action.release, weight: live ? channel.weight : 0, ...(action.reason ? { reason: action.reason } : {}) },
          ['이 링크를 열어 둔 사람은 다음 화면부터 사내 배포를 본다'],
        )
      }
      if (live === action.release) return nothing([`${action.release}는 지금 카나리로 나가고 있다. 같은 링크로 볼 수 있다. 바꾼 것이 없다`])
      if (has) return nothing([`${action.release}는 이미 미리 보기다. 바꾼 것이 없다`])
      if (channel.previews.length >= MAX_PREVIEWS) {
        return conflict(`미리 보기는 ${MAX_PREVIEWS}개까지다. 지금: ${channel.previews.join(', ')}\n안 쓰는 것을 지운다: kkanari preview rm <id>`)
      }
      return done(
        { ...channel, previews: [...channel.previews, action.release], rev },
        keptRun(),
        { action: 'preview', release: action.release, weight: live ? channel.weight : 0, ...(action.reason ? { reason: action.reason } : {}) },
      )
    }

    case 'rollback': {
      if (!channel.canary) return nothing(['카나리가 없다. 바꾼 것이 없다'])
      const { next, notes } = ended(channel.canary)
      if (!live) notes.push(`${ALREADY_EXPIRED}. 값을 정리했다`)
      if (channel.app !== app) notes.push(`앱 '${channel.app}'의 카나리를 껐다. 키의 주인은 바꾸지 않았다`)
      return done(next, null, { action: 'rollback', release: channel.canary, weight: 0, reason: action.reason }, notes)
    }

    case 'finish': {
      if (!channel.canary) return nothing(['카나리가 없다. 바꾼 것이 없다'])
      const run = runOf(view.run, channel)
      const notes: string[] = []
      if (!action.force) {
        const hint = `\n사내 배포 없이 끝내면 이 기능이 방문자에게서 사라진다. 그만두는 것이면 kkanari rollback, 그래도 끝내려면 kkanari finish ${channel.canary} --force`
        if (!run || run.rootEtag === null) {
          return conflict(`시작할 때의 사내 배포 정보가 없어, 그 뒤에 사내 배포가 있었는지 확인하지 못했다.${hint}`)
        }
        if (!action.root) return conflict(`${rootAt(config)}이 없다. 사내 배포가 있었는지 확인하지 못했다.${hint}`)
        if (action.root.etag === run.rootEtag) {
          return conflict(`카나리를 시작한 뒤로 사내 배포가 없었다(버킷의 ${rootName(config)}이 그대로다).${hint}`)
        }
      } else {
        notes.push('사내 배포가 있었는지 확인하지 않고 끝냈다 (--force)')
      }
      const end = ended(channel.canary)
      const next = end.next
      notes.push(...end.notes)
      return done(
        next,
        null,
        { action: 'finish', release: channel.canary, weight: 0, ...(action.force || action.reason ? { reason: [action.force ? '강제' : '', action.reason ?? ''].filter(Boolean).join(', ') } : {}) },
        notes,
      )
    }
  }
}
