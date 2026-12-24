import type { ChannelState } from '@kkanari/edge'
import type { Stats } from '../core/guard.js'
import type { RunRead, RunState } from '../core/run.js'

/**
 * KVS에서 읽은 것.
 * channelState: 첫 번째 키가 정상('ok')인지, 아예 없는지('missing'), 값이 있는데 읽을 수 없는지('broken').
 * 없는 것과 카나리가 끝난 것은 다르다. 없으면 설정(kvsArn, key)이 틀렸을 수 있다.
 */
export interface KvsView {
  channel: ChannelState | null
  channelState: 'ok' | 'missing' | 'broken'
  run: RunRead
}

/**
 * CloudFront KeyValueStore. 함수 밖에서 부르는 API는 1,000번에 $1라서(엣지 안에서 읽는 것의 약 3만 배)
 * 메서드마다 호출 수가 정해져 있고 테스트가 센다.
 */
export interface ChannelStore {
  /** 지금까지 KVS API를 부른 횟수 (Describe, GetKey, UpdateKeys 각각 한 번) */
  readonly calls: number
  /** 쓰기를 보낸 횟수. 로그인이나 권한 때문에 거절된 것은 세지 않는다(쓰이지 않은 것이 분명하다). 응답이 없던 것은 센다 */
  readonly writes?: number
  /**
   * 읽기만 할 때. GetKey 두 번. ETag를 얻는 Describe는 부르지 않는다.
   * `idleOnce`를 주면 첫 키를 먼저 읽고, 카나리가 없으면 진행 상태 키는 읽지 않는다(GetKey 한 번).
   * 매분 읽어야 하는 자동 진행이 쓴다.
   */
  read(opts?: { idleOnce?: boolean }): Promise<KvsView>
  /** 쓰려고 읽을 때. Describe(ETag) → GetKey 두 번. ETag를 먼저 얻으므로 그 뒤에 누가 쓰면 쓰기가 거절된다 */
  open(): Promise<{ etag: string; view: KvsView }>
  /** 롤백용. Describe → 첫 번째 키만. 진행 상태가 깨져 있어도 롤백은 된다 */
  openChannel(): Promise<{ etag: string; view: Omit<KvsView, 'run'> }>
  /** 두 키를 한 번에 쓴다(UpdateKeys). run이 null이면 진행 상태를 비운다. 그새 바뀌었으면 ConflictError */
  write(channel: ChannelState, run: RunState | null, etag: string): Promise<void>
}

export class ConflictError extends Error {
  constructor(message = '다른 변경과 겹쳤다') {
    super(message)
    this.name = 'ConflictError'
  }
}

/** 같은 ID로 내용이 다른 릴리스를 올리려 했다. 릴리스는 불변이다 */
export class ReleaseExistsError extends Error {
  constructor(public readonly releaseId: string, public readonly differing: string[]) {
    super(`릴리스 ${releaseId}가 이미 있고 내용이 다르다${differing.length ? ` (${differing.slice(0, 3).join(', ')}${differing.length > 3 ? ' 외' : ''})` : ''}`)
    this.name = 'ReleaseExistsError'
  }
}

export interface ReleaseMeta {
  id: string
  /** 올린 앱. 다른 앱의 릴리스를 내보내거나 지우지 않는 근거다 */
  app: string
  createdAt: string
  commit?: string
  branch?: string
  actor: string
  files: number
  bytes: number
  /** 파일 목록과 내용의 지문. 같은 ID로 다시 올릴 때 내용이 같은지 본다 */
  digest?: string
  /** 올릴 때의 첫 화면(index.html)의 MD5. 빠른 롤백을 켜고 올린 릴리스에만 있다. 롤백이 첫 화면을 덮어쓴 릴리스를 가려내는 데 쓴다 */
  entry?: string
}

export interface LocalFile {
  /** 릴리스 폴더 기준 경로. 슬래시 구분 */
  path: string
  /** 로컬 절대 경로 */
  abs: string
  size: number
  /** 내용의 MD5(16진수). 이미 올라간 파일과 비교한다 */
  md5: string
}

/** 이력 한 건. S3에 파일 하나씩 둔다(서로 덮어쓰지 않는다). 판단에는 쓰지 않는다 */
export interface HistoryEntry {
  at: string
  action: string
  release: string
  /** 그 동작 뒤의 비율(%) */
  weight: number
  /** 그 동작 전의 비율(%). 같은 카나리의 비율이 바뀌었거나 꺼졌을 때 적는다 */
  from?: number
  actor: string
  reason?: string
}

