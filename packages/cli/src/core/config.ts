import { createHash } from 'node:crypto'
import {
  DEFAULT_ALWAYS_STABLE,
  DEFAULT_STABLE_USER_AGENTS,
  PROTO,
  buildFunctionCode,
  isSegmentName,
  parseCidr,
  type EdgeOptions,
  type SegmentRule, globMatch } from '@kkanari/edge'

// ───────────────────────── 사용자가 쓰는 형태 ─────────────────────────

export type Duration = `${number}${'s' | 'm' | 'h' | 'd'}`

export interface CanaryConfig {
  /** 앱 이름. 알림과 상태 출력에 쓴다 */
  app: string
  provider: AwsProvider
  build: BuildConfig
  /** 화면 주소 규칙. 지금은 SPA(확장자 없는 주소 → index.html)만 지원한다 */
  routing?: RoutingConfig
  sticky?: StickyConfig
  /**
   * 대상 정의. 이름 → 조건(IP 대역, User-Agent, 헤더, 쿠키 중 하나라도 맞으면).
   * rollout.steps[].segments로 켜고, `kkanari fix <대상> <릴리스>`로 고정한다.
   * 엣지 함수 옵션에 들어가므로 IaC 모듈 변수 segments와 같아야 한다.
   */
  segments?: Record<string, SegmentRule>
  /** 생략하면 deploy는 initialWeight로 시작하고 이후는 전부 수동이다 */
  rollout?: RolloutConfig
  /** 생략하면 자동 롤백이 없다 */
  guard?: GuardConfig
  notify?: NotifyConfig
  retention?: RetentionConfig
  /**
   * 롤백을 어떻게 할지.
   * fast: true면 롤백할 때 그 릴리스의 첫 화면(index.html)을 사내 배포의 것으로 덮어쓴다. 새로 여는 화면이 몇 초 안에 사내 배포가 된다.
   * 꺼 두면(기본값) KVS가 엣지에 퍼지는 대로, 약 45초에 걸쳐 꺼진다. 어느 쪽이든 롤백은 된다.
   * 켜려면 제어 역할에 권한이 하나 더 필요하다(Terraform 모듈의 fast_rollback = true). 켠 뒤에 올린 릴리스부터 듣는다
   */
  rollback?: { fast?: boolean }
}

export interface AwsProvider {
  type: 'aws'
  region: string
  bucket: string
  kvsArn: string
  /** doctor·attach가 쓴다. 일상 명령에는 필요 없다 */
  distributionId?: string
  /** 버킷 안의 도구 폴더 이름. 카나리 릴리스가 `<prefix>/<id>/`에 올라간다. 기본값 '_kk' */
  prefix?: string
  /** 사이트 주소(https://shop.example.com). 시작한 카나리가 방문자에게 나가는지 확인할 때 쓴다 */
  siteUrl?: string
  /**
   * `/<prefix>/_canary/now`로 지금 상태(카나리 ID, 비율, 만료, 대상 이름)를 공개할지. 기본값 true.
   * 화면과 스케줄러가 비싼 KVS API 대신 이 주소를 읽는다. 엣지 함수 옵션에 들어간다
   */
  publicStatus?: boolean
  /** KVS 키 이름. 기본값 'state'. KVS 하나를 여러 앱이 쓰면 앱마다 다르게 준다 */
  key?: string
}

export interface BuildConfig {
  /** KKANARI_BASE, KKANARI_RELEASE 환경변수와 함께 실행된다 */
  command: string
  outDir: string
  /** 릴리스 ID 생성. 기본값은 git 짧은 해시 7자 */
  releaseId?: () => string | Promise<string>
  /** 업로드에서 뺄 파일 glob. 예: ['**\/*.map'] */
  exclude?: string[]
  /**
   * 빌드 명령에 AWS 자격 증명 환경변수를 넘길지. 기본값 false.
   * 넘기면 빌드에 쓰는 npm 패키지도 배포 권한을 읽을 수 있다. 빌드가 AWS를 직접 불러야 할 때만 켠다
   */
  passAwsCredentials?: boolean
}

export interface RoutingConfig {
  /**
   * 무엇을 나누는가. 생략하면 'spa'.
   * - 'spa': 내 사이트의 화면(HTML). 뽑힌 방문자에게 새 index.html을 준다
   * - 'files': 고정 주소의 파일. 남의 사이트가 `<script src>`로 불러 가는 SDK처럼 HTML이 내 것이 아닐 때 쓴다
   * Next.js static export('static')는 아직 지원하지 않는다
   */
  mode?: 'spa' | 'files'
  /** mode가 'files'일 때 비율로 나눌 주소. 예: ['/v1/payment.js']. 빌드 결과 폴더에 같은 경로로 있어야 한다 */
  files?: string[]
  /** 확장자가 있어도 화면으로 볼 주소 glob. 예: '/user/*' */
  pagePatterns?: string[]
  /** 항상 버킷 루트에서 주는 주소 glob. 기본값은 robots.txt, sitemap, /.well-known */
  alwaysStable?: string[]
}

export interface StickyConfig {
  /** 기본값 '__cv' */
  cookie?: string
  /** 기본값 30 */
  maxAgeDays?: number
  /** 이 User-Agent(부분 문자열)는 항상 stable. 기본값은 주요 검색·미리보기 봇. []면 끈다 */
  stableUserAgents?: string[]
}

export interface RolloutConfig {
  /** 기본 일정. `--plan`을 주지 않으면 이것을 따른다 */
  steps?: RolloutStep[]
  /**
   * 이름 붙인 일정. `kkanari canary --plan <이름>`으로 고른다.
   * 이름은 영문 소문자·숫자·- 24자 이내이고 'default'는 쓸 수 없다(기본 일정을 가리킨다)
   */
  plans?: Record<string, RolloutStep[]>
  /** steps가 없을 때 카나리의 시작 비율. 기본값 5 */
  initialWeight?: number
  /**
   * 카나리의 유효 시간. 지나면 엣지가 카나리를 끄고 모두 버킷 루트를 받는다. 기본값 '30m', false면 끈다.
   * 자동 진행(스케줄러나 `kkanari watch`)이 10분마다 다시 늘린다. 아무것도 돌지 않으면 이 시간 뒤에 저절로 꺼진다.
   * 비율을 바꾸면(`set`) 다시 이만큼 늘어난다
   */
  lease?: Duration | false
}

