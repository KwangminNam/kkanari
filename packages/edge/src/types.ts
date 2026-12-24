/**
 * 엣지 함수와 CLI가 공유하는 유일한 데이터.
 * KVS에는 키 하나에 JSON 한 덩어리로 들어간다 (route.ts의 serializeState 참고).
 */
export interface ChannelState {
  /** 카나리 릴리스. 없으면 null. 카나리가 없으면 방문자는 모두 버킷 루트(사내 배포)를 받는다 */
  canary: string | null
  /** canary로 보낼 비율(%). 0~100, 소수 둘째 자리까지 */
  weight: number
  /** 버킷 계산용. 카나리마다 바뀐다 */
  salt: string
  /** `?__canary=<id>`로 미리 볼 수 있게 허용한 릴리스 (canary 외) */
  previews: string[]
  /** 지금 켜진 대상 이름. 맞는 방문자는 비율과 상관없이 canary를 받는다. canary가 없으면 무시 */
  segments: string[]
  /** 대상 → 릴리스. 맞는 방문자는 항상 그 릴리스를 받는다 (옛 앱 웹뷰 등). 카나리와 상관없이 유지된다 */
  fixed: Record<string, string>
  /** 카나리의 만료 시각(초). 지나면 엣지가 카나리를 없는 것으로 본다. null이면 유효 시간을 쓰지 않는다 */
  expires: number | null
  /** 이 KVS 키의 주인 앱. 엣지는 읽지 않는다 */
  app: string
  /** 쓰기 번호. 쓸 때마다 1 오른다. 엣지는 읽지 않는다 */
  rev: number
}

/**
 * 대상 정의. 조건 중 하나라도 맞으면 그 대상이다.
 * 접근 제어가 아니다. 헤더·쿠키는 누구나 붙일 수 있다.
 */
export interface SegmentRule {
  /** IPv4 CIDR 목록. 예: '203.0.113.0/24' */
  ip?: string[]
  /** User-Agent 정규식 (대소문자 무시) */
  userAgent?: string
  /** 요청 헤더 값이 정확히 같을 때. 이름은 소문자 */
  header?: { name: string; value: string }
  cookie?: { name: string; value: string }
}

/** 함수 코드에 박히는 옵션. IaC(또는 attach)가 정한다 */
export interface EdgeOptions {
  /** CLI와 맞춰 보는 프로토콜 버전 */
  proto: number
  /** KVS 키 이름. 앱마다 다르게 주면 KVS 하나를 여러 앱이 나눠 쓴다 */
  key: string
  /** 도구 폴더 이름. 앞뒤 슬래시 없이. 카나리 릴리스는 `<prefix>/<id>/`에 올라간다 */
  prefix: string
  /** 설정 확인값. 앱 이름·KVS ARN·키의 SHA-256 앞 8자. `_canary/now` 응답에 넣어 설정이 같은 함수인지 본다 */
  id: string
  /** `/<prefix>/_canary/now`로 지금 상태(카나리 ID, 비율, 만료, 대상)를 돌려줄지 */
  now: boolean
  /** 확장자가 있어도 페이지로 볼 경로 glob */
  pagePatterns: string[]
  /** 항상 루트에서 주는 경로 glob (robots.txt 등) */
  alwaysStable: string[]
  /** 방문자 쿠키 이름. 강제 지정 쿠키는 `<cookie>_pin` */
  cookie: string
  maxAgeDays: number
  /** 방문자 ID를 만들 때 섞는 설치별 비밀값 */
  secret: string
  /** 항상 루트로 보낼 User-Agent 부분 문자열(소문자) */
  stableUserAgents: string[]
  /** 대상 정의. 없으면 대상 지정을 쓰지 않는다 */
  segments?: Record<string, SegmentRule>
  /**
   * `mode: 'files'`일 때만 있다. 비율로 나눌 고정 주소(예: '/v1/payment.js').
   * 있으면 화면(HTML)은 건드리지 않고, 여기 적힌 주소만 `/<prefix>/<id>/<주소>`로 바꾼다
   */
  files?: string[]
}

