import type { ChannelState } from '@kkanari/edge'
import type { ReleaseStats } from '../core/guard.js'
import type { NotifyEvent, RolloutState } from '../core/state.js'

/** KVS. 엣지가 읽는 값 하나를 통째로 읽고 쓴다 */
export interface ChannelStore {
  /** 값이 없거나 형식이 틀리면 state는 null. 값은 있는데 읽을 수 없으면 corrupt가 true */
  read(): Promise<{ state: ChannelState | null; version: string; corrupt?: boolean }>
  /** expectedVersion이 그새 바뀌었으면 ConflictError */
  write(state: ChannelState, expectedVersion: string): Promise<{ version: string }>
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
    super(`릴리스 ${releaseId}가 이미 있고 내용이 다르다 (${differing.slice(0, 3).join(', ')}${differing.length > 3 ? ' 외' : ''})`)
    this.name = 'ReleaseExistsError'
  }
}

export interface ReleaseMeta {
  id: string
  createdAt: string
  commit?: string
  branch?: string
  actor: string
  files: number
  bytes: number
  /** 파일 목록과 내용의 지문. 같은 ID로 다시 올릴 때 내용이 같은지 본다 */
  digest?: string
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

export interface ReleaseEntry {
  id: string
  /** 업로드가 끝나지 않은 릴리스는 null */
  meta: ReleaseMeta | null
  /** 폴더에서 가장 최근에 바뀐 객체의 시각 */
  lastModified: string
}

/** S3 */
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
  /** 완성된 릴리스의 메타데이터. 없거나 미완성이면 null */
  getMeta(releaseId: string): Promise<ReleaseMeta | null>
  list(): Promise<ReleaseEntry[]>
  remove(releaseId: string): Promise<void>
  /** stable 미러 폴더를 이 릴리스와 같게 만든다 (KVS를 못 읽을 때 엣지가 가는 곳) */
  mirrorStable(releaseId: string): Promise<void>
  /** stable 미러가 지금 담고 있는 릴리스 ID */
  getMirror(): Promise<string | null>
  readRollout(): Promise<{ rollout: RolloutState | null; version: string | null }>
  /** expectedVersion이 그새 바뀌었으면 ConflictError. null은 "아직 없어야 한다" */
  writeRollout(rollout: RolloutState, expectedVersion: string | null): Promise<{ version: string }>
}

export interface MetricProvider {
  /** 구간 안에서 해당 release 태그가 붙은 표본 수와 오류 수 */
  getStats(input: { release: string; since: Date; until: Date }): Promise<ReleaseStats>
}

export interface Notifier {
  send(event: NotifyEvent, info: { app: string; actor: string }): Promise<void>
}

export interface Clock {
  now(): Date
  sleep(ms: number): Promise<void>
}

export interface Logger {
  info(message: string): void
  warn(message: string): void
}