export interface RolloutStep {
  /**
   * 0 초과 100 이하. 뒤 단계일수록 커야 한다. 100이면 promote와 같다.
   * segments가 있으면 생략(0)하거나 앞 단계와 같아도 된다
   */
  weight?: number
  /** 이 단계부터 켜는 대상. 켜진 대상은 이후 단계에도 이어진다 */
  segments?: string[]
  /** 이 단계에 머무는 최소 시간. 마지막 단계에서는 무시한다 */
  pause?: Duration
  /** true면 이 단계로 들어가기 전에 `kkanari approve`를 기다린다. 첫 단계에 두면 0%로 올려 두고 기다린다 */
  approval?: boolean
}

export interface GuardConfig {
  provider: MetricProviderConfig
  rules: GuardRule[]
  /** canary 표본이 이보다 적으면 통과시키지 않는다(단계를 올리지 않는다). 기본값 200 */
  minSamples?: number
  /** 지표를 보는 구간. 'rollout'(기본)은 카나리 시작부터 지금까지 */
  window?: Duration | 'rollout'
  /** 실패 판정에 요구하는 신뢰 수준. 기본값 0.95 */
  confidence?: number
  /** 기본값 'rollback'. 'pause'는 진행만 멈추고 알린다 */
  onFail?: 'rollback' | 'pause'
  /** canary가 이만큼 계속 "표본 부족"이면 알린다. 기본값 '1h' */
  insufficientAlert?: Duration
}

export type GuardRule =
  /**
   * 카나리 오류율이 나머지(전체 − 카나리)보다 maxIncrease(0.5 = 50%) 넘게 높으면 실패.
   * 카나리 오류율이 minErrorRate(기본 0.005) 미만이면 통과로 본다.
   * 나머지 표본이 minSamples보다 적으면 판정하지 않는다. 그때도 보호받으려면 max 규칙을 함께 둔다
   */
  | { metric: 'errorRate'; compare: 'rest'; maxIncrease: number; minErrorRate?: number }
  /** 카나리 오류율이 max를 넘으면 실패 */
  | { metric: 'errorRate'; max: number }

export type MetricProviderConfig =
  | { type: 'sentry'; org: string; project: string; tokenEnv?: string; host?: string; environment?: string }
  | DatadogRumConfig
  | CloudWatchMetricsConfig
  | HttpMetricsConfig
  /** MetricProvider를 default export하는 파일 경로 (설정 파일 기준 상대 경로) */
  | { type: 'custom'; module: string }

/**
 * Datadog RUM. 앱에서 `datadogRum.init({ version: release })`로 릴리스 ID를 넘긴다.
 * 표본 = 세션 수, 오류 = 오류가 하나라도 난 세션 수
 */
export interface DatadogRumConfig {
  type: 'datadog-rum'
  applicationId: string
  /** Datadog 사이트. 기본값 'datadoghq.com'. 예: 'datadoghq.eu', 'us5.datadoghq.com', 'ap1.datadoghq.com' */
  site?: string
  /** 기본값 'DD_API_KEY' */
  apiKeyEnv?: string
  /** 기본값 'DD_APP_KEY'. rum_apps_read 권한이 있어야 한다 */
  appKeyEnv?: string
  /** 릴리스로 거르는 검색어. `{release}`가 릴리스 ID로 바뀐다. 기본값 'version:{release}' */
  versionQuery?: string
  /** 검색어에 덧붙일 조건. 예: 'env:production' */
  extraQuery?: string
}

/**
 * CloudWatch 지표. 표본과 오류 지표를 합산한다. 앱이 같은 지표를 릴리스 차원이 붙은 것(카나리)과
 * 붙지 않은 것(전체) 두 벌로 남겨야 한다. CloudWatch는 "이 차원을 뺀 나머지"를 조회할 수 없다.
 * CloudWatch RUM의 기본 지표에는 버전 차원이 없어서 직접 남긴 지표(PutMetricData, 로그 지표 필터 등)를 쓴다.
 */
export interface CloudWatchMetricsConfig {
  type: 'cloudwatch'
  namespace: string
  /** 표본(세션·페이지뷰) 수 지표 이름 */
  samplesMetric: string
  /** 오류 지표 이름 */
  errorsMetric: string
  /** 릴리스 ID가 들어 있는 차원 이름. 기본값 'Release' */
  releaseDimension?: string
  /** 함께 걸 고정 차원. 예: { Environment: 'production' } */
  dimensions?: Record<string, string>
  /**
   * 오류 지표가 무엇을 세는가. 기본값 'sessions'(오류가 난 표본 수).
   * 'events'면 오류 횟수로 보고 표본 수를 넘지 않게 자른다 (세션당 여러 번 나는 오류가 과장된다)
   */
  errorsAre?: 'sessions' | 'events'
  /** 기본값은 provider.region */
  region?: string
}

/**
 * 직접 만든 HTTP 엔드포인트. 사내 로그·다른 도구를 연결할 때 쓴다.
 * GET <url>?release=<id>&since=<ISO>&until=<ISO> → { "samples": 1234, "errored": 5 }
 * release 없이 부르면 전체(모든 릴리스와 릴리스 ID가 없는 화면)를 돌려줘야 한다
 */
export interface HttpMetricsConfig {
  type: 'http'
  url: string
  /** 요청 헤더. 값은 환경변수 이름이다. 예: { Authorization: 'METRICS_TOKEN' } */
  headersEnv?: Record<string, string>
}

export interface NotifyConfig {
  slack?: { webhookEnv: string }
  /** 이벤트 JSON을 그대로 POST한다 */
  webhook?: { urlEnv: string }
}

