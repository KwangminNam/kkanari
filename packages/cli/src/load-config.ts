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

export async function loadConfig(path: string): Promise<ResolvedConfig> {
  let raw: unknown
  try {
    raw = await createJiti(import.meta.url).import(path, { default: true })
  } catch (e) {
    throw new ConfigLoadError(`설정 파일 ${path}을 읽지 못했다: ${(e as Error).message}`)
  }
  const result = validateConfig(raw)
  if (!result.ok) {
    const lines = result.errors.map((e) => `  ${e.path || '(전체)'}: ${e.message}`)
    throw new ConfigLoadError(`설정 파일 ${path}에 문제가 있다\n${lines.join('\n')}`)
  }
  return result.config
}
