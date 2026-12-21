import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { extractOptions } from '@kkanari/edge'
import { buildTemplate, resourceName } from '../aws/cloudformation.js'
import { validateConfig } from '../core/config.js'
import type { CliEnv, ExtraCommand } from './extra.js'
import { resolveMetrics, type EnvVar, type MetricsSetup } from './init-metrics.js'

/** `kkanari link`가 채우기 전까지 설정 파일에 들어 있는 자리 표시 값 */
export const PLACEHOLDER_KVS_ARN = 'arn:aws:cloudfront::000000000000:key-value-store/REPLACE_ME'
export const PLACEHOLDER_DISTRIBUTION_ID = 'REPLACE_ME'

type Framework = 'vite' | 'next'
type PackageManager = 'pnpm' | 'yarn' | 'npm'

const CONFIG_FILE = 'kkanari.config.ts'
const STACK_FILE = 'kkanari-stack.json'
const WORKFLOW_DIR = '.github/workflows'
const VALUE_FLAGS = ['app', 'region', 'bucket', 'framework', 'github', 'metrics', 'sentry-org', 'sentry-project', 'datadog-app-id', 'datadog-site', 'cw-namespace', 'metrics-url'] as const

const USAGE =
  '사용법: kkanari init [--app <이름>] [--region <리전>] [--bucket <버킷>] [--framework vite|next] [--github <org/repo>]\n' +
  '                    [--metrics sentry|datadog-rum|cloudwatch|http|none] [--with-distribution] [--print] [--force]'

/**
 * 새 프로젝트에 필요한 파일을 만든다.
 * 오류 수집 도구만 묻는다(물을 수 있을 때). 나머지는 플래그와 package.json에서 정한다.
 *
 *   kkanari.config.ts, kkanari-stack.json(CloudFormation), .github/workflows/canary-{deploy,control,tick}.yml
 *
 * AWS는 건드리지 않는다. 스택 배포는 사용자가 한다.
 */