export interface RouteInput {
  uri: string
  /** 쿼리 중 판단에 쓰는 값만. 현재는 `__canary` */
  pinQuery: string | undefined
  cookies: Record<string, string | undefined>
  ip: string
  userAgent: string
  acceptLanguage: string
  /** 요청 헤더(이름 소문자). 대상의 header 조건에만 쓴다 */
  headers?: Record<string, string | undefined>
  /** 지금 시각(초). 카나리 만료를 본다 */
  now: number
}

/** stable: 버킷 루트(사내 배포). fixed: 대상 고정으로 canary가 아닌 릴리스를 받았다 */
export type Channel = 'stable' | 'canary' | 'preview' | 'fixed'

export type RouteResult =
  /**
   * 주소를 바꾸지 않고 그대로 보낸다 (루트의 파일, 릴리스 폴더의 자산, 카나리가 없을 때의 모든 요청).
   * active: 카나리가 진행 중이다(방문자 쿠키를 심는다). root: 카나리 중에 화면을 루트에서 받았다
   */
  | { kind: 'pass'; active: boolean; root: boolean; pinned: boolean }
  | { kind: 'deny'; status: 400 | 403 | 404 }
  /** `/<prefix>/_canary/now`. 본문은 JSON */
  | { kind: 'status'; body: string }
  /**
   * 쿠키를 심고 같은 주소(쿼리에서 __canary 제거)로 돌려보낸다.
   * pin: 릴리스 ID나 'root'면 고정, 'clear'면 해제, 'missing'이면 "그 버전은 지금 없다"는 표시.
   * uri는 앞의 겹친 슬래시를 줄인 주소다. 그대로 쓰면 `//evil.com/`이 다른 도메인으로 가는 Location이 된다
   */
  | { kind: 'redirect'; pin: string; uri: string }
  | {
      kind: 'rewrite'
      uri: string
      release: string
      channel: Channel
      /** 강제 지정으로 정해졌는지 */
      pinned: boolean
      /** 버킷 계산을 했으면 0~9999 */
      bucket: number | null
      /** 대상(켜진 대상 또는 고정 대상)으로 정해졌으면 그 이름 */
      segment: string | null
    }

/** 런타임마다 구현이 다른 것 (CloudFront: require('crypto'), Node: node:crypto) */
export interface EdgeDeps {
  /** 문자열의 SHA-256을 16진수로 */
  sha256(input: string): string
}

/** viewer-request가 요청에 붙인 내부 헤더 값. 없으면 undefined */
export interface ResponseInput {
  cookies: Record<string, string | undefined>
  ip: string
  userAgent: string
  acceptLanguage: string
  /** 카나리가 진행 중이다 (x-canary-active) */
  active?: string | undefined
  /** 카나리 중에 화면을 루트에서 받았다 (x-canary-root) */
  root?: string | undefined
  release: string | undefined
  channel: string | undefined
  /** 강제 지정 쿠키로 정해졌으면 '1' */
  pinned?: string | undefined
  segment?: string | undefined
}

export interface ResponseResult {
  /** 응답에 손댈 것이 있는지. false면 응답을 그대로 둔다 (카나리가 없을 때) */
  touched: boolean
  cookie: { name: string; value: string; attributes: string } | null
  /** 덮어쓸 Cache-Control. null이면 건드리지 않는다. 루트 응답은 건드리지 않는다 */
  cacheControl: string | null
  /** 릴리스 ID. 루트면 'root' */
  release: string | null
  channel: string | null
  /** 강제 지정 쿠키로 정해졌는지. 쿠키가 HttpOnly라 앱 JS가 직접 볼 수 없어 헤더로 알려 준다 */
  pinned: boolean
  segment: string | null
}
