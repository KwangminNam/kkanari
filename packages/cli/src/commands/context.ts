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
  /** 명령에 준 --config 값. 안내하는 명령에 그대로 붙인다 */
  configFlag?: string
}

/**
 * 종료 코드
 * 1 오류(확인하지 못함 포함) · 2 입력 오류 · 3 지금 상태에서 할 수 없음 · 4 동시 수정 충돌 · 6 했지만 기록 실패
 */
export type ExitCode = 1 | 2 | 3 | 4 | 6

export type CommandResult<T> =
  | { ok: true; data: T; notes: string[]; /** 했지만 기록(이력)을 남기지 못했다 */ recordFailed?: string }
  | {
      ok: false
      exitCode: ExitCode
      message: string
      /** 거절할 때 읽은 지금 상태. 있으면 마지막 줄에 지금 방문자가 보는 것을 적는다 */
      status?: Status
      /** 명령에 적은 ID가 지금 나가는 카나리와 달랐다. 지금 나가는 것의 ID */
      actual?: string
    }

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
  /**
   * KVS API는 카나리가 없다고 하는데 사이트의 엣지는 다른 말을 한다. 그 이유.
   * 있으면 "모두 사내 배포를 본다"고 말하지 않는다 (설정의 키나 KVS가 이 사이트의 것이 아닐 수 있다)
   */
  unverified: string | null
  /** KVS 값의 쓰기 번호. 엣지의 상태 주소가 같은 번호를 돌려주면 그 엣지는 이 값을 받은 것이다 */
  rev: number | null
  /** 방금 바꾼 것이 엣지에 아직 퍼지지 않았다. 엣지가 지금 내보내는 것(카나리가 없으면 canary는 null) */
  spreading: { canary: string | null; weight: number; fixed?: string } | null
  /** 방금 롤백하면서 이 릴리스의 첫 화면을 사내 배포의 것으로 덮어썼다. 엣지에 퍼지는 동안에도 새로 여는 화면은 사내 배포다 */
  restored?: string
  /** 이 명령이 방금 바꿨다. 엣지가 뒤처진 것을 보지 못했어도 퍼지는 데 1~2분은 걸린다 */
  justChanged?: boolean
}