export const init: ExtraCommand = async (env: CliEnv) => {
  const fail = (message: string): number => {
    if (env.json) env.result({ ok: false, exitCode: 2, message })
    else env.out(`오류: ${message}\n${USAGE}`)
    return 2
  }

  const values: Partial<Record<(typeof VALUE_FLAGS)[number], string>> = {}
  for (const name of VALUE_FLAGS) {
    const v = env.flags[name]
    if (v === undefined || v === false) continue
    if (typeof v !== 'string' || v.trim() === '') return fail(`--${name}에는 값이 필요하다 (--${name}=<값> 형태로 적는다)`)
    values[name] = v.trim()
  }

  // 폴더 이름에서 온 기본값은 쓸 수 있는 글자로 다듬는다. 직접 준 이름은 다듬지 않고 거절한다
  const app = values.app ?? resourceName(basename(env.cwd).toLowerCase())
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/.test(app)) return fail('--app은 영문·숫자·-만, 40자 이내로 적는다')
  const region = values.region ?? (process.env.AWS_REGION || 'ap-northeast-2')
  if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(region)) return fail(`--region이 AWS 리전 이름이 아니다: ${region}`)
  const bucket = values.bucket ?? `${app.toLowerCase()}-releases`
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return fail(`--bucket이 S3 버킷 이름 규칙에 맞지 않는다: ${bucket}`)
  if (values.framework !== undefined && values.framework !== 'vite' && values.framework !== 'next') {
    return fail("--framework는 'vite' 또는 'next'여야 한다")
  }
  const framework: Framework = (values.framework as Framework | undefined) ?? detectFramework(env.cwd)
  const github = values.github
  if (github !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(github)) return fail('--github는 org/repo 형태로 적는다')
  const withDistribution = env.flags['with-distribution'] === true
  const force = env.flags.force === true
  const pm = detectPackageManager(env.cwd)

  const raw = {
    app,
    provider: { type: 'aws', region, bucket, kvsArn: PLACEHOLDER_KVS_ARN },
    build: buildSettings(framework, pm),
    routing: routingSettings(framework),
  }
  const validated = validateConfig(raw)
  if (!validated.ok) return fail(validated.errors.map((e) => `${e.path}: ${e.message}`).join(', '))

  // 스택을 다시 만들어도 비밀값은 그대로 둔다. 바뀌면 쿠키 없는 방문자의 배정이 다시 섞인다
  const stackPath = join(env.cwd, STACK_FILE)
  const secret = existingSecret(stackPath) ?? randomBytes(16).toString('hex')
  const template = buildTemplate(validated.config, {
    secret,
    withDistribution,
    ...(github ? { githubRepository: github } : {}),
  })

  if (env.flags.print === true) {
    if (env.json) env.result(template)
    else env.out(JSON.stringify(template, null, 2))
    return 0
  }

  const pkg = readJson(join(env.cwd, 'package.json'))
  const deps = { ...(pkg?.dependencies as object | undefined), ...(pkg?.devDependencies as object | undefined) }
  const metrics = await resolveMetrics(env, { app, deps })
  if ('error' in metrics) return fail(metrics.error)

  const files: [string, string][] = [
    [CONFIG_FILE, configFile({ app, region, bucket, framework, pm, metrics })],
    [STACK_FILE, JSON.stringify(template, null, 2) + '\n'],
    [`${WORKFLOW_DIR}/kkanari-deploy.yml`, deployWorkflow(env.cwd, pm, region)],
    [`${WORKFLOW_DIR}/kkanari-control.yml`, controlWorkflow(env.cwd, pm, region)],
    [`${WORKFLOW_DIR}/kkanari-tick.yml`, tickWorkflow(env.cwd, pm, region, metrics.envVars)],
  ]
  const written: string[] = []
  const skipped: string[] = []
  for (const [path, content] of files) {
    const abs = join(env.cwd, path)
    if (existsSync(abs) && !force) {
      skipped.push(path)
      continue
    }
    if (!env.dryRun) {
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    written.push(path)
  }

  if (env.json) {
    env.result({
      ok: true,
      written,
      skipped,
      metrics: { choice: metrics.choice, how: metrics.how, envVars: metrics.envVars.map((v) => v.name), placeholders: metrics.placeholders },
      ...(env.dryRun ? { dryRun: true } : {}),
    })
    return 0
  }

  for (const path of written) env.out(`${env.dryRun ? '만들 파일' : '만듦'}    ${path}`)
  for (const path of skipped) env.out(`건너뜀  ${path} (이미 있다. 덮어쓰려면 --force)`)
  const how = { flag: '--metrics', asked: '고름', detected: 'package.json에서 찾음', default: '찾지 못함' }[metrics.how]
  env.out(`오류 수집 도구: ${metrics.choice === 'none' ? '안 씀 — 비율을 올릴 때마다 사람이 승인한다' : metrics.choice} (${how})`)
  if (skipped.includes(CONFIG_FILE)) env.out('  설정 파일을 건너뛰어 이 선택은 반영되지 않았다')
  for (const p of metrics.placeholders) env.out(`  아직 채우지 않은 값: ${p} — ${CONFIG_FILE}에서 채운다`)
  for (const n of metrics.notes) env.out(`  참고: ${n}`)

  const stack = `${app}-canary`
  const x = execPrefix(pm)
  const steps = [
    `스택을 배포한다${github ? ' (계정에 GitHub OIDC 공급자가 이미 있어야 한다)' : ''}\n` +
      `     aws cloudformation deploy --template-file ${STACK_FILE} --stack-name ${stack} --capabilities CAPABILITY_NAMED_IAM --region ${region}`,
    `설정 파일의 provider를 채운다\n     ${x} kkanari link --stack ${stack}`,
    withDistribution
      ? null
      : `스택 output의 함수 두 개(ViewerRequestFunctionArn, ViewerResponseFunctionArn)를 배포의 기본 캐시 동작에 연결한다\n` +
        `     배포까지 새로 만들려면 --with-distribution으로 다시 만든다`,
    `빌드 플러그인을 넣는다. 자산 주소가 릴리스 폴더(/releases/<id>/)를 가리키게 한다\n` +
      (framework === 'next'
        ? `     next.config의 설정을 @kkanari/next의 withCanary()로 감싼다 (output: 'export')`
        : `     vite.config의 plugins에 @kkanari/vite의 canary()를 넣는다`),
    github
      ? `GitHub 저장소 변수에 역할 ARN을 넣는다 (스택 output의 DeployRoleArn, ControlRoleArn)\n` +
        `     KKANARI_DEPLOY_ROLE, KKANARI_CONTROL_ROLE\n` +
        `     저장소 설정 → Environments에 두 환경을 만들고 배포 브랜치를 main으로 제한한다\n` +
        `       production    수동 제어용. 승인자를 지정한다\n` +
        `       kkanari-tick  예약 tick용. 승인자를 두지 않는다`
      : `GitHub 저장소 변수 KKANARI_DEPLOY_ROLE, KKANARI_CONTROL_ROLE에 역할 ARN을 넣는다\n` +
        `     역할까지 만들려면 --github <org/repo>로 다시 만든다`,
    metricsStep(metrics),
    `첫 배포를 한다. 첫 릴리스는 바로 stable이 된다\n     ${x} kkanari deploy`,
  ].filter((s): s is string => s !== null)

  env.out('')
  env.out('다음 순서')
  steps.forEach((s, i) => env.out(`  ${i + 1}. ${s}`))
  env.out('')
  env.out('이미 운영 중인 배포에 붙이는 방법은 docs/adoption.md를 본다')
  return 0
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function detectFramework(cwd: string): Framework {
  const pkg = readJson(join(cwd, 'package.json'))
  const deps = { ...(pkg?.dependencies as object | undefined), ...(pkg?.devDependencies as object | undefined) }
  return 'next' in deps ? 'next' : 'vite'
}

function detectPackageManager(cwd: string): PackageManager {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn'
  return 'npm'
}

/** 이미 만든 스택 파일이 있으면 함수 코드에 박힌 비밀값을 꺼낸다 */
function existingSecret(stackPath: string): string | null {
  const resources = readJson(stackPath)?.Resources as Record<string, { Properties?: { FunctionCode?: unknown } }> | undefined
  const code = resources?.ViewerRequestFunction?.Properties?.FunctionCode
  if (typeof code !== 'string') return null
  const secret = extractOptions(code)?.secret
  return typeof secret === 'string' && /^[A-Za-z0-9]{16,64}$/.test(secret) ? secret : null
}

function execPrefix(pm: PackageManager): string {
  return pm === 'pnpm' ? 'pnpm exec' : pm === 'yarn' ? 'yarn' : 'npx'
}

function buildSettings(framework: Framework, pm: PackageManager): { command: string; outDir: string } {
  return { command: pm === 'npm' ? 'npm run build' : `${pm} build`, outDir: framework === 'next' ? 'out' : 'dist' }
}

function routingSettings(framework: Framework): { mode: 'spa' } | { mode: 'static'; trailingSlash: boolean } {
  return framework === 'next' ? { mode: 'static', trailingSlash: false } : { mode: 'spa' }
}

function configFile(o: { app: string; region: string; bucket: string; framework: Framework; pm: PackageManager; metrics: MetricsSetup }): string {
  const build = buildSettings(o.framework, o.pm)
  const routing =
    o.framework === 'next'
      ? `  // Next.js static export. /products → /products.html
  // next.config에서 trailingSlash: true를 쓰면 여기도 true로 맞춘다
  routing: { mode: 'static', trailingSlash: false },`
      : `  // 확장자 없는 경로는 모두 index.html로 간다
  routing: { mode: 'spa' },`
  return `import { defineConfig } from '@kkanari/cli'

export default defineConfig({
  // 알림과 상태 출력에 쓰는 이름
  app: '${o.app}',

  provider: {
    type: 'aws',
    region: '${o.region}',
    bucket: '${o.bucket}',
    // 아래 두 값은 \`kkanari link --stack ${o.app}-canary\`가 채운다
    kvsArn: '${PLACEHOLDER_KVS_ARN}',
    distributionId: '${PLACEHOLDER_DISTRIBUTION_ID}',
  },

  // KKANARI_BASE, KKANARI_RELEASE 환경변수와 함께 실행된다. 빌드 플러그인이 이 값을 읽는다
  build: {
    command: '${build.command}',
    outDir: '${build.outDir}',
    // exclude: ['**/*.map'],
  },

  // routing·sticky는 엣지 함수(${STACK_FILE})에도 박힌다. 바꾸면 함수도 다시 배포해야 한다. \`kkanari doctor\`가 차이를 알려 준다
${routing}

${o.metrics.source}

  // notify: { slack: { webhookEnv: 'SLACK_WEBHOOK_URL' } },
})
`
}

// ───────────────────────── 워크플로 ─────────────────────────

const PERMISSIONS = `permissions:
  id-token: write
  contents: read`

/** checkout → 패키지 설치 → AWS 역할 받기 */
function setupSteps(cwd: string, pm: PackageManager, region: string, roleVar: string): string {
  const lock = pm === 'pnpm' ? 'pnpm-lock.yaml' : pm === 'yarn' ? 'yarn.lock' : 'package-lock.json'
  const hasLock = existsSync(join(cwd, lock))
  const install =
    pm === 'pnpm'
      ? 'pnpm install --frozen-lockfile'
      : pm === 'yarn'
        ? existsSync(join(cwd, '.yarnrc.yml'))
          ? 'yarn install --immutable'
          : 'yarn install --frozen-lockfile'
        : hasLock
          ? 'npm ci'
          : 'npm install'
  const lines = ['      - uses: actions/checkout@v4']
  // 버전은 package.json의 packageManager 항목에서 읽는다
  if (pm === 'pnpm') lines.push('      - uses: pnpm/action-setup@v4')
  lines.push('      - uses: actions/setup-node@v4', '        with:', '          node-version: 22')
  if (hasLock) lines.push(`          cache: ${pm}`)
  lines.push(
    `      - run: ${install}`,
    '      - uses: aws-actions/configure-aws-credentials@v4',
    '        with:',
    `          role-to-assume: \${{ vars.${roleVar} }}`,
    `          aws-region: ${region}`,
  )
  return lines.join('\n')
}

function deployWorkflow(cwd: string, pm: PackageManager, region: string): string {
  return `# main에 올라오면 빌드해서 올리고 카나리를 시작한다.
# 저장소 변수 KKANARI_DEPLOY_ROLE에 배포 역할 ARN을 넣어 둔다.
name: kkanari-deploy

on:
  push:
    branches: [main]

${PERMISSIONS}

# 배포가 겹치지 않게 차례로 돌린다
concurrency:
  group: kkanari-deploy
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
${setupSteps(cwd, pm, region, 'KKANARI_DEPLOY_ROLE')}
      # 다른 canary가 진행 중이면 올리지 않고 성공으로 끝낸다. 롤아웃이 끝난 뒤 다음 머지가 최신 커밋을 내보낸다
      - run: ${execPrefix(pm)} kkanari deploy --json --if-busy=skip
${runEnv('        ', [])}`
}

function controlWorkflow(cwd: string, pm: PackageManager, region: string): string {
  return `# 비율 조정·승인·롤백을 손으로 실행한다.
# production 환경을 거치므로 환경 보호 규칙(승인자)을 걸 수 있다.
# 저장소 변수 KKANARI_CONTROL_ROLE에 제어 역할 ARN을 넣어 둔다.
name: kkanari-control

on:
  workflow_dispatch:
    inputs:
      action:
        description: 실행할 명령
        type: choice
        required: true
        options: [set, approve, promote, rollback, revert, pause, resume, notify-test]
      percent:
        description: set일 때 canary 비율(%)
        type: string
        required: false
      reason:
        description: rollback·revert·pause의 사유
        type: string
        required: false

${PERMISSIONS}

jobs:
  control:
    runs-on: ubuntu-latest
    environment: production
    steps:
${setupSteps(cwd, pm, region, 'KKANARI_CONTROL_ROLE')}
      # 입력값은 환경변수로만 넘긴다. 명령줄에 바로 끼워 넣으면 스크립트 주입이 된다
      - name: kkanari
        env:
          ACTION: \${{ inputs.action }}
          PERCENT: \${{ inputs.percent }}
          REASON: \${{ inputs.reason }}
          SLACK_WEBHOOK_URL: \${{ secrets.SLACK_WEBHOOK_URL }}
        run: |
          set -euo pipefail
          args=()
          case "$ACTION" in
            set)
              case "$PERCENT" in
                '' | *[!0-9.]*) echo "set에는 숫자 percent가 필요하다" >&2; exit 2 ;;
              esac
              args=(set "$PERCENT")
              ;;
            approve | promote | resume)
              args=("$ACTION")
              ;;
            rollback | revert | pause)
              args=("$ACTION")
              if [ -n "$REASON" ]; then args+=("--reason=$REASON"); fi
              ;;
            notify-test)
              args=(notify --test)
              ;;
            *)
              echo "모르는 명령이다: $ACTION" >&2; exit 2
              ;;
          esac
          ${execPrefix(pm)} kkanari "\${args[@]}"
`
}

/** kkanari 실행 단계의 env. 알림 웹훅은 항상, 지표 공급자의 키는 있을 때만 넘긴다 */
function runEnv(indent: string, envVars: EnvVar[]): string {
  const lines = [
    `${indent}# 저장소 Secrets에 같은 이름으로 넣어 둔다. 비어 있으면 그 기능만 꺼진다`,
    `${indent}env:`,
    `${indent}  # 알림 (설정 파일의 notify.slack을 켰을 때). \`kkanari notify --test\`로 확인한다`,
    `${indent}  SLACK_WEBHOOK_URL: \${{ secrets.SLACK_WEBHOOK_URL }}`,
    ...(envVars.length ? [`${indent}  # 지표 공급자 (자동 롤백)`] : []),
    ...envVars.map((v) => `${indent}  ${v.name}: \${{ secrets.${v.name} }}`),
  ]
  return lines.join('\n') + '\n'
}

function tickWorkflow(cwd: string, pm: PackageManager, region: string, envVars: EnvVar[]): string {
  const env = runEnv('        ', envVars)
  return `# 5분마다 지표를 보고 한 단계 올리거나 롤백한다. 카나리가 없으면 아무것도 하지 않는다.
# 자동 롤백이 일어나면 종료 코드 5로 끝나 작업이 실패로 표시된다. 일부러 그렇게 둔다.
# 저장소 변수 KKANARI_CONTROL_ROLE에 제어 역할 ARN을 넣어 둔다.
name: kkanari-tick

on:
  schedule:
    - cron: '*/5 * * * *'
  workflow_dispatch:

${PERMISSIONS}

# tick이 겹치지 않게 한다. 앞의 것이 끝나야 다음이 돈다
concurrency:
  group: kkanari-tick
  cancel-in-progress: false

jobs:
  tick:
    runs-on: ubuntu-latest
    # 제어 역할은 이 환경과 production에서만 받을 수 있다. 저장소 설정에서 kkanari-tick 환경을 만들고
    # 배포 브랜치를 main으로 제한한다 (승인자는 두지 않는다. 자동 롤백이 기다리면 안 된다)
    environment: kkanari-tick
    steps:
${setupSteps(cwd, pm, region, 'KKANARI_CONTROL_ROLE')}
      - run: ${execPrefix(pm)} kkanari tick
${env}`
}

/** 다음 순서 안내에 넣을 "오류 수집 도구 연결" 단계 */
function metricsStep(m: MetricsSetup): string | null {
  if (m.choice === 'none') {
    return `비율은 사람이 올린다. 카나리 배포 뒤 확인하고 \`kkanari approve\`, 문제가 있으면 \`kkanari rollback\`\n     나중에 자동 롤백을 켜려면 docs/metrics.md를 본다`
  }
  const lines = ['오류 수집 도구에 릴리스 ID를 넘긴다 (자동 롤백에 필요)']
  if (m.appSnippet) lines.push(...m.appSnippet.split('\n').map((l) => `       ${l}`))
  if (m.envVars.length) {
    lines.push('     tick·watch가 도는 곳(GitHub 저장소 Secrets, 로컬 환경변수)에 넣는다')
    for (const v of m.envVars) lines.push(`       ${v.name}  ${v.description}`)
  }
  if (m.choice === 'cloudwatch') lines.push('     배포·제어 역할에는 CloudWatch 지표 읽기 권한이 이미 들어 있다')
  return lines.join('\n')
}