export interface RetentionConfig {
  /** prune이 남길 최근 릴리스 수. 기본값 10 */
  keep?: number
  /** 최근 이 기간 안에 stable·canary였던 릴리스는 keep과 상관없이 남긴다. 기본값 7 */
  minAgeDays?: number
}

export function defineConfig(config: CanaryConfig): CanaryConfig {
  return config
}

// ───────────────────────── 기본값을 채운 형태 ─────────────────────────

export interface ResolvedConfig {
  app: string
  provider: Required<Omit<AwsProvider, 'distributionId' | 'siteUrl'>> & { distributionId: string | null; siteUrl: string | null }
  build: { command: string; outDir: string; releaseId: (() => string | Promise<string>) | null; exclude: string[]; passAwsCredentials: boolean }
  routing: {
    mode: 'spa' | 'files'
    /** 비율로 나눌 고정 주소. 'spa'면 비어 있다 */
    files: string[]
    pagePatterns: string[]
    alwaysStable: string[]
  }
  sticky: { cookie: string; maxAgeDays: number; stableUserAgents: string[] }
  segments: Record<string, SegmentRule>
  rollout: { steps: ResolvedStep[]; plans: Record<string, ResolvedStep[]>; initialWeight: number; /** 유효 시간(밀리초). 끄면 null */ leaseMs: number | null }
  guard: ResolvedGuard | null
  notify: NotifyConfig
  retention: { keep: number; minAgeDays: number }
  rollback: { fast: boolean }
}

export interface ResolvedStep {
  weight: number
  /** 이 단계에서 켜져 있는 대상 (앞 단계에서 켠 것 포함) */
  segments: string[]
  /** 밀리초 */
  pauseMs: number
  approval: boolean
}

export interface ResolvedGuard {
  provider: MetricProviderConfig
  rules: GuardRule[]
  minSamples: number
  /** 밀리초. null이면 카나리 시작부터 */
  windowMs: number | null
  confidence: number
  onFail: 'rollback' | 'pause'
  insufficientAlertMs: number
}

export interface ConfigError {
  path: string
  message: string
}

export type ValidateResult = { ok: true; config: ResolvedConfig } | { ok: false; errors: ConfigError[] }

const DURATION_RE = /^(\d+(?:\.\d+)?)(s|m|h|d)$/
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const

export function parseDuration(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const m = DURATION_RE.exec(value)
  if (!m) return null
  return Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS]
}

/** weight는 소수 둘째 자리까지 (버킷이 10000칸이다) */
export function isValidWeight(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100 && Math.abs(n * 100 - Math.round(n * 100)) < 1e-9
}

// 한 칸짜리 이름만 받는다. `/`가 있으면 엣지 함수가 첫 칸만 비교해 내부 파일(_canary/…)을 막지 못한다
const PREFIX_RE = /^[A-Za-z0-9_-]+$/
const COOKIE_RE = /^[A-Za-z0-9_-]{1,32}$/
const PLAN_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/
/** `--plan`을 주지 않은 카나리의 일정 이름. 설정의 `rollout.steps`를 가리킨다 */
export const DEFAULT_PLAN = 'default'
/**
 * 엣지 함수 실행량 한도 안에 들도록 정한 상한 (2026-12-22 CloudFront TestFunction 실측).
 * 모든 대상이 켜지고 어디에도 맞지 않는 방문자가 최악이다. 비싼 것은 IP 대역 해석이다:
 * 대상 6개 + 대역 20개 + 정규식 6개는 통과, IPv4 대역만 24개면 RangeError: Instruction limit exceeded.
 * 실패 지점의 절반인 12개로 둔다. 정규식은 10개도 통과했다
 */
export const MAX_SEGMENTS = 6
export const MAX_SEGMENT_CIDRS = 12
/** pagePatterns + alwaysStable. 요청마다 주소와 하나씩 비교한다 */
export const MAX_PATH_GLOBS = 50
/** mode 'files'에서 나눌 수 있는 주소 수. 함수 코드에 그대로 들어간다 */
export const MAX_SPLIT_FILES = 10
/** 방문자 ID 비밀값 길이 (Terraform random_id 16바이트의 hex, init이 만드는 값과 같다) */
const SECRET_LENGTH = 32
/** 설정 파일에 자격증명을 적지 못하게 한다. 토큰은 환경변수 이름으로만 받는다 */
const SECRET_KEY_RE = /(secret|password|token|accesskey|credential|apikey|privatekey)$/i

/**
 * skipEdgeSize: 엣지 함수를 실제로 만들어 크기를 재는 검사를 건너뛴다.
 * 스케줄러(Lambda)는 함수를 만들지 않고, 묶인 코드에는 함수 틀 파일도 없다
 */
