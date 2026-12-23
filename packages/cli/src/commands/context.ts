import type { ResolvedConfig } from '../core/config.js'
import type { PlanStep, Phase } from '../core/run.js'
import type { ChannelStore, Clock, Logger, MetricProvider, ReleaseStorage, SiteFetch } from '../ports/index.js'
import type { Infra } from '../ports/infra.js'

export interface Ctx {
  config: ResolvedConfig
  store: ChannelStore
  storage: ReleaseStorage
  clock: Clock
  actor: string
  log: Logger
  dryRun: boolean
  /** 공개 주소로 받아 볼 때 쓴다. 테스트에서 바꾼다 */
  fetch: SiteFetch
  /** 지표 도구. 처음 쓸 때 만든다. 설정이나 환경변수가 없으면 던진다 */
  metrics: () => Promise<MetricProvider>
  /** 배포·함수·버킷 정책을 읽는다. doctor만 쓴다 */
  infra: Infra
}

/**
 * 종료 코드
 * 1 오류(확인하지 못함 포함) · 2 입력 오류 · 3 지금 상태에서 할 수 없음 · 4 동시 수정 충돌 · 6 했지만 기록 실패
 */
export type ExitCode = 1 | 2 | 3 | 4 | 6

export type CommandResult<T> =
  | { ok: true; data: T; notes: string[]; /** 했지만 기록(이력)을 남기지 못했다 */ recordFailed?: string }
  | { ok: false; exitCode: ExitCode; message: string }

/** 지금 상태. KVS만 읽어 만든다 */
export interface Status {
  app: string
  /** 첫 번째 키를 읽은 결과. ok가 아니면 아래 값은 믿을 수 없다 */
  kvs: 'ok' | 'missing' | 'broken'
  /** 이 키의 주인이 다른 앱이면 그 이름 */
  otherApp: string | null
  /** KVS에 적힌 카나리. 만료됐어도 적혀 있으면 그 ID */
  canary: string | null
  /** 카나리가 방문자에게 나가는 중인지 (적혀 있고 만료되지 않았다) */
  live: boolean
  weight: number
  /** 만료 시각(초). 유효 시간을 껐으면 null */
  expires: number | null
  previews: string[]
  segments: string[]
  fixed: Record<string, string>
  /** 진행 상태를 읽은 결과. other는 다른 카나리의 것이다 */
  run: 'run' | 'empty' | 'missing' | 'broken' | 'newer' | 'other'
  startedAt: number | null
  by: string | null
  initialWeight: number | null
  /** 이 카나리를 시작할 때 정한 값. 같은 릴리스를 다시 시작하면 달라진다 */
  salt: string | null
  /** 아래는 진행 상태를 읽었을 때만 */
  phase: Phase | null
  /** 일정의 단계 번호. 첫 단계 승인 대기는 -1, 수동이거나 일정이 없으면 null */
  step: number | null
  /** 지금 단계에 들어온 시각(초) */
  stepAt: number | null
  plan: PlanStep[] | null
  /** 일정 이름. 기본 일정이면 'default', 일정 없이 시작했으면 null */
  planName: string | null
  /** 롤백 기준이 저장돼 있는지 */
  guarded: boolean
}
