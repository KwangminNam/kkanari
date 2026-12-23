import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createJiti } from 'jiti'
import { validateConfig, type ResolvedConfig } from './core/config.js'

export class ConfigLoadError extends Error {}

const CANDIDATES = ['kkanari.config.ts', 'kkanari.config.mts', 'kkanari.config.mjs', 'kkanari.config.js']

export function findConfigPath(cwd: string, explicit?: string): string {
  if (explicit) {
    const path = resolve(cwd, explicit)
    if (!existsSync(path)) throw new ConfigLoadError(`설정 파일 ${path}이 없다`)
    return path
  }
  for (const name of CANDIDATES) {
    const path = resolve(cwd, name)
    if (existsSync(path)) return path
  }
  throw new ConfigLoadError(`설정 파일(kkanari.config.ts)이 ${cwd}에 없다. 만드는 법은 docs/adoption.md의 "설정 파일을 만든다"에 있다. 다른 곳에 있으면 --config <경로>로 지정한다`)
}

/** 롤백이 쓰는 항목. 어디에 쓸지(KVS, 키, 앱)만 있으면 끌 수 있다 */
const ESSENTIAL_KEYS = ['app', 'provider']

/**
 * essentialsOnly: 설정에 문제가 있어도 `app`과 `provider`가 멀쩡하면 나머지를 빼고 읽는다. 롤백에만 쓴다.
 * 카나리가 나가는 중에 누가 `rollout`이나 `guard`를 잘못 고쳤다고 롤백이 막히면 안 된다.
 * 무엇을 건너뛰었는지는 콜백으로 알린다.
 */
export async function loadConfig(path: string, opts: { essentialsOnly?: (skipped: string) => void } = {}): Promise<ResolvedConfig> {
  let raw: unknown
  try {
    raw = await createJiti(import.meta.url).import(path, { default: true })
  } catch (e) {
    throw new ConfigLoadError(`설정 파일 ${path}을 읽지 못했다: ${(e as Error).message}`)
  }
  const result = validateConfig(raw)
  if (!result.ok && opts.essentialsOnly && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const essentials = Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([k]) => ESSENTIAL_KEYS.includes(k)))
    // build는 필수 항목이라 자리만 채운다. 롤백은 빌드하지 않는다
    const again = validateConfig({ ...essentials, build: { command: 'true', outDir: 'dist' } })
    if (again.ok) {
      const bad = [...new Set(result.errors.map((e) => e.path.split(/[.[]/)[0] || '(전체)'))].join(', ')
      opts.essentialsOnly(`설정 파일 ${path}의 ${bad}에 문제가 있어 그 부분은 읽지 않았다. 롤백에는 app과 provider만 쓴다`)
      return again.config
    }
  }
  if (!result.ok) {
    const lines = result.errors.map((e) => `  ${e.path || '(전체)'}: ${e.message}`)
    throw new ConfigLoadError(`설정 파일 ${path}에 문제가 있다\n${lines.join('\n')}`)
  }
  return result.config
}
