import { isReleaseId, serializeState, type ChannelState } from '@kkanari/edge'
import type { HistoryEntry, KvsView, RootInfo } from '../ports/index.js'
import { isValidWeight, type ResolvedConfig } from './config.js'
import { serializeRun, type RunRead, type RunState } from './run.js'

/** 사람이 친 명령 */
export type Action =
  /** 카나리를 시작한다. root는 지금 버킷 루트의 index.html (finish가 그 뒤 사내 배포가 있었는지 본다) */
  | { type: 'canary'; release: string; weight?: number; replace?: boolean; root: RootInfo | null }
  | { type: 'set'; weight: number }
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
    return {
      ok: true,
      channel: next,
      run,
      history: { at, action: entry.action, release: entry.release, weight: entry.weight, actor: ctx.actor, ...(entry.reason ? { reason: entry.reason } : {}) },
      notes,
      noop: false,
    }
  }
  const nothing = (notes: string[]): Outcome => ({ ok: true, channel: null, run: null, history: null, notes, noop: true })

  /** 카나리를 끈 값. 그 릴리스에 묶인 대상 고정도 푼다 */
  const ended = (release: string): { next: ChannelState; unfixed: string[] } => {
    const fixed: Record<string, string> = {}
    const unfixed: string[] = []
    for (const [name, id] of Object.entries(channel.fixed)) {
      if (id === release) unfixed.push(name)
      else fixed[name] = id
    }
    return { next: { ...emptyChannel(channel.app, rev, channel), fixed }, unfixed }
  }

  switch (action.type) {
    case 'canary': {
      if (!isReleaseId(action.release)) return invalid(`릴리스 ID '${action.release}'는 쓸 수 없다 (영문 소문자·숫자·- 32자 이내)`)
      if (action.weight !== undefined && !isValidWeight(action.weight)) return invalid('--weight는 0~100 사이여야 한다 (소수 둘째 자리까지)')
      if (live === action.release && !action.replace) return conflict(`${action.release}는 이미 카나리로 나가고 있다 (${channel.weight}%)`)
      if (live && live !== action.release && !action.replace) {
        return conflict(`카나리 ${live}가 진행 중이다 (${channel.weight}%). 먼저 끝내거나(rollback, finish) --replace로 교체한다`)
      }
      const weight = action.weight ?? config.rollout.steps[0]?.weight ?? config.rollout.initialWeight
      // salt는 카나리마다 바뀐다. 같은 릴리스를 다시 시작해도 다른 방문자가 뽑힌다
      const salt = `${action.release}.${nowSec.toString(36)}`
      const next: ChannelState = {
        canary: action.release,
        weight,
        salt,
        previews: channel.previews.filter((p) => p !== action.release),
        segments: [],
        fixed: channel.fixed,
        expires: lease === null ? null : nowSec + lease,
        app: channel.app,
        rev,
      }
      const run: RunState = {
        canary: action.release,
        salt,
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
        initialWeight: weight,
        rootEtag: action.root ? action.root.etag : null,
        rootModified: action.root ? action.root.modified : null,
      }
      const notes: string[] = []
      if (channel.canary && channel.canary !== action.release) {
        notes.push(live ? `진행 중이던 카나리 ${channel.canary}를 교체했다` : `만료된 카나리 ${channel.canary}를 정리했다`)
      }
      return done(next, run, { action: 'canary', release: action.release, weight }, notes)
    }

    case 'set': {
      if (!isValidWeight(action.weight)) return invalid('비율은 0~100 사이여야 한다 (소수 둘째 자리까지)')
      if (!channel.canary) return conflict('카나리가 없다. 먼저 시작한다: kkanari canary')
      if (!live) {
        return conflict(
          `카나리 ${channel.canary}는 유효 시간이 지나 꺼졌다. 방문자는 모두 사내 배포를 본다.\n` +
            `다시 시작하려면: kkanari canary --release ${channel.canary} --weight ${action.weight}`,
        )
      }
      const prev = runOf(view.run, channel)
      const notes: string[] = []
      if (!prev) notes.push('진행 상태를 읽을 수 없어 시작 정보를 새로 적었다 (시작 시각과 실행자는 이 명령의 것이다)')
      const run: RunState = prev
        ? {
            ...prev,
            // 사람이 비율을 정했으니 일정을 따르지 않는다. 멈춤 중이면 멈춤은 그대로 두고, 풀면 진행으로 간다
            step: null,
            stepAt: nowSec,
            resumePhase: prev.phase === 'paused' ? 'progressing' : null,
            phase: prev.phase === 'paused' ? 'paused' : 'progressing',
            leaseSec: lease,
          }
        : {
            canary: channel.canary,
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
          }
      const next: ChannelState = { ...channel, weight: action.weight, expires: lease === null ? null : nowSec + lease, rev }
      if (action.weight === channel.weight) notes.push('비율은 그대로다. 유효 시간만 다시 늘렸다')
      if (action.weight === 100) notes.push('모든 방문자가 카나리를 보지만 사내 배포는 그대로다. 유효 시간이 지나거나 롤백하면 사내 배포로 돌아간다')
      return done(next, run, { action: 'set', release: channel.canary, weight: action.weight }, notes)
    }

    case 'rollback': {
      if (!channel.canary) return nothing(['카나리가 없다. 바꾼 것이 없다'])
      const { next, unfixed } = ended(channel.canary)
      const notes = unfixed.length ? [`이 릴리스에 묶여 있던 대상 고정을 풀었다: ${unfixed.join(', ')}`] : []
      if (!live) notes.push('이 카나리는 이미 유효 시간이 지나 꺼져 있었다. 값을 정리했다')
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
        if (!action.root) return conflict(`버킷 루트에 index.html이 없다. 사내 배포가 있었는지 확인하지 못했다.${hint}`)
        if (action.root.etag === run.rootEtag) {
          return conflict(`카나리를 시작한 뒤로 사내 배포가 없었다(루트 index.html이 그대로다).${hint}`)
        }
      } else {
        notes.push('사내 배포가 있었는지 확인하지 않고 끝냈다 (--force)')
      }
      const { next, unfixed } = ended(channel.canary)
      if (unfixed.length) notes.push(`이 릴리스에 묶여 있던 대상 고정을 풀었다: ${unfixed.join(', ')}`)
      return done(
        next,
        null,
        { action: 'finish', release: channel.canary, weight: 0, ...(action.force || action.reason ? { reason: [action.force ? '강제' : '', action.reason ?? ''].filter(Boolean).join(', ') } : {}) },
        notes,
      )
    }
  }
}
