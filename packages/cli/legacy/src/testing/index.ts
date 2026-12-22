import type { ChannelState } from '@kkanari/edge'
import { parseState, serializeState } from '@kkanari/edge'
import type { ReleaseStats } from '../core/guard.js'
import type { NotifyEvent, RolloutState } from '../core/state.js'
import {
  ConflictError,
  ReleaseExistsError,
  type ChannelStore,
  type Clock,
  type LocalFile,
  type Logger,
  type MetricProvider,
  type Notifier,
  type ReleaseEntry,
  type ReleaseMeta,
  type ReleaseStorage,
} from '../ports/index.js'

/** 메모리 KVS. 실제와 같이 직렬화된 문자열로 보관하고 버전으로 동시 수정을 막는다 */
export class MemoryChannelStore implements ChannelStore {
  raw: string | null = null
  private counter = 0
  writes = 0
  /** 다음 write 직전에 한 번 실행된다. 동시 실행을 흉내 낼 때 쓴다 */
  beforeWrite: (() => Promise<void> | void) | null = null

  constructor(initial?: ChannelState) {
    if (initial) this.raw = serializeState(initial)
  }

  get state(): ChannelState | null {
    return this.raw === null ? null : parseState(this.raw)
  }

  async read() {
    const state = this.state
    return state === null && this.raw !== null ? { state, version: String(this.counter), corrupt: true } : { state, version: String(this.counter) }
  }

  async write(state: ChannelState, expectedVersion: string) {
    const hook = this.beforeWrite
    if (hook) {
      this.beforeWrite = null
      await hook()
    }
    if (expectedVersion !== String(this.counter)) throw new ConflictError()
    this.raw = serializeState(state)
    this.counter++
    this.writes++
    return { version: String(this.counter) }
  }
}

export class MemoryReleaseStorage implements ReleaseStorage {
  /** 릴리스 ID → 파일 경로 → MD5 */
  releases = new Map<string, Map<string, string>>()
  metas = new Map<string, ReleaseMeta>()
  modified = new Map<string, string>()
  mirror: string | null = null
  rollout: RolloutState | null = null
  private rolloutVersion = 0
  /** 올릴 때 이 개수만큼 올린 뒤 끊긴다 */
  failUploadAfter: number | null = null
  failMirror = false
  /** 다음 writeRollout에서 한 번 실패한다 (KVS만 쓰고 죽는 경우) */
  crashOnWriteRollout = false
  now: () => Date = () => new Date()

  async upload(releaseId: string, files: LocalFile[], meta: ReleaseMeta, opts?: { onProgress?: (d: number, t: number) => void }) {
    const existing = this.releases.get(releaseId) ?? new Map<string, string>()
    if (this.metas.has(releaseId)) {
      const differing = files.filter((f) => existing.get(f.path) !== f.md5).map((f) => f.path)
      if (differing.length || existing.size !== files.length) throw new ReleaseExistsError(releaseId, differing)
      return { uploaded: 0, skipped: files.length }
    }
    this.releases.set(releaseId, existing)
    this.modified.set(releaseId, this.now().toISOString())
    let uploaded = 0
    let skipped = 0
    for (const f of files) {
      if (existing.get(f.path) === f.md5) {
        skipped++
      } else {
        if (this.failUploadAfter !== null && uploaded >= this.failUploadAfter) throw new Error('네트워크가 끊겼다')
        existing.set(f.path, f.md5)
        uploaded++
      }
      opts?.onProgress?.(uploaded + skipped, files.length)
    }
    this.metas.set(releaseId, meta)
    return { uploaded, skipped }
  }

  /** 테스트 준비용: 완성된 릴리스를 바로 만든다 */
  seed(releaseId: string, createdAt = this.now().toISOString(), files: Record<string, string> = { 'index.html': 'x' }) {
    this.releases.set(releaseId, new Map(Object.entries(files)))
    this.metas.set(releaseId, { id: releaseId, createdAt, actor: 'seed', files: Object.keys(files).length, bytes: 0 })
    this.modified.set(releaseId, createdAt)
    return this
  }

