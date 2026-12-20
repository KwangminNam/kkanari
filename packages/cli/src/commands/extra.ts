import type { ResolvedConfig } from '../core/config.js'
import type { Ctx } from './context.js'

/** 인프라를 다루는 명령(init, link, attach, detach, doctor)이 받는 실행 환경 */
export interface CliEnv {
  cwd: string
  /** 명령 뒤의 위치 인자 */
  positionals: string[]
  /** 플래그. `--foo bar`는 { foo: 'bar' }, `--foo`는 { foo: true } */
  flags: Record<string, string | boolean | undefined>
  json: boolean
  yes: boolean
  dryRun: boolean
  /** 설정 파일 경로. 없으면 던진다 (ConfigLoadError) */
  configPath(): string
  /** 설정 파일을 읽고 검증한다. 없거나 틀리면 던진다 */
  loadConfig(): Promise<ResolvedConfig>
  /** AWS에 연결된 Ctx. 설정 파일이 필요하다 */
  createCtx(): Promise<Ctx>
  /** 사람이 읽을 출력 (--json일 때는 무시된다) */
  out(text: string): void
  /** --json일 때의 결과 한 줄 */
  result(data: unknown): void
  /** 예/아니오 질문. --yes면 묻지 않고 true */
  confirm(question: string): Promise<boolean>
  /**
   * 사람에게 물을 수 있으면 질문 도구. 화면이 없는 환경(CI, 파이프)이나 --yes·--json이면 없다.
   * 없으면 묻지 않고 기본값으로 진행한다
   */
  prompt?: Prompt
}

export interface Prompt {
  /** 여러 개 중 하나. 번호나 값으로 답한다. 빈 답은 기본값 */
  choose<T extends string>(question: string, options: { value: T; label: string }[], fallback: T): Promise<T>
  /** 한 줄 입력. 빈 답은 기본값 */
  ask(question: string, fallback: string): Promise<string>
}

/** 종료 코드를 돌려준다 */
export type ExtraCommand = (env: CliEnv) => Promise<number>