/** 버킷 루트의 index.html. 사내 배포가 바꾸는 파일이다 */
export interface RootInfo {
  etag: string
  /** 마지막 수정 시각(초) */
  modified: number
}

/** S3. kkanari는 버킷 루트에 쓰지 않는다. 도구 폴더(`<prefix>/`) 안에만 쓴다 */
export interface ReleaseStorage {
  /**
   * 릴리스 폴더에 올린다. `_release.json`을 맨 마지막에 올려 완료를 표시한다.
   * 이미 같은 내용으로 올라간 파일은 건너뛴다(중단된 업로드를 이어 간다).
   * 완성된 릴리스가 있고 내용이 다르면 ReleaseExistsError.
   */
  upload(
    releaseId: string,
    files: LocalFile[],
    meta: ReleaseMeta,
    opts?: { onProgress?: (done: number, total: number) => void },
  ): Promise<{ uploaded: number; skipped: number }>
  /**
   * 릴리스의 첫 화면(index.html)을 버킷 루트의 것으로 덮어쓴다. 롤백이 엣지에 퍼지는 동안을 메운다.
   * 'cached-forever'는 예전 방식으로 올린 릴리스라 덮어써도 소용이 없어 하지 않았다는 뜻이다.
   * 올린 릴리스를 바꾸는 유일한 동작이다. 덮어쓴 릴리스는 다시 쓸 수 없다
   */
  restoreEntry(releaseId: string): Promise<'restored' | 'cached-forever'>
  /** 완성된 릴리스의 메타데이터. 없거나 미완성이면 null */
  getMeta(releaseId: string): Promise<ReleaseMeta | null>
  /** 버킷 루트의 index.html. 없으면 null (사내 배포가 아직 없다) */
  getRoot(): Promise<RootInfo | null>
  /** 이 도구 폴더를 쓰는 앱. 아직 아무도 쓰지 않았으면 null */
  getOwner(): Promise<string | null>
  /** 주인이 없을 때만 이 앱으로 적는다. 그새 다른 앱이 적었으면 ConflictError */
  claimOwner(app: string): Promise<void>
  appendHistory(entry: HistoryEntry): Promise<void>
  /** 최근 것부터 */
  listHistory(limit: number): Promise<HistoryEntry[]>
  /** 이 시각 이후의 이력 전부. 정리(prune)가 최근에 쓰인 릴리스를 가려내는 데 쓴다 */
  listHistorySince(since: Date): Promise<HistoryEntry[]>
  /** 릴리스 폴더의 파일(`_release.json` 제외). md5는 버킷이 KMS로 암호화하면 알 수 없어 null이다 */
  listFiles(releaseId: string): Promise<{ path: string; md5: string | null }[]>
  /** 도구 폴더 바로 아래의 폴더 이름. 내부 폴더(`_canary`)는 뺀다. 릴리스가 아닌 것도 섞여 있을 수 있다 */
  listFolders(): Promise<string[]>
  /** 릴리스 폴더를 통째로 지운다. `_release.json`을 먼저 지워, 도중에 끊겨도 완성된 릴리스로 보이지 않게 한다. 지운 파일 수를 돌려준다 */
  deleteRelease(releaseId: string): Promise<number>
}

export interface Clock {
  now(): Date
  sleep(ms: number): Promise<void>
}

export interface Logger {
  info(message: string): void
  warn(message: string): void
}

/** 사이트 주소로 받은 응답. 헤더 이름은 소문자다 */
export interface SiteResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
}

/** 방문자가 쓰는 주소로 요청한다. 리다이렉트는 따라가지 않는다 */
export type SiteFetch = (url: string, headers?: Record<string, string>) => Promise<SiteResponse>

/** 지표 도구. 읽지 못하면 던진다. 0을 돌려주는 것은 "표본이 없다"는 뜻이다 */
export interface MetricProvider {
  /**
   * 구간 안의 표본 수와 오류 수.
   * release를 주면 그 릴리스의 것만, **빼면 전체**(모든 릴리스와, 릴리스 ID를 보내지 않은 화면까지)다.
   * 나머지는 전체에서 카나리를 빼서 구한다.
   */
  getStats(input: { release?: string; since: Date; until: Date }): Promise<Stats>
}

/** 읽을 수 있는 값이고 카나리가 없다. 이때는 진행 상태를 볼 일이 없다 */
export function noCanary(view: Omit<KvsView, 'run'>): view is { channel: ChannelState; channelState: 'ok' } {
  return view.channelState === 'ok' && !!view.channel && !view.channel.canary
}