  async getMeta(releaseId: string) {
    return this.metas.get(releaseId) ?? null
  }

  async list(): Promise<ReleaseEntry[]> {
    return [...this.releases.keys()].map((id) => ({
      id,
      meta: this.metas.get(id) ?? null,
      lastModified: this.modified.get(id) ?? this.now().toISOString(),
    }))
  }

  async remove(releaseId: string) {
    this.releases.delete(releaseId)
    this.metas.delete(releaseId)
    this.modified.delete(releaseId)
  }

  /** 다음 mirrorStable이 끝나기 직전에 한 번 실행된다 (동시 전환 흉내) */
  beforeMirrorDone: (() => Promise<void> | void) | null = null
  mirrorCalls: string[] = []

  async mirrorStable(releaseId: string) {
    if (this.failMirror) throw new Error('미러 복사 실패')
    if (!this.metas.has(releaseId)) throw new Error(`릴리스 ${releaseId}가 없다`)
    this.mirrorCalls.push(releaseId)
    const hook = this.beforeMirrorDone
    if (hook) {
      this.beforeMirrorDone = null
      await hook()
    }
    this.mirror = releaseId
  }

  async getMirror() {
    return this.mirror
  }

  async readRollout() {
    return {
      rollout: this.rollout ? (JSON.parse(JSON.stringify(this.rollout)) as RolloutState) : null,
      version: this.rollout ? String(this.rolloutVersion) : null,
    }
  }

  async writeRollout(rollout: RolloutState, expectedVersion: string | null) {
    if (this.crashOnWriteRollout) {
      this.crashOnWriteRollout = false
      throw new Error('프로세스가 죽었다')
    }
    const current = this.rollout ? String(this.rolloutVersion) : null
    if (expectedVersion !== current) throw new ConflictError()
    this.rollout = JSON.parse(JSON.stringify(rollout)) as RolloutState
    this.rolloutVersion++
    return { version: String(this.rolloutVersion) }
  }
}

export class FakeClock implements Clock {
  private ms: number
  slept: number[] = []
  constructor(start: string | Date = '2026-12-20T01:00:00.000Z') {
    this.ms = new Date(start).getTime()
  }
  now() {
    return new Date(this.ms)
  }
  advance(ms: number) {
    this.ms += ms
  }
  async sleep(ms: number) {
    this.slept.push(ms)
    this.ms += ms
  }
}

export class RecordingNotifier implements Notifier {
  events: NotifyEvent[] = []
  async send(event: NotifyEvent) {
    this.events.push(event)
  }
  types() {
    return this.events.map((e) => e.type)
  }
}

/** 릴리스별로 정해 둔 지표를 돌려준다 */
export class FakeMetrics implements MetricProvider {
  stats = new Map<string, ReleaseStats | Error>()
  calls: { release: string; since: Date; until: Date }[] = []
  /** 있으면 구간까지 보고 돌려준다 (기준 구간 테스트용) */
  custom: ((input: { release: string; since: Date; until: Date }) => ReleaseStats | undefined) | null = null
  set(release: string, samples: number, errored: number, issueIds: string[] = []) {
    this.stats.set(release, { samples, errored, issueIds })
    return this
  }
  fail(release: string, message = '시간 초과') {
    this.stats.set(release, new Error(message))
    return this
  }
  async getStats(input: { release: string; since: Date; until: Date }) {
    this.calls.push(input)
    const own = this.custom?.(input)
    if (own) return own
    const s = this.stats.get(input.release) ?? { samples: 0, errored: 0, issueIds: [] }
    if (s instanceof Error) throw s
    return s
  }
}

export class MemoryLogger implements Logger {
  lines: string[] = []
  info(m: string) {
    this.lines.push(m)
  }
  warn(m: string) {
    this.lines.push(`경고: ${m}`)
  }
}
