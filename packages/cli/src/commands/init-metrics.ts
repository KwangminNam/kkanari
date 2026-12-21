import type { CliEnv } from './extra.js'

/** init이 물어보는 오류 수집 도구. 'none'은 자동 롤백 없이 사람이 승인하며 올린다 */
export type MetricsChoice = 'sentry' | 'datadog-rum' | 'cloudwatch' | 'http' | 'none'

export const METRICS_CHOICES: MetricsChoice[] = ['sentry', 'datadog-rum', 'cloudwatch', 'http', 'none']

const LABELS: Record<MetricsChoice, string> = {
  sentry: 'Sentry',
  'datadog-rum': 'Datadog RUM',
  cloudwatch: 'CloudWatch 지표',
  http: '그 밖의 도구 (직접 만든 HTTP 엔드포인트)',
  none: '지금은 안 씀 (비율을 올릴 때마다 사람이 승인한다)',
}

/** package.json 의존성에서 쓰는 도구를 찾는다. 앞에 있을수록 우선 */
export function detectMetrics(deps: Record<string, unknown>): MetricsChoice[] {
  const names = Object.keys(deps)
  const found: MetricsChoice[] = []
  if (names.some((n) => n.startsWith('@sentry/'))) found.push('sentry')
  if (names.some((n) => n === '@datadog/browser-rum' || n === '@datadog/browser-rum-slim')) found.push('datadog-rum')
  if (names.includes('aws-rum-web')) found.push('cloudwatch')
  return found
}

export interface EnvVar {
  name: string
  description: string
}

