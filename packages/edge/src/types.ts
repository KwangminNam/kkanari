/**
 * 엣지 함수와 CLI가 공유하는 유일한 데이터.
 * KVS에는 키 하나에 JSON 한 덩어리로 들어간다 (route.ts의 serializeState 참고).
 */
export interface ChannelState {
  /** 기본으로 나가는 릴리스 */
  stable: string
  /** 카나리 릴리스. 없으면 null */
  canary: string | null
  /** canary로 보낼 비율(%). 0~100, 소수 둘째 자리까지 */
  weight: number
  /** 버킷 계산용. 배포마다 바뀐다 */
  salt: string
  /** `?__canary=<id>`로 미리 볼 수 있게 허용한 릴리스 (stable·canary 외) */
  previews: string[]
}

/** 함수 코드에 박히는 옵션. IaC(또는 attach)가 정한다 */
export interface EdgeOptions {
  /** CLI와 맞춰 보는 프로토콜 버전 */
  proto: number
  /** KVS 키 이름. 앱마다 다르게 주면 KVS 하나를 여러 앱이 나눠 쓴다 */
  key: string
  /** 릴리스 폴더 접두어. 앞뒤 슬래시 없이. 예: 'releases' */
  prefix: string
  routing: 'spa' | 'static'
  trailingSlash: boolean
  /** 확장자가 있어도 페이지로 볼 경로 glob */
  pagePatterns: string[]
  /** 항상 stable에서 주는 경로 glob (robots.txt 등) */
  alwaysStable: string[]
  /** 방문자 쿠키 이름. 강제 지정 쿠키는 `<cookie>_pin` */
  cookie: string
  maxAgeDays: number
  /** 방문자 ID를 만들 때 섞는 설치별 비밀값 */
  secret: string
  /** 항상 stable로 보낼 User-Agent 부분 문자열(소문자) */
  stableUserAgents: string[]
}

export interface RouteInput {
  uri: string
  /** 쿼리 중 판단에 쓰는 값만. 현재는 `__canary` */
  pinQuery: string | undefined
  cookies: Record<string, string | undefined>
  ip: string
  userAgent: string
  acceptLanguage: string
}

export type Channel = 'stable' | 'canary' | 'preview' | 'fallback'

export type RouteResult =
  /** 릴리스 폴더의 자산을 직접 요청함. 그대로 통과 */
  | { kind: 'pass'; uri: string }
  | { kind: 'deny'; status: 400 | 403 | 404 }
  /** `?__canary=` 처리. 쿠키를 심고 같은 주소(쿼리에서 __canary 제거)로 돌려보낸다 */
  /** uri는 정규화된 주소다. 요청 주소를 그대로 쓰면 `//evil.com/`이 다른 도메인으로 가는 Location이 된다 */
  | { kind: 'redirect'; pin: string | 'clear'; uri: string }
  | {
      kind: 'rewrite'
      uri: string
      release: string
      channel: Channel
      /** 강제 지정으로 정해졌는지 */
      pinned: boolean
      /** 버킷 계산을 했으면 0~9999 */
      bucket: number | null
    }

/** 런타임마다 구현이 다른 것 (CloudFront: require('crypto'), Node: node:crypto) */
export interface EdgeDeps {
  /** 문자열의 SHA-256을 16진수로 */
  sha256(input: string): string
}

export interface ResponseInput {
  /** viewer-response가 보는 요청 주소. 원본일 수도, viewer-request가 바꾼 것일 수도 있다 */
  uri: string
  cookies: Record<string, string | undefined>
  ip: string
  userAgent: string
  acceptLanguage: string
  /** viewer-request가 요청에 붙인 헤더가 보이면 그 값 */
  release: string | undefined
  channel: string | undefined
  /** 강제 지정 쿠키로 정해졌으면 '1' */
  pinned?: string | undefined
}

export interface ResponseResult {
  /** 엣지가 주소를 바꿔 준 응답인지 (릴리스 폴더 직접 요청이 아닌지) */
  rewritten: boolean
  cookie: { name: string; value: string; attributes: string } | null
  /** 덮어쓸 Cache-Control. null이면 건드리지 않는다 */
  cacheControl: string | null
  release: string | null
  channel: string | null
  /** 강제 지정 쿠키로 정해졌는지. 쿠키가 HttpOnly라 앱 JS가 직접 볼 수 없어 헤더로 알려 준다 */
  pinned: boolean
}
