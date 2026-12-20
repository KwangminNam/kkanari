import { createJiti } from 'jiti'
import { validateConfig, type ResolvedConfig } from '../core/config.js'
import { ConfigLoadError } from '../load-config.js'
import type { CliEnv } from './extra.js'

export const KVS_ARN_RE = /^arn:aws[a-z-]*:cloudfront::\d{12}:key-value-store\/.+/
/** KVS를 만들기 전에 설정 검증을 통과시키려고 잠시 넣는 값. AWS에 보내지 않는다 */
export const PENDING_KVS_ARN = 'arn:aws:cloudfront::000000000000:key-value-store/pending'

/** 값이 있어야 하는 플래그. `--name`만 있고 값이 없으면 입력 오류(종료 코드 2)로 던진다 */
export function flagString(env: CliEnv, name: string): string | undefined {
  const value = env.flags[name]
  if (value === undefined || value === false) return undefined
  if (typeof value === 'string' && value.trim() !== '') return value
  throw new ConfigLoadError(`--${name}에는 값이 필요하다. --${name}=<값> 형태로 적는다`)
}

/** 오류를 출력하고 종료 코드를 돌려준다 (bin.ts의 fail과 같은 형식) */
export function fail(env: CliEnv, exitCode: number, message: string): number {
  if (env.json) env.result({ ok: false, exitCode, message })
  else process.stderr.write(`오류: ${message}\n`)
  return exitCode
}

/**
 * 설정 파일을 읽되 `provider.kvsArn`이 없거나 자리표시자여도 통과시킨다.
 * KVS를 만들기 전(attach --prepare, doctor --preflight)에 쓴다. 다른 오류는 그대로 던진다.
 */
export async function loadConfigAllowingMissingKvs(env: CliEnv): Promise<{ config: ResolvedConfig; kvsMissing: boolean }> {
  const path = env.configPath()
  let raw: unknown
  try {
    raw = await createJiti(import.meta.url).import(path, { default: true })
  } catch (e) {
    throw new ConfigLoadError(`설정 파일 ${path}을 읽지 못했다: ${(e as Error).message}`)
  }
  let kvsMissing = false
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const provider = (raw as { provider?: unknown }).provider
    if (provider && typeof provider === 'object' && !Array.isArray(provider)) {
      const current = (provider as { kvsArn?: unknown }).kvsArn
      if (typeof current !== 'string' || !KVS_ARN_RE.test(current)) {
        kvsMissing = true
        raw = { ...(raw as object), provider: { ...(provider as object), kvsArn: PENDING_KVS_ARN } }
      }
    }
  }
  const result = validateConfig(raw)
  if (!result.ok) {
    const lines = result.errors.map((e) => `  ${e.path || '(전체)'}: ${e.message}`)
    throw new ConfigLoadError(`설정 파일 ${path}에 문제가 있다\n${lines.join('\n')}`)
  }
  return { config: result.config, kvsMissing }
}

export const sleepMs = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** 종료 코드를 정해 던지는 오류. 각 명령이 잡아서 fail로 바꾼다 */
export class CommandError extends Error {
  constructor(
    public readonly exitCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'CommandError'
  }
}