export function validateConfig(raw: unknown, opts: { skipEdgeSize?: boolean } = {}): ValidateResult {
  const errors: ConfigError[] = []
  const err = (path: string, message: string) => void errors.push({ path, message })

  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  const str = (v: unknown, path: string): string => {
    if (typeof v === 'string' && v.trim() !== '') return v
    err(path, '비어 있지 않은 문자열이어야 한다')
    return ''
  }
  const strList = (v: unknown, path: string, fallback: string[]): string[] => {
    if (v === undefined) return fallback
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[]
    err(path, '문자열 배열이어야 한다')
    return fallback
  }
  const known = (obj: Record<string, unknown>, path: string, keys: string[]) => {
    for (const k of Object.keys(obj)) {
      const at = path ? `${path}.${k}` : k
      if (SECRET_KEY_RE.test(k) && typeof obj[k] === 'string') {
        err(at, '설정 파일에 자격증명을 적을 수 없다. 환경변수 이름(…Env)으로 넘긴다')
      } else if (!keys.includes(k)) {
        err(at, '알 수 없는 항목이다')
      }
    }
  }

  if (!isObj(raw)) return { ok: false, errors: [{ path: '', message: '설정은 객체여야 한다' }] }
  known(raw, '', ['app', 'provider', 'build', 'routing', 'sticky', 'segments', 'rollout', 'guard', 'notify', 'retention', 'rollback'])

  const app = str(raw.app, 'app')

  // provider
  const p = isObj(raw.provider) ? raw.provider : (err('provider', '필수 항목이다'), {})
  known(p, 'provider', ['type', 'region', 'bucket', 'kvsArn', 'distributionId', 'prefix', 'key', 'siteUrl', 'publicStatus'])
  if (isObj(raw.provider) && p.type !== 'aws') err('provider.type', "'aws'만 지원한다")
  const prefix = p.prefix === undefined ? '_kk' : str(p.prefix, 'provider.prefix')
  // 진행 상태는 `<key>.run`에 적는다. 점을 허용하면 한 앱의 `state.run`이 다른 앱의 진행 상태 키와 겹친다
  const key = p.key === undefined ? 'state' : str(p.key, 'provider.key')
  if (key && !PREFIX_RE.test(key)) err('provider.key', "영문·숫자·-·_만 쓴다. '.'은 쓸 수 없다 (예: 'state', 'shop-state')")
  if (prefix && !PREFIX_RE.test(prefix)) err('provider.prefix', "영문·숫자·-·_만 쓴 한 칸짜리 이름이어야 한다. '/'는 쓸 수 없다 (예: '_kk', '_kk-admin')")
  const kvsArn = str(p.kvsArn, 'provider.kvsArn')
  if (kvsArn && !/^arn:aws[a-z-]*:cloudfront::\d{12}:key-value-store\/.+/.test(kvsArn)) {
    err('provider.kvsArn', 'CloudFront KeyValueStore ARN이 아니다')
  }
  const provider: ResolvedConfig['provider'] = {
    type: 'aws',
    region: str(p.region, 'provider.region'),
    bucket: str(p.bucket, 'provider.bucket'),
    kvsArn,
    distributionId: p.distributionId === undefined ? null : str(p.distributionId, 'provider.distributionId'),
    prefix,
    key,
    siteUrl: null,
    publicStatus: true,
  }
  if (p.siteUrl !== undefined) {
    const u = str(p.siteUrl, 'provider.siteUrl')
    if (u && !/^https:\/\/[^/\s?#]+$/.test(u)) err('provider.siteUrl', "'https://shop.example.com'처럼 경로 없이 적는다")
    else provider.siteUrl = u
  }
  if (p.publicStatus !== undefined) {
    if (typeof p.publicStatus !== 'boolean') err('provider.publicStatus', '불리언이어야 한다')
    else provider.publicStatus = p.publicStatus
  }

  // build
  const b = isObj(raw.build) ? raw.build : (err('build', '필수 항목이다'), {})
  known(b, 'build', ['command', 'outDir', 'releaseId', 'exclude', 'passAwsCredentials'])
  if (b.releaseId !== undefined && typeof b.releaseId !== 'function') err('build.releaseId', '함수여야 한다')
  const build: ResolvedConfig['build'] = {
    command: str(b.command, 'build.command'),
    outDir: str(b.outDir, 'build.outDir'),
    releaseId: typeof b.releaseId === 'function' ? (b.releaseId as () => string) : null,
    exclude: strList(b.exclude, 'build.exclude', []),
    passAwsCredentials: b.passAwsCredentials === true,
  }

  // routing
  const r = raw.routing === undefined ? { mode: 'spa' } : isObj(raw.routing) ? raw.routing : (err('routing', '객체여야 한다'), {})
  known(r, 'routing', ['mode', 'files', 'trailingSlash', 'pagePatterns', 'alwaysStable'])
  if (r.mode === 'static' || r.trailingSlash !== undefined) {
    err('routing.mode', "Next.js static export('static')는 아직 지원하지 않는다. 'spa'나 'files'를 쓴다")
  } else if (r.mode !== undefined && r.mode !== 'spa' && r.mode !== 'files') err('routing.mode', "'spa'나 'files'여야 한다 (생략하면 'spa')")
  const mode: 'spa' | 'files' = r.mode === 'files' ? 'files' : 'spa'
  const fileList = strList(r.files, 'routing.files', [])
  if (mode === 'files') {
    if (!fileList.length) err('routing.files', "mode가 'files'면 나눌 주소를 하나 이상 적는다. 예: ['/v1/payment.js']")
    if (fileList.length > MAX_SPLIT_FILES) err('routing.files', `${MAX_SPLIT_FILES}개까지다 (엣지 함수 크기 한도)`)
    if (new Set(fileList).size !== fileList.length) err('routing.files', '같은 주소가 두 번 있다')
    fileList.forEach((f, i) => {
      const at = `routing.files[${i}]`
      if (!/^\/[A-Za-z0-9._~\-/]+$/.test(f) || f.endsWith('/') || f.includes('//') || f.split('/').some((seg) => seg === '.' || seg === '..')) {
        err(at, "'/v1/payment.js'처럼 '/'로 시작하는 정확한 주소여야 한다. 쿼리, *, 인코딩한 글자는 쓸 수 없다")
      } else if (f.length > 120) err(at, '120자까지다')
      else if (/\.html?$/i.test(f)) err(at, "HTML은 'files'로 나누지 않는다. 내 사이트의 화면은 mode 'spa'로 나눈다")
    })
    fileList.forEach((f, i) => {
      if (prefix && (f === `/${prefix}` || f.startsWith(`/${prefix}/`))) err(`routing.files[${i}]`, `도구 폴더(/${prefix}/) 안의 주소는 쓸 수 없다`)
    })
    if (r.pagePatterns !== undefined) err('routing.pagePatterns', "mode가 'files'면 쓰지 않는다. 화면은 건드리지 않는다")
  } else if (r.files !== undefined) {
    err('routing.files', "mode가 'files'일 때만 쓴다")
  }
  const routing: ResolvedConfig['routing'] = {
    mode,
    files: mode === 'files' ? fileList : [],
    pagePatterns: strList(r.pagePatterns, 'routing.pagePatterns', []),
    alwaysStable: strList(r.alwaysStable, 'routing.alwaysStable', DEFAULT_ALWAYS_STABLE),
  }
  // 엣지는 alwaysStable에 걸린 주소를 나누지 않고 기존 파일을 준다. 나누겠다고 적은 주소가 거기 걸리면 카나리가 한 명에게도 나가지 않는다
  routing.files.forEach((f, i) => {
    const hit = routing.alwaysStable.find((g) => globMatch(g, f))
    if (hit) err(`routing.files[${i}]`, `routing.alwaysStable의 '${hit}'에 걸린다. 그 주소는 항상 기존 파일이 나가서 카나리가 나가지 않는다. 둘 중 하나에서 뺀다`)
  })
  if (routing.pagePatterns.length + routing.alwaysStable.length > MAX_PATH_GLOBS) {
    err('routing', `pagePatterns와 alwaysStable은 합쳐 ${MAX_PATH_GLOBS}개까지다 (엣지 함수 실행량 한도)`)
  }
  for (const key of ['pagePatterns', 'alwaysStable'] as const) {
    routing[key].forEach((g, i) => {
      if (!g.startsWith('/')) err(`routing.${key}[${i}]`, "'/'로 시작해야 한다")
    })
  }

  // sticky
  const s = raw.sticky === undefined ? {} : isObj(raw.sticky) ? raw.sticky : (err('sticky', '객체여야 한다'), {})
  known(s, 'sticky', ['cookie', 'maxAgeDays', 'stableUserAgents'])
  const cookie = s.cookie === undefined ? '__cv' : str(s.cookie, 'sticky.cookie')
  if (cookie && !COOKIE_RE.test(cookie)) err('sticky.cookie', '영문·숫자·-·_ 32자 이내여야 한다')
  let maxAgeDays = 30
  if (s.maxAgeDays !== undefined) {
    if (typeof s.maxAgeDays === 'number' && Number.isInteger(s.maxAgeDays) && s.maxAgeDays >= 1 && s.maxAgeDays <= 400) {
      maxAgeDays = s.maxAgeDays
    } else err('sticky.maxAgeDays', '1~400 사이의 정수여야 한다')
  }
  const sticky: ResolvedConfig['sticky'] = {
    cookie,
    maxAgeDays,
    stableUserAgents: strList(s.stableUserAgents, 'sticky.stableUserAgents', DEFAULT_STABLE_USER_AGENTS).map((u) =>
      u.toLowerCase(),
    ),
  }

  // segments
  const segments: Record<string, SegmentRule> = {}
  if (raw.segments !== undefined) {
    if (!isObj(raw.segments)) err('segments', '객체여야 한다')
    else {
      const names = Object.keys(raw.segments)
      if (names.length > MAX_SEGMENTS) err('segments', `대상은 ${MAX_SEGMENTS}개까지다 (엣지 함수 코드 크기 한도)`)
      let cidrs = 0
      for (const name of names) {
        const at = `segments.${name}`
        if (!isSegmentName(name)) {
          err(at, '이름은 영문 소문자·숫자·- 24자 이내여야 한다')
          continue
        }
        const d = raw.segments[name]
        if (!isObj(d)) {
          err(at, '객체여야 한다')
          continue
        }
        known(d, at, ['ip', 'userAgent', 'header', 'cookie'])
        const rule: SegmentRule = {}
        if (d.ip !== undefined) {
          const ips = strList(d.ip, `${at}.ip`, [])
          ips.forEach((c, i) => {
            if (typeof c === 'string' && c.indexOf(':') >= 0) {
              err(`${at}.ip[${i}]`, 'IPv6 대역은 지원하지 않는다. IPv6로 접속하는 사용자는 헤더나 쿠키 조건으로 구분한다')
            } else if (!parseCidr(c)) err(`${at}.ip[${i}]`, "'203.0.113.0/24' 같은 IPv4 CIDR이어야 한다")
          })
          cidrs += ips.length
          if (ips.length) rule.ip = ips
        }
        if (d.userAgent !== undefined) {
          const ua = str(d.userAgent, `${at}.userAgent`)
          if (ua.length > 200) err(`${at}.userAgent`, '200자 이내여야 한다')
          try {
            new RegExp(ua, 'i')
            if (ua) rule.userAgent = ua
          } catch {
            err(`${at}.userAgent`, '정규식으로 읽을 수 없다')
          }
        }
        for (const kind of ['header', 'cookie'] as const) {
          const v = d[kind]
          if (v === undefined) continue
          if (!isObj(v) || typeof v.name !== 'string' || typeof v.value !== 'string' || !v.value) {
            err(`${at}.${kind}`, "{ name: '…', value: '…' } 모양이어야 한다")
            continue
          }
          const nameRe = kind === 'header' ? /^[A-Za-z0-9-]{1,64}$/ : COOKIE_RE
          if (!nameRe.test(v.name)) err(`${at}.${kind}.name`, '영문·숫자·- 이름이어야 한다')
          rule[kind] = { name: kind === 'header' ? v.name.toLowerCase() : v.name, value: v.value }
        }
        if (!rule.ip && !rule.userAgent && !rule.header && !rule.cookie) {
          err(at, 'ip, userAgent, header, cookie 중 하나는 있어야 한다')
        }
        segments[name] = rule
      }
      if (cidrs > MAX_SEGMENT_CIDRS) err('segments', `IP 대역은 모두 합쳐 ${MAX_SEGMENT_CIDRS}개까지다`)
    }
  }

  // rollout
  const rollout: ResolvedConfig['rollout'] = { steps: [], plans: {}, initialWeight: 5, leaseMs: 30 * 60_000 }
  if (raw.rollout !== undefined) {
    if (!isObj(raw.rollout)) err('rollout', '객체여야 한다')
    else {
      known(raw.rollout, 'rollout', ['steps', 'plans', 'initialWeight', 'lease'])
      const ro = raw.rollout
      if (ro.lease === false) rollout.leaseMs = null
      else if (ro.lease !== undefined) {
        const ms = parseDuration(ro.lease)
        // 엣지에 퍼지는 데 1~2분이 걸린다. 그보다 짧으면 시작하자마자 꺼진다
        if (ms === null || ms < 5 * 60_000) err('rollout.lease', "'30m'이나 '24h' 같은 형식으로 5분 이상이어야 한다. 끄려면 false")
        else rollout.leaseMs = ms
      }
      if (ro.initialWeight !== undefined) {
        if (isValidWeight(ro.initialWeight)) rollout.initialWeight = ro.initialWeight
        else err('rollout.initialWeight', '0~100 사이여야 한다 (소수 둘째 자리까지)')
      }
      // 기본 일정과 이름 붙인 일정에 같은 규칙을 쓴다
      const resolveSteps = (list: unknown, path: string): ResolvedStep[] => {
        const out: ResolvedStep[] = []
        if (!Array.isArray(list) || list.length === 0) {
          err(path, '단계가 하나 이상 있어야 한다')
          return out
        }
        let prev = 0
        const active: string[] = []
        list.forEach((step: unknown, i: number) => {
          const at = `${path}[${i}]`
          if (!isObj(step)) return err(at, '객체여야 한다')
          known(step, at, ['weight', 'pause', 'approval', 'segments'])
          const added = step.segments === undefined ? [] : strList(step.segments, `${at}.segments`, [])
          added.forEach((name, j) => {
            if (!(name in segments)) err(`${at}.segments[${j}]`, `segments에 정의되지 않은 대상이다: ${name}`)
          })
          const fresh = added.filter((n) => !active.includes(n))
          if (added.length && !fresh.length) err(`${at}.segments`, '앞 단계에서 이미 켠 대상이다')
          let weight = 0
          if (step.weight === undefined && fresh.length) {
            weight = prev
          } else if (!isValidWeight(step.weight) || (step.weight <= 0 && !fresh.length)) {
            err(`${at}.weight`, '0 초과 100 이하여야 한다 (소수 둘째 자리까지). segments를 켜는 단계는 생략할 수 있다')
          } else {
            weight = step.weight
            if (fresh.length ? weight < prev : weight <= prev) {
              err(`${at}.weight`, fresh.length ? `앞 단계(${prev})보다 작을 수 없다` : `앞 단계(${prev})보다 커야 한다`)
            }
            prev = weight
          }
          active.push(...fresh)
          let pauseMs = 0
          if (step.pause !== undefined) {
            const ms = parseDuration(step.pause)
            if (ms === null) err(`${at}.pause`, "'30m', '1h', '1d' 같은 형식이어야 한다")
            else pauseMs = ms
          }
          if (step.approval !== undefined && typeof step.approval !== 'boolean') err(`${at}.approval`, '불리언이어야 한다')
          out.push({ weight, pauseMs, approval: step.approval === true, segments: [...active] })
        })
        return out
      }
      if (ro.steps !== undefined) rollout.steps = resolveSteps(ro.steps, 'rollout.steps')
      if (ro.plans !== undefined) {
        if (!isObj(ro.plans)) err('rollout.plans', '{ 이름: [단계, …] } 모양이어야 한다')
        else {
          for (const name of Object.keys(ro.plans)) {
            const at = `rollout.plans.${name}`
            if (name === DEFAULT_PLAN) err(at, `'${DEFAULT_PLAN}'는 이름으로 쓸 수 없다. 기본 일정은 rollout.steps에 적는다`)
            else if (!PLAN_NAME_RE.test(name)) err(at, '이름은 영문 소문자·숫자·- 24자 이내여야 한다 (첫 글자는 영문 소문자나 숫자)')
            else rollout.plans[name] = resolveSteps(ro.plans[name], at)
          }
        }
      }
    }
  }

  // guard
  let guard: ResolvedGuard | null = null
  if (raw.guard !== undefined) {
    if (!isObj(raw.guard)) err('guard', '객체여야 한다')
    else {
      const g = raw.guard
      known(g, 'guard', ['provider', 'rules', 'minSamples', 'window', 'confidence', 'onFail', 'insufficientAlert'])
      let mp: MetricProviderConfig = { type: 'custom', module: '' }
      if (!isObj(g.provider)) err('guard.provider', '필수 항목이다')
      else if (g.provider.type === 'sentry') {
        known(g.provider, 'guard.provider', ['type', 'org', 'project', 'tokenEnv', 'host', 'environment'])
        mp = {
          type: 'sentry',
          org: str(g.provider.org, 'guard.provider.org'),
          project: str(g.provider.project, 'guard.provider.project'),
          tokenEnv: typeof g.provider.tokenEnv === 'string' ? g.provider.tokenEnv : 'SENTRY_AUTH_TOKEN',
          host: typeof g.provider.host === 'string' ? g.provider.host : 'https://sentry.io',
          ...(typeof g.provider.environment === 'string' ? { environment: g.provider.environment } : {}),
        }
      } else if (g.provider.type === 'datadog-rum') {
        const p = g.provider
        known(p, 'guard.provider', ['type', 'applicationId', 'site', 'apiKeyEnv', 'appKeyEnv', 'versionQuery', 'extraQuery'])
        const opt = (k: string): string | undefined => (p[k] === undefined ? undefined : str(p[k], `guard.provider.${k}`))
        const versionQuery = opt('versionQuery')
        if (versionQuery !== undefined && !versionQuery.includes('{release}')) {
          err('guard.provider.versionQuery', '{release} 자리가 있어야 한다')
        }
        const site = opt('site')
        if (site !== undefined && !/^[a-z0-9.-]+$/.test(site)) err('guard.provider.site', "'datadoghq.com' 같은 사이트 이름이어야 한다")
        mp = {
          type: 'datadog-rum',
          applicationId: str(p.applicationId, 'guard.provider.applicationId'),
          site: site ?? 'datadoghq.com',
          apiKeyEnv: opt('apiKeyEnv') ?? 'DD_API_KEY',
          appKeyEnv: opt('appKeyEnv') ?? 'DD_APP_KEY',
          versionQuery: versionQuery ?? 'version:{release}',
          ...(opt('extraQuery') ? { extraQuery: opt('extraQuery') as string } : {}),
        }
      } else if (g.provider.type === 'cloudwatch') {
        const p = g.provider
        known(p, 'guard.provider', ['type', 'namespace', 'samplesMetric', 'errorsMetric', 'releaseDimension', 'dimensions', 'errorsAre', 'region'])
        let dimensions: Record<string, string> = {}
        if (p.dimensions !== undefined) {
          if (isObj(p.dimensions) && Object.values(p.dimensions).every((v) => typeof v === 'string')) {
            dimensions = p.dimensions as Record<string, string>
          } else err('guard.provider.dimensions', '{ 이름: 값 } 형태의 문자열 객체여야 한다')
        }
        if (p.errorsAre !== undefined && p.errorsAre !== 'sessions' && p.errorsAre !== 'events') {
          err('guard.provider.errorsAre', "'sessions' 또는 'events'여야 한다")
        }
        mp = {
          type: 'cloudwatch',
          namespace: str(p.namespace, 'guard.provider.namespace'),
          samplesMetric: str(p.samplesMetric, 'guard.provider.samplesMetric'),
          errorsMetric: str(p.errorsMetric, 'guard.provider.errorsMetric'),
          releaseDimension: p.releaseDimension === undefined ? 'Release' : str(p.releaseDimension, 'guard.provider.releaseDimension'),
          dimensions,
          errorsAre: p.errorsAre === 'events' ? 'events' : 'sessions',
          ...(p.region === undefined ? {} : { region: str(p.region, 'guard.provider.region') }),
        }
      } else if (g.provider.type === 'http') {
        const p = g.provider
        known(p, 'guard.provider', ['type', 'url', 'headersEnv'])
        const url = str(p.url, 'guard.provider.url')
        if (url && !/^https?:\/\//.test(url)) err('guard.provider.url', 'http:// 또는 https://로 시작해야 한다')
        let headersEnv: Record<string, string> = {}
        if (p.headersEnv !== undefined) {
          if (isObj(p.headersEnv) && Object.values(p.headersEnv).every((v) => typeof v === 'string')) {
            headersEnv = p.headersEnv as Record<string, string>
          } else err('guard.provider.headersEnv', '{ 헤더 이름: 환경변수 이름 } 형태여야 한다')
        }
        mp = { type: 'http', url, headersEnv }
      } else if (g.provider.type === 'custom') {
        known(g.provider, 'guard.provider', ['type', 'module'])
        mp = { type: 'custom', module: str(g.provider.module, 'guard.provider.module') }
      } else err('guard.provider.type', "'sentry', 'datadog-rum', 'cloudwatch', 'http', 'custom' 중 하나여야 한다")

      const rules: GuardRule[] = []
      if (!Array.isArray(g.rules) || g.rules.length === 0) err('guard.rules', '규칙이 하나 이상 있어야 한다')
      else {
        g.rules.forEach((rule: unknown, i: number) => {
          const at = `guard.rules[${i}]`
          const rate = (v: unknown, path: string) => {
            if (typeof v === 'number' && v >= 0 && v <= 1) return v
            err(path, '0~1 사이의 비율이어야 한다')
            return 0
          }
          if (!isObj(rule)) return err(at, '객체여야 한다')
          if (rule.metric === 'errorRate' && rule.compare === 'stable') {
            err(`${at}.compare`, "'stable'은 없어졌다. 'rest'로 바꾼다 (카나리를 뺀 나머지 전체와 비교한다)")
          } else if (rule.metric === 'errorRate' && rule.compare !== undefined) {
            known(rule, at, ['metric', 'compare', 'maxIncrease', 'minErrorRate'])
            if (rule.compare !== 'rest') err(`${at}.compare`, "'rest'여야 한다")
            if (typeof rule.maxIncrease !== 'number' || rule.maxIncrease < 0) err(`${at}.maxIncrease`, '0 이상의 수여야 한다')
            rules.push({
              metric: 'errorRate',
              compare: 'rest',
              maxIncrease: typeof rule.maxIncrease === 'number' ? rule.maxIncrease : 0,
              minErrorRate: rule.minErrorRate === undefined ? 0.005 : rate(rule.minErrorRate, `${at}.minErrorRate`),
            })
          } else if (rule.metric === 'errorRate') {
            known(rule, at, ['metric', 'max'])
            rules.push({ metric: 'errorRate', max: rate(rule.max, `${at}.max`) })
          } else if (rule.metric === 'newIssues') {
            err(`${at}.metric`, "'newIssues' 규칙은 아직 쓸 수 없다. 나머지를 전체에서 빼서 구하는데 오류 종류는 뺄 수 없다")
          } else err(`${at}.metric`, "'errorRate'여야 한다")
        })
      }

      let minSamples = 200
      if (g.minSamples !== undefined) {
        if (typeof g.minSamples === 'number' && Number.isInteger(g.minSamples) && g.minSamples >= 1) minSamples = g.minSamples
        else err('guard.minSamples', '1 이상의 정수여야 한다')
      }
      let windowMs: number | null = null
      if (g.window !== undefined && g.window !== 'rollout') {
        windowMs = parseDuration(g.window)
        if (windowMs === null || windowMs <= 0) err('guard.window', "'rollout' 또는 '10m' 같은 형식이어야 한다")
      }
      let confidence = 0.95
      if (g.confidence !== undefined) {
        if (typeof g.confidence === 'number' && g.confidence >= 0.5 && g.confidence < 1) confidence = g.confidence
        else err('guard.confidence', '0.5 이상 1 미만이어야 한다')
      }
      if (g.onFail !== undefined && g.onFail !== 'rollback' && g.onFail !== 'pause') err('guard.onFail', "'rollback' 또는 'pause'여야 한다")
      const durationOr = (v: unknown, path: string, fallback: number): number => {
        if (v === undefined) return fallback
        const ms = parseDuration(v)
        if (ms === null || ms <= 0) {
          err(path, "'1h', '7d' 같은 형식이어야 한다")
          return fallback
        }
        return ms
      }
      guard = {
        provider: mp,
        rules,
        minSamples,
        windowMs,
        confidence,
        onFail: g.onFail === 'pause' ? 'pause' : 'rollback',
        insufficientAlertMs: durationOr(g.insufficientAlert, 'guard.insufficientAlert', 3_600_000),
      }
    }
  }

  // notify
  const notify: NotifyConfig = {}
  if (raw.notify !== undefined) {
    if (!isObj(raw.notify)) err('notify', '객체여야 한다')
    else {
      known(raw.notify, 'notify', ['slack', 'webhook'])
      if (raw.notify.slack !== undefined) {
        if (!isObj(raw.notify.slack)) err('notify.slack', '객체여야 한다')
        else {
          known(raw.notify.slack, 'notify.slack', ['webhookEnv'])
          notify.slack = { webhookEnv: str(raw.notify.slack.webhookEnv, 'notify.slack.webhookEnv') }
        }
      }
      if (raw.notify.webhook !== undefined) {
        if (!isObj(raw.notify.webhook)) err('notify.webhook', '객체여야 한다')
        else {
          known(raw.notify.webhook, 'notify.webhook', ['urlEnv'])
          notify.webhook = { urlEnv: str(raw.notify.webhook.urlEnv, 'notify.webhook.urlEnv') }
        }
      }
    }
  }

  // rollback
  const rollback = { fast: false }
  if (raw.rollback !== undefined) {
    if (!isObj(raw.rollback)) err('rollback', '객체여야 한다')
    else {
      known(raw.rollback, 'rollback', ['fast'])
      if (raw.rollback.fast !== undefined && typeof raw.rollback.fast !== 'boolean') err('rollback.fast', 'true나 false여야 한다')
      else if (raw.rollback.fast === true && routing.mode === 'files') err('rollback.fast', "mode가 'files'면 아직 쓸 수 없다. 파일이 여러 개면 한 번에 바꿀 수 없다")
      else rollback.fast = raw.rollback.fast === true
    }
  }

  // retention
  const retention = { keep: 10, minAgeDays: 7 }
  if (raw.retention !== undefined) {
    if (!isObj(raw.retention)) err('retention', '객체여야 한다')
    else {
      known(raw.retention, 'retention', ['keep', 'minAgeDays'])
      for (const key of ['keep', 'minAgeDays'] as const) {
        const v = raw.retention[key]
        if (v === undefined) continue
        if (typeof v === 'number' && Number.isInteger(v) && v >= (key === 'keep' ? 1 : 0)) retention[key] = v
        else err(`retention.${key}`, key === 'keep' ? '1 이상의 정수여야 한다' : '0 이상의 정수여야 한다')
      }
    }
  }

  if (errors.length) return { ok: false, errors }
  const config: ResolvedConfig = { app, provider, build, routing, sticky, segments, rollout, guard, notify, retention, rollback }
  if (opts.skipEdgeSize) return { ok: true, config }
  // 옵션은 함수 코드에 그대로 박힌다. 개수 제한만으로는 10KB를 넘을 수 있어 실제로 만들어 본다
  try {
    buildFunctionCode('viewer-request', toEdgeOptions(config, 'x'.repeat(SECRET_LENGTH)))
  } catch (e) {
    return {
      ok: false,
      errors: [{ path: Object.keys(segments).length ? 'segments' : 'routing', message: `엣지 함수에 넣을 수 없다: ${(e as Error).message}` }],
    }
  }
  return { ok: true, config }
}

/** 설정 파일에서 엣지 함수 옵션을 만든다. attach·init·doctor(비교)가 쓴다 */
export function toEdgeOptions(config: ResolvedConfig, secret: string): EdgeOptions {
  return {
    proto: PROTO,
    key: config.provider.key,
    prefix: config.provider.prefix,
    id: configId(config),
    now: config.provider.publicStatus,
    pagePatterns: config.routing.pagePatterns,
    alwaysStable: config.routing.alwaysStable,
    cookie: config.sticky.cookie,
    maxAgeDays: config.sticky.maxAgeDays,
    secret,
    stableUserAgents: config.sticky.stableUserAgents,
    // 고정 주소 파일을 나누는 설치에만 있다 (IaC 모듈 변수 기본값과 맞춘다)
    ...(config.routing.files.length ? { files: config.routing.files } : {}),
    // 대상을 쓰지 않으면 칸을 뺀다 (IaC 모듈 변수 기본값과 맞춘다)
    ...(Object.keys(config.segments).length ? { segments: config.segments } : {}),
  }
}

/**
 * 설정 확인값. 앱 이름·KVS ARN·키의 SHA-256 앞 8자.
 * 엣지 함수에 넣어 두고 `_canary/now` 응답으로 돌려받아, 그 사이트의 함수가 이 설정으로 만든 것인지 본다
 */
export function configId(config: Pick<ResolvedConfig, 'app' | 'provider'>): string {
  return createHash('sha256').update(`${config.app}|${config.provider.kvsArn}|${config.provider.key}`).digest('hex').slice(0, 8)
}

/** 사내 배포가 바꾸는 파일의 S3 키. 'spa'는 루트의 index.html, 'files'는 나누는 주소들이다. finish가 이것이 바뀌었는지 본다 */
export function rootKeys(config: Pick<ResolvedConfig, 'routing'>): string[] {
  return config.routing.mode === 'files' ? config.routing.files.map((f) => f.slice(1)) : ['index.html']
}

/** 위 파일을 사람에게 말할 때의 이름 */
export function rootName(config: Pick<ResolvedConfig, 'routing'>): string {
  return config.routing.mode === 'files' ? config.routing.files.join(', ') : 'index.html'
}

/** "버킷 루트에 index.html" / "버킷에 /v1/payment.js". 있다·없다를 말할 때 쓴다 */
export function rootAt(config: Pick<ResolvedConfig, 'routing'>): string {
  return config.routing.mode === 'files' ? `버킷에 ${rootName(config)}` : '버킷 루트에 index.html'
}
