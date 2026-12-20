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
}

/** 종료 코드를 돌려준다 */
export type ExtraCommand = (env: CliEnv) => Promise<number>
