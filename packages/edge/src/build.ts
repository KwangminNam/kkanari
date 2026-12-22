import { readFileSync } from 'node:fs'
import { PROTO } from './route.js'
import type { EdgeOptions } from './types.js'

export type FunctionKind = 'viewer-request' | 'viewer-response'

export const OPTIONS_PLACEHOLDER = '"__CANARY_OPTIONS__"'
/** CloudFront Functions 코드 크기 한도(바이트) */
export const FUNCTION_SIZE_LIMIT = 10 * 1024

export const DEFAULT_STABLE_USER_AGENTS = [
  'googlebot',
  'bingbot',
  'yeti',
  // 'daum'으로 두면 다음 앱 안 브라우저(DaumApps)까지 걸려 그 사용자는 카나리를 받지 못한다
  'daumoa',
  'duckduckbot',
  'baiduspider',
  'yandex',
  'facebookexternalhit',
  'twitterbot',
  'slackbot',
  'kakaotalk-scrap',
  'linkedinbot',
  'google-inspectiontool',
  'applebot',
  'gptbot',
  'telegrambot',
]

export const DEFAULT_ALWAYS_STABLE = ['/robots.txt', '/sitemap*.xml', '/.well-known/**']

export function defaultEdgeOptions(secret: string): EdgeOptions {
  return {
    proto: PROTO,
    key: 'state',
    prefix: 'releases',
    routing: 'spa',
    trailingSlash: false,
    pagePatterns: [],
    alwaysStable: DEFAULT_ALWAYS_STABLE,
    cookie: '__cv',
    maxAgeDays: 30,
    secret,
    stableUserAgents: DEFAULT_STABLE_USER_AGENTS,
  }
}

/** 옵션이 채워진 CloudFront Function 코드. 한도를 넘으면 던진다 */
export function buildFunctionCode(kind: FunctionKind, options: EdgeOptions): string {
  const template = readFileSync(new URL(`../dist/functions/${kind}.js`, import.meta.url), 'utf8')
  const code = template.replace(OPTIONS_PLACEHOLDER, () => JSON.stringify(options))
  const size = Buffer.byteLength(code)
  if (size > FUNCTION_SIZE_LIMIT) {
    throw new Error(
      `${kind} 함수가 ${size}B로 한도 ${FUNCTION_SIZE_LIMIT}B를 넘는다. segments·pagePatterns·stableUserAgents를 줄여야 한다`,
    )
  }
  return code
}

/** 배포된 함수 코드에서 옵션을 꺼낸다. doctor가 설정 파일과 비교할 때 쓴다 */
export function extractOptions(code: string): EdgeOptions | null {
  const m = /OPTIONS\s*=\s*(\{[\s\S]*?\})\s*[;,]\s*DEPS\s*=/.exec(code)
  if (!m) return null
  try {
    return JSON.parse(m[1] as string) as EdgeOptions
  } catch {
    return null
  }
}
