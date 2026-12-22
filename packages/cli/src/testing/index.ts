/**
 * 테스트용 가짜 KVS·S3. 실제 구현과 같은 규칙을 지킨다:
 * 값은 직렬화된 문자열로 두고, 쓰기는 ETag가 같을 때만 되고, 호출 수를 센다.
 */
import { parseState, serializeState, type ChannelState } from '@kkanari/edge'
import { parseRun, serializeRun, type RunRead, type RunState } from '../core/run.js'
import {
  ConflictError,
  ReleaseExistsError,
  type ChannelStore,
  type Clock,
  type HistoryEntry,
  type KvsView,
  type LocalFile,
  type ReleaseMeta,
  type ReleaseStorage,
  type RootInfo,
} from '../ports/index.js'

export class MemoryChannelStore implements ChannelStore {
  /** 키 → 값. 실제 KVS처럼 문자열로 둔다 */
  values = new Map<string, string>()
  private counter = 0
  /** KVS API 호출 수 (Describe, GetKey, UpdateKeys 각각 한 번) */
  calls = 0
  log: string[] = []
  /** 다음 쓰기 직전에 한 번 실행된다. 그새 다른 사람이 쓴 상황을 흉내 낸다 */
  beforeWrite: (() => Promise<void> | void) | null = null
  /** 켜면 모든 호출이 실패한다 */
  down: Error | null = null

  constructor(private readonly key = 'state', initial?: ChannelState | null, run?: RunState | null) {
    if (initial) this.put(initial, run ?? null)
  }

  /** 테스트가 상태를 직접 넣을 때 (ETag가 바뀐다) */
  put(channel: ChannelState, run: RunState | null): void {
    this.values.set(this.key, serializeState(channel))
    this.values.set(`${this.key}.run`, serializeRun(run, channel.rev))
    this.counter++
  }

  get channel(): ChannelState | null {
    const raw = this.values.get(this.key)
    return raw === undefined ? null : parseState(raw)
  }

  get run(): RunRead {
    return parseRun(this.values.get(`${this.key}.run`) ?? null)
  }

  private call(name: string): void {
    if (this.down) throw this.down
    this.calls++
    this.log.push(name)
  }

  private view(): Omit<KvsView, 'run'> {
    this.call('GetKey')
    const raw = this.values.get(this.key)
    if (raw === undefined) return { channel: null, channelState: 'missing' }
    const channel = parseState(raw)
    return { channel, channelState: channel ? 'ok' : 'broken' }
  }

  private readRun(): RunRead {
    this.call('GetKey')
    return parseRun(this.values.get(`${this.key}.run`) ?? null)
  }

  async read(): Promise<KvsView> {
    return { ...this.view(), run: this.readRun() }
  }

  async open(): Promise<{ etag: string; view: KvsView }> {
    this.call('Describe')
    const etag = String(this.counter)
    return { etag, view: { ...this.view(), run: this.readRun() } }
  }

  async openChannel(): Promise<{ etag: string; view: Omit<KvsView, 'run'> }> {
    this.call('Describe')
    const etag = String(this.counter)
    return { etag, view: this.view() }
  }

  async write(channel: ChannelState, run: RunState | null, etag: string): Promise<void> {
    const hook = this.beforeWrite
    if (hook) {
      this.beforeWrite = null
      await hook()
    }
    this.call('UpdateKeys')
    if (etag !== String(this.counter)) throw new ConflictError()
    this.put(channel, run)
  }
}

export class MemoryReleaseStorage implements ReleaseStorage {
  /** 릴리스 ID → (경로 → md5) */
  releases = new Map<string, Map<string, string>>()
  metas = new Map<string, ReleaseMeta>()
  /** 버킷 루트의 index.html. 사내 배포를 흉내 낼 때 바꾼다 */
  root: RootInfo | null = { etag: '"root-1"', modified: 1_799_000_000 }
  owner: string | null = null
  history: HistoryEntry[] = []
  /** 켜면 이력 쓰기가 실패한다 */
  failHistory: Error | null = null
  /** 켜면 모든 호출이 실패한다 (S3 장애) */
  down: Error | null = null
  /** 올리는 도중 이 개수에서 멈춘다 (중단된 업로드) */
  crashAfter: number | null = null

  private check(): void {
    if (this.down) throw this.down
  }

  /** 사내 배포가 한 번 있었다 */
  deployRoot(): void {
    const n = Number(/\d+/.exec(this.root?.etag ?? '0')?.[0] ?? 0) + 1
    this.root = { etag: `"root-${n}"`, modified: (this.root?.modified ?? 1_799_000_000) + 60 }
  }

  async upload(releaseId: string, files: LocalFile[], meta: ReleaseMeta, opts?: { onProgress?: (done: number, total: number) => void }) {
    this.check()
    const done = this.metas.get(releaseId)
    const existing = this.releases.get(releaseId) ?? new Map<string, string>()
    if (done) {
      const differing = files.filter((f) => existing.get(f.path) !== f.md5).map((f) => f.path)
      const missing = [...existing.keys()].filter((p) => !files.some((f) => f.path === p))
      if (differing.length || missing.length) throw new ReleaseExistsError(releaseId, [...differing, ...missing])
      return { uploaded: 0, skipped: files.length }
    }
    this.releases.set(releaseId, existing)
    let uploaded = 0
    let skipped = 0
    for (const f of files) {
      if (this.crashAfter !== null && uploaded >= this.crashAfter) throw new Error('업로드가 중단됐다')
      const had = existing.get(f.path)
      if (had === f.md5) skipped++
      else if (had !== undefined) throw new ReleaseExistsError(releaseId, [f.path])
      else {
        existing.set(f.path, f.md5)
        uploaded++
      }
      opts?.onProgress?.(uploaded + skipped, files.length)
    }
    this.metas.set(releaseId, meta)
    return { uploaded, skipped }
  }

  async getMeta(releaseId: string) {
    this.check()
    return this.metas.get(releaseId) ?? null
  }

  async getRoot() {
    this.check()
    return this.root
  }

  async getOwner() {
    this.check()
    return this.owner
  }

  async claimOwner(app: string) {
    this.check()
    if (this.owner !== null && this.owner !== app) throw new ConflictError(`이미 앱 '${this.owner}'이 쓰는 폴더다`)
    this.owner = app
  }

  async appendHistory(entry: HistoryEntry) {
    this.check()
    if (this.failHistory) throw this.failHistory
    this.history.push(entry)
  }

  async listHistory(limit: number) {
    this.check()
    return [...this.history].reverse().slice(0, limit)
  }
}

export class FakeClock implements Clock {
  constructor(private current: Date) {}
  now() {
    return new Date(this.current)
  }
  async sleep(ms: number) {
    this.advance(ms)
  }
  advance(ms: number) {
    this.current = new Date(this.current.getTime() + ms)
  }
}