export interface MetricsSetup {
  choice: MetricsChoice
  /** 어떻게 정했는지 (출력용) */
  how: 'flag' | 'asked' | 'detected' | 'default'
  /** 설정 파일의 rollout·guard 부분 (들여쓰기 포함) */
  source: string
  /** 앱에 넣을 코드 */
  appSnippet: string | null
  /** tick·watch가 도는 곳에 넣어야 할 환경변수 */
  envVars: EnvVar[]
  /** 아직 채우지 않은 값. 사람이 나중에 채워야 한다 */
  placeholders: string[]
  notes: string[]
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

function flag(env: CliEnv, name: string): string | undefined {
  const v = env.flags[name]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function lit(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/** 값을 플래그 → 질문 → 자리 표시 순으로 정한다 */
async function value(
  env: CliEnv,
  o: { flag: string; question: string; fallback: string; placeholder?: string; check?: (v: string) => string | null },
  placeholders: string[],
): Promise<string | { error: string }> {
  let v = flag(env, o.flag)
  if (v === undefined && env.prompt) v = await env.prompt.ask(o.question, o.fallback)
  if (v === undefined || v === '') v = o.placeholder ?? o.fallback
  if (o.placeholder !== undefined && v === o.placeholder) placeholders.push(`--${o.flag} (${o.question})`)
  else if (o.check) {
    const problem = o.check(v)
    if (problem) return { error: `--${o.flag}: ${problem}` }
  }
  return v
}

const ROLLOUT_GUARDED = `  // 단계별 진행. \`kkanari tick\`(예약 워크플로)·\`deploy --watch\`가 시간과 오류율을 보고 다음 단계로 올린다
  rollout: {
    steps: [
      { weight: 5, pause: '30m' },
      { weight: 25, pause: '1h' },
      // 100%로 올리기 전에 \`kkanari approve\`를 기다린다
      { weight: 100, approval: true },
    ],
  },`

const ROLLOUT_MANUAL = `  // 오류 수집 도구를 연결하지 않았다. 오류율을 자동으로 보지 않으므로
  // 비율을 올리기 전마다 사람이 확인하고 \`kkanari approve\`한다 (\`kkanari rollback\`으로 언제든 되돌린다)
  rollout: {
    steps: [
      { weight: 5 },
      { weight: 25, approval: true },
      { weight: 100, approval: true },
    ],
  },

  // 자동 롤백을 켜려면 guard를 넣는다. 도구별 설정: docs/metrics.md
  // guard: {
  //   provider: { type: 'cloudwatch', namespace: 'Shop/Web', samplesMetric: 'Sessions', errorsMetric: 'ErrorSessions' },
  //   rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
  // },`

function guardSource(provider: string, extraRules = ''): string {
  return `  // 자동 롤백. canary 오류율이 stable보다 통계적으로 확실히 높으면 되돌린다. 도구별 설정: docs/metrics.md
  guard: {
    provider: ${provider},
    rules: [
      { metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 },${extraRules}
    ],
    minSamples: 200,
  },`
}

/**
 * 오류 수집 도구를 정하고, 설정 파일에 넣을 내용과 안내를 만든다.
 * --metrics 플래그 → (물을 수 있으면) 질문 → package.json 감지 → 'none' 순이다.
 */
export async function resolveMetrics(
  env: CliEnv,
  o: { app: string; deps: Record<string, unknown> },
): Promise<MetricsSetup | { error: string }> {
  const detected = detectMetrics(o.deps)
  const flagged = flag(env, 'metrics')
  let choice: MetricsChoice
  let how: MetricsSetup['how']
  if (flagged !== undefined) {
    if (!(METRICS_CHOICES as string[]).includes(flagged)) {
      return { error: `--metrics는 ${METRICS_CHOICES.join(', ')} 중 하나여야 한다` }
    }
    choice = flagged as MetricsChoice
    how = 'flag'
  } else if (env.prompt) {
    const fallback = detected[0] ?? 'none'
    choice = await env.prompt.choose(
      '오류 수집 도구를 고른다. 자동 롤백에 쓴다',
      METRICS_CHOICES.map((value) => ({
        value,
        label: LABELS[value] + (detected.includes(value) ? ' (package.json에서 찾음)' : ''),
      })),
      fallback,
    )
    how = 'asked'
  } else if (detected[0]) {
    choice = detected[0]
    how = 'detected'
  } else {
    choice = 'none'
    how = 'default'
  }

  const placeholders: string[] = []
  const notes: string[] = []
  if (detected.length > 1 && how === 'detected') notes.push(`package.json에서 ${detected.map((d) => LABELS[d]).join(', ')}를 찾았다. ${LABELS[choice]}를 골랐다. 바꾸려면 --metrics`)

  switch (choice) {
    case 'sentry': {
      const org = await value(env, { flag: 'sentry-org', question: 'Sentry 조직(org) 슬러그', fallback: '', placeholder: 'my-org', check: (v) => (NAME_RE.test(v) ? null : '슬러그 형식이 아니다') }, placeholders)
      if (typeof org !== 'string') return org
      const project = await value(env, { flag: 'sentry-project', question: 'Sentry 프로젝트 슬러그', fallback: o.app, check: (v) => (NAME_RE.test(v) ? null : '슬러그 형식이 아니다') }, placeholders)
      if (typeof project !== 'string') return project
      return {
        choice,
        how,
        source: `${ROLLOUT_GUARDED}\n\n${guardSource(`{ type: 'sentry', org: ${lit(org)}, project: ${lit(project)} }`, "\n      // canary에만 새로 생긴 오류 종류가 있으면 실패. 아직 실제 Sentry로 검증하지 않아 기본으로 켜지 않는다.\n      // 켜면 stable의 최근 7일(issueBaseline) 오류와 비교한다\n      // { metric: 'newIssues', max: 0 },")}`,
        appSnippet: `import * as Sentry from '@sentry/react'   // 쓰는 SDK에 맞게
import { release } from '@kkanari/runtime'

Sentry.init({ dsn: '…', release })`,
        envVars: [{ name: 'SENTRY_AUTH_TOKEN', description: 'Sentry 인증 토큰 (세션·이슈를 읽을 수 있어야 한다)' }],
        placeholders,
        notes,
      }
    }
    case 'datadog-rum': {
      const appId = await value(env, { flag: 'datadog-app-id', question: 'Datadog RUM 애플리케이션 ID', fallback: '', placeholder: 'REPLACE_ME' }, placeholders)
      if (typeof appId !== 'string') return appId
      const site = await value(env, { flag: 'datadog-site', question: 'Datadog 사이트', fallback: 'datadoghq.com', check: (v) => (/^[a-z0-9.-]+$/.test(v) ? null : "'datadoghq.com' 같은 사이트 이름이어야 한다") }, placeholders)
      if (typeof site !== 'string') return site
      notes.push('Datadog 연동은 아직 실제 계정으로 확인하지 않았다. 버전 검색어와 오류 종류 속성 이름은 docs/metrics.md를 보고 맞춘다')
      return {
        choice,
        how,
        source: `${ROLLOUT_GUARDED}\n\n${guardSource(`{ type: 'datadog-rum', applicationId: ${lit(appId)}${site === 'datadoghq.com' ? '' : `, site: ${lit(site)}`} }`)}`,
        appSnippet: `import { datadogRum } from '@datadog/browser-rum'
import { release } from '@kkanari/runtime'

datadogRum.init({ applicationId: ${lit(appId)}, clientToken: '…', site: ${lit(site)}, version: release })`,
        envVars: [
          { name: 'DD_API_KEY', description: 'Datadog API 키' },
          { name: 'DD_APP_KEY', description: 'Datadog 애플리케이션 키 (rum_apps_read 권한)' },
        ],
        placeholders,
        notes,
      }
    }
    case 'cloudwatch': {
      const namespace = await value(env, { flag: 'cw-namespace', question: 'CloudWatch 지표 네임스페이스', fallback: `${o.app}/Web`, check: (v) => (/^[^:]{1,255}$/.test(v) && !v.startsWith('AWS/') ? null : "'AWS/'로 시작할 수 없고 255자 이내여야 한다") }, placeholders)
      if (typeof namespace !== 'string') return namespace
      if (detected.includes('cloudwatch')) {
        notes.push('CloudWatch RUM의 기본 지표에는 버전 차원이 없어 그대로는 쓸 수 없다. 릴리스 차원이 붙은 지표를 따로 남긴다 (docs/metrics.md)')
      }
      return {
        choice,
        how,
        source: `${ROLLOUT_GUARDED}\n\n${guardSource(`{ type: 'cloudwatch', namespace: ${lit(namespace)}, samplesMetric: 'Sessions', errorsMetric: 'ErrorSessions' }`)}`,
        appSnippet: `// ${namespace} 네임스페이스에 Release 차원(값: @kkanari/runtime의 release)을 붙여 두 지표를 남긴다
//   Sessions       표본(세션) 하나마다 1
//   ErrorSessions  오류가 난 세션 하나마다 1
// PutMetricData, CloudWatch Logs 지표 필터, EMF 중 편한 것으로. 예시: docs/metrics.md`,
        envVars: [],
        placeholders,
        notes,
      }
    }
    case 'http': {
      const url = await value(env, { flag: 'metrics-url', question: '지표 엔드포인트 주소 (https://…)', fallback: '', placeholder: 'https://metrics.example.com/kkanari', check: (v) => (/^https?:\/\//.test(v) ? null : 'http:// 또는 https://로 시작해야 한다') }, placeholders)
      if (typeof url !== 'string') return url
      return {
        choice,
        how,
        source: `${ROLLOUT_GUARDED}\n\n${guardSource(`{\n      type: 'http',\n      url: ${lit(url)},\n      // headersEnv: { Authorization: 'KKANARI_METRICS_TOKEN' },   // 헤더 값은 환경변수에서 읽는다\n    }`)}`,
        appSnippet: `// GET <url>?release=<id>&since=<ISO>&until=<ISO>
// → { "samples": 4812, "errored": 10, "issueIds": [] }  를 돌려주는 엔드포인트를 둔다 (docs/metrics.md)`,
        envVars: [],
        placeholders,
        notes,
      }
    }
    case 'none':
      return {
        choice,
        how,
        source: ROLLOUT_MANUAL,
        appSnippet: null,
        envVars: [],
        placeholders,
        notes: [...notes, '오류 수집 도구 없이도 비율 조정, 미리 보기, 전환, 롤백은 모두 된다. 판단만 사람이 한다'],
      }
  }
}
