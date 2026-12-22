import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OPTIONS_PLACEHOLDER, PROTO, defaultEdgeOptions, extractOptions } from '@kkanari/edge'
import { createJiti } from 'jiti'
import { describe, expect, it } from 'vitest'
import { buildTemplate } from '../src/aws/cloudformation.js'
import type { CliEnv } from '../src/commands/extra.js'
import { PLACEHOLDER_KVS_ARN, init } from '../src/commands/init.js'
import { toEdgeOptions, validateConfig } from '../src/core/config.js'
import { resolveConfig } from './helpers.js'

const SECRET = '0123456789abcdef0123456789abcdef'
const TERRAFORM = fileURLToPath(new URL('../../../infra/terraform/', import.meta.url))

type Resource = { Type: string; Properties: Record<string, any> }
type Template = { Resources: Record<string, Resource>; Outputs: Record<string, unknown> }

function template(opts: { withDistribution?: boolean; githubRepository?: string } = {}, config = resolveConfig()): Template {
  return buildTemplate(config, { secret: SECRET, withDistribution: false, ...opts }) as unknown as Template
}
const types = (t: Template) => Object.values(t.Resources).map((r) => r.Type).sort()
const statements = (role: Resource): any[] => role.Properties.Policies[0].PolicyDocument.Statement
const flat = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
/** 이 action을 허용하는 문장들의 리소스 */
const resourcesFor = (role: Resource, action: string): string[] =>
  statements(role)
    .filter((s) => flat(s.Action).includes(action))
    .flatMap((s) => flat(s.Resource))

describe('CloudFormation 템플릿', () => {
  it('기본은 KVS와 함수 두 개만 만든다', () => {
    const t = template()
    expect(types(t)).toEqual(['AWS::CloudFront::Function', 'AWS::CloudFront::Function', 'AWS::CloudFront::KeyValueStore'])
    expect(Object.keys(t.Outputs).sort()).toEqual(['KvsArn', 'ViewerRequestFunctionArn', 'ViewerResponseFunctionArn'])
  })
  it('viewer-request에만 KVS를 연결하고 둘 다 바로 게시한다', () => {
    const { ViewerRequestFunction: req, ViewerResponseFunction: res } = template().Resources
    expect(req!.Properties.AutoPublish).toBe(true)
    expect(res!.Properties.AutoPublish).toBe(true)
    expect(req!.Properties.FunctionConfig).toMatchObject({
      Runtime: 'cloudfront-js-2.0',
      KeyValueStoreAssociations: [{ KeyValueStoreARN: { 'Fn::GetAtt': ['Kvs', 'Arn'] } }],
    })
    expect(res!.Properties.FunctionConfig.Runtime).toBe('cloudfront-js-2.0')
    expect(res!.Properties.FunctionConfig.KeyValueStoreAssociations).toBeUndefined()
    expect(typeof req!.Properties.FunctionConfig.Comment).toBe('string')
  })
  it('함수 코드에 설정 파일의 옵션이 박힌다', () => {
    const config = resolveConfig({
      provider: { type: 'aws', region: 'ap-northeast-2', bucket: 'b-releases', kvsArn: PLACEHOLDER_KVS_ARN, prefix: 'web/r', key: 'shop' },
      routing: { mode: 'static', trailingSlash: true, pagePatterns: ['/v1.0/**'] },
      sticky: { cookie: '__x', maxAgeDays: 7, stableUserAgents: ['GoogleBot'] },
    })
    const t = template({}, config)
    for (const id of ['ViewerRequestFunction', 'ViewerResponseFunction']) {
      const code: string = t.Resources[id]!.Properties.FunctionCode
      expect(code).not.toContain(OPTIONS_PLACEHOLDER)
      expect(extractOptions(code)).toEqual(toEdgeOptions(config, SECRET))
    }
    const request: string = t.Resources.ViewerRequestFunction!.Properties.FunctionCode
    expect(request.startsWith("import cf from 'cloudfront';")).toBe(true)
    expect(extractOptions(request)).toMatchObject({ proto: PROTO, prefix: 'web/r', key: 'shop', secret: SECRET })
  })
  it('--with-distribution이면 버킷·OAC·배포·버킷 정책을 더한다', () => {
    const t = template({ withDistribution: true })
    expect(types(t)).toEqual([
      'AWS::CloudFront::Distribution',
      'AWS::CloudFront::Function',
      'AWS::CloudFront::Function',
      'AWS::CloudFront::KeyValueStore',
      'AWS::CloudFront::OriginAccessControl',
      'AWS::S3::Bucket',
      'AWS::S3::BucketPolicy',
    ])
    expect(Object.keys(t.Outputs)).toEqual(expect.arrayContaining(['BucketName', 'DistributionId', 'DistributionDomainName']))
    expect(t.Resources.Bucket!.Properties).toMatchObject({
      BucketName: 'shop-releases',
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      VersioningConfiguration: { Status: 'Enabled' },
    })
    const behavior = t.Resources.Distribution!.Properties.DistributionConfig.DefaultCacheBehavior
    expect(behavior).toMatchObject({
      ViewerProtocolPolicy: 'redirect-to-https',
      Compress: true,
      CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
    })
    expect(behavior.FunctionAssociations.map((f: { EventType: string }) => f.EventType)).toEqual(['viewer-request', 'viewer-response'])
  })
  it('버킷 정책은 배포에게 릴리스 폴더 읽기만 허용한다', () => {
    const statement = template({ withDistribution: true }).Resources.BucketPolicy!.Properties.PolicyDocument.Statement
    expect(statement).toHaveLength(2)
    expect(statement[0]).toMatchObject({ Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject' })
    expect(JSON.stringify(statement[0].Resource)).toContain(':s3:::shop-releases/releases/*')
    expect(JSON.stringify(statement[0].Condition.StringEquals['AWS:SourceArn'])).toContain('distribution/${Distribution}')
  })
  it('배포·제어 역할은 guard용 CloudWatch 지표를 읽을 수 있다 (deploy --watch, tick)', () => {
    const t = template({ withDistribution: true, githubRepository: 'my-org/shop' }).Resources
    for (const name of ['DeployRole', 'ControlRole']) {
      const statements = t[name]!.Properties.Policies[0].PolicyDocument.Statement
      expect(statements, name).toContainEqual({ Sid: 'ReadGuardMetrics', Effect: 'Allow', Action: 'cloudwatch:GetMetricData', Resource: '*' })
    }
  })
  it('버킷은 버전 관리를 켜고, 이전 버전은 30일 뒤 지운다 (외부 검토 17번)', () => {
    const bucket = template({ withDistribution: true }).Resources.Bucket!.Properties
    expect(bucket.VersioningConfiguration).toEqual({ Status: 'Enabled' })
    expect(bucket.LifecycleConfiguration.Rules).toEqual([
      { Id: 'kkanari-expire-noncurrent', Status: 'Enabled', NoncurrentVersionExpiration: { NoncurrentDays: 30 }, ExpiredObjectDeleteMarker: true },
    ])
  })
  it('진행 상태와 릴리스 메타데이터는 함수가 빠져도 CloudFront로 나가지 않는다', () => {
    const [, deny] = template({ withDistribution: true }).Resources.BucketPolicy!.Properties.PolicyDocument.Statement
    expect(deny).toMatchObject({ Effect: 'Deny', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject' })
    const resources = JSON.stringify(deny.Resource)
    expect(resources).toContain('shop-releases/releases/_canary/*')
    expect(resources).toContain('shop-releases/releases/*/_release.json')
    // 404 페이지와 stable 미러의 화면 파일은 막지 않는다
    expect(resources).not.toContain('_stable')
    expect(resources).not.toContain('.html')
  })
  it('404 페이지 연결은 static 라우팅에만 넣는다', () => {
    const errors = (mode: 'spa' | 'static') =>
      template({ withDistribution: true }, resolveConfig({ routing: { mode } })).Resources.Distribution!.Properties.DistributionConfig
        .CustomErrorResponses
    expect(errors('spa')).toBeUndefined()
    expect(errors('static')).toEqual(
      [403, 404].map((ErrorCode) => ({ ErrorCode, ResponseCode: 404, ResponsePagePath: '/releases/_stable/404.html', ErrorCachingMinTTL: 10 })),
    )
  })
  it('--github이면 배포·제어 역할을 더한다', () => {
    const t = template({ githubRepository: 'my-org/shop' })
    expect(types(t).filter((x) => x === 'AWS::IAM::Role')).toHaveLength(2)
    expect(Object.keys(t.Outputs)).toEqual(expect.arrayContaining(['DeployRoleArn', 'ControlRoleArn']))
    expect(t.Resources.Bucket).toBeUndefined()

    const trust = (id: string) => t.Resources[id]!.Properties.AssumeRolePolicyDocument.Statement[0]
    expect(JSON.stringify(trust('DeployRole').Principal)).toContain('oidc-provider/token.actions.githubusercontent.com')
    expect(trust('DeployRole').Condition.StringEquals['token.actions.githubusercontent.com:sub']).toEqual(['repo:my-org/shop:ref:refs/heads/main'])
    // 제어 역할은 두 환경에서만 받는다. main의 아무 작업이나 받으면 승인을 우회한다 (외부 검토 11번)
    expect(trust('ControlRole').Condition.StringEquals['token.actions.githubusercontent.com:sub']).toEqual([
      'repo:my-org/shop:environment:production',
      'repo:my-org/shop:environment:kkanari-tick',
    ])
  })
  it('tick 워크플로는 kkanari-tick 환경을 쓴다 (제어 역할을 받으려면 필요하다)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kkanari-tickenv-'))
    const lines: string[] = []
    const never = () => {
      throw new Error('쓰지 않는다')
    }
    await init({ cwd: dir, positionals: [], flags: { app: 'shop', github: 'my-org/shop' }, json: false, yes: false, dryRun: false, configPath: never, loadConfig: never, createCtx: never, out: (t) => void lines.push(t), result: () => {}, confirm: never })
    expect(readFileSync(join(dir, '.github/workflows/kkanari-tick.yml'), 'utf8')).toMatch(/^\s+environment: kkanari-tick$/m)
    expect(readFileSync(join(dir, '.github/workflows/kkanari-control.yml'), 'utf8')).toMatch(/^\s+environment: production$/m)
    expect(lines.join('\n')).toContain('kkanari-tick  예약 tick용')
  })
  it('배포 역할은 릴리스 폴더에 새 파일만 쓴다 (덮어쓰기는 정책이 막는다, 외부 검토 4번)', () => {
    const statements = template({ githubRepository: 'my-org/shop' }).Resources.DeployRole!.Properties.Policies[0].PolicyDocument.Statement
    const release = statements.find((st: { Sid: string }) => st.Sid === 'NewReleaseObjectsOnly')
    expect(release).toMatchObject({ Action: 's3:PutObject', Condition: { Null: { 's3:if-none-match': 'false' } } })
    // 조건 없는 PutObject는 진행 상태와 미러에만
    const unconditional = statements.filter((st: { Action: unknown; Condition?: unknown }) => [st.Action].flat().includes('s3:PutObject') && !st.Condition)
    expect(JSON.stringify(unconditional.map((st: { Resource: unknown }) => st.Resource))).toMatch(/_canary\/\*.*_stable\/\*/)
    expect(JSON.stringify(unconditional.map((st: { Resource: unknown }) => st.Resource))).not.toContain('releases/*"')
  })
  it('배포 역할은 릴리스 폴더에 쓰고 stable 미러만 지운다', () => {
    const role = template({ githubRepository: 'my-org/shop' }).Resources.DeployRole!
    expect(resourcesFor(role, 's3:PutObject').join()).toContain('shop-releases/releases/*')
    expect(resourcesFor(role, 's3:DeleteObject').every((r) => r.includes('/releases/_stable/*'))).toBe(true)
    expect(resourcesFor(role, 'cloudfront-keyvaluestore:PutKey')).toHaveLength(1)
  })
  it('제어 역할은 릴리스 폴더에 쓰지 못한다', () => {
    const role = template({ githubRepository: 'my-org/shop' }).Resources.ControlRole!
    const put = resourcesFor(role, 's3:PutObject')
    expect(put).toHaveLength(2)
    expect(put.every((r) => /\/releases\/(_canary|_stable)\/\*"\}$/.test(r))).toBe(true)
    expect(resourcesFor(role, 's3:DeleteObject').every((r) => r.includes('/releases/_stable/*'))).toBe(true)
    expect(resourcesFor(role, 's3:GetObject').join()).toContain('shop-releases/releases/*')
    // 와일드카드 action으로 새는 권한이 없다
    expect(statements(role).flatMap((s) => flat(s.Action)).some((a) => a.includes('*'))).toBe(false)
  })
  it('전부 켜도 인라인 템플릿 한도(51,200B)를 넘지 않는다', () => {
    const t = template({ withDistribution: true, githubRepository: 'my-org/shop' }, resolveConfig({ routing: { mode: 'static' } }))
    expect(Buffer.byteLength(JSON.stringify(t, null, 2))).toBeLessThan(51_200)
  })
})

describe('Terraform 모듈', () => {
  const read = (name: string) => readFileSync(join(TERRAFORM, name), 'utf8')
  const tfFiles = readdirSync(TERRAFORM).filter((f) => f.endsWith('.tf'))
  const main = read('main.tf')
  const edgeOptions = /edge_options\s*=\s*\{([\s\S]*?)\n  \}/.exec(main)?.[1] ?? ''

  it('proto가 엣지 패키지의 PROTO와 같다', () => {
    expect(/^\s*proto\s*=\s*(\d+)\s*$/m.exec(edgeOptions)?.[1]).toBe(String(PROTO))
  })
  it('edge_options의 항목이 EdgeOptions와 정확히 같다', () => {
    const keys = [...edgeOptions.matchAll(/^\s*([A-Za-z]+)\s*=/gm)].map((m) => m[1])
    expect(keys.sort()).toEqual(Object.keys(defaultEdgeOptions('x')).sort())
  })
  it('변수 기본값이 엣지 기본값과 같다', () => {
    const variables = read('variables.tf')
    const defaults = defaultEdgeOptions('x')
    const block = (name: string) => new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`).exec(variables)?.[0] ?? ''
    const list = (name: string) => [...(/default\s*=\s*\[([\s\S]*?)\]/.exec(block(name))?.[1] ?? '').matchAll(/"([^"]*)"/g)].map((m) => m[1])
    expect(list('always_stable')).toEqual(defaults.alwaysStable)
    expect(list('stable_user_agents')).toEqual(defaults.stableUserAgents)
    expect(block('prefix')).toContain(`default     = "${defaults.prefix}"`)
    expect(block('kvs_key')).toContain(`default     = "${defaults.key}"`)
    expect(block('cookie_name')).toContain(`default     = "${defaults.cookie}"`)
    expect(block('cookie_max_age_days')).toContain(`default     = ${defaults.maxAgeDays}`)
  })
  it('함수 파일에 옵션 자리가 정확히 한 번 있다', () => {
    for (const name of ['viewer-request.js', 'viewer-response.js']) {
      expect(existsSync(join(TERRAFORM, 'functions', name))).toBe(true)
      expect(read(`functions/${name}`).split(OPTIONS_PLACEHOLDER)).toHaveLength(2)
    }
    expect(read('functions/viewer-request.js').startsWith("import cf from 'cloudfront';")).toBe(true)
    // main.tf가 같은 자리 표시를 바꾼다
    expect(main).toContain('"\\"__CANARY_OPTIONS__\\""')
  })
  it('KVS 값은 관리하지 않고 배포도 만들지 않는다', () => {
    const all = tfFiles.map(read).join('\n')
    expect(all).not.toContain('aws_cloudfrontkeyvaluestore_key')
    expect(all).not.toContain('resource "aws_cloudfront_distribution"')
    expect(all.match(/^\s*key_value_store_associations\s*=/gm)).toHaveLength(1)
  })
  it('output 이름이 약속과 같다', () => {
    const names = [...read('outputs.tf').matchAll(/^output "([a-z_]+)"/gm)].map((m) => m[1])
    expect(names.sort()).toEqual(
      [
        'control_policy_json',
        'control_role_arn',
        'deploy_policy_json',
        'deploy_role_arn',
        'edge_options',
        'kvs_arn',
        'kvs_id',
        'not_found_page_path',
        'prune_policy_json',
        'viewer_request_function_arn',
        'viewer_response_function_arn',
      ].sort(),
    )
  })
  it('.tf 파일의 괄호 짝이 맞는다', () => {
    expect(tfFiles.sort()).toEqual(['main.tf', 'outputs.tf', 'variables.tf', 'versions.tf'])
    const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
    for (const file of tfFiles) {
      // 문자열과 주석 안의 괄호는 세지 않는다. 문자열 속 ${...}는 짝이 맞으므로 통째로 지워도 된다
      const code = read(file)
        .replace(/"(?:\\.|[^"\\])*"/g, '""')
        .replace(/#.*$/gm, '')
      const stack: string[] = []
      for (const ch of code) {
        if ('([{'.includes(ch)) stack.push(ch)
        else if (pairs[ch]) expect(stack.pop(), `${file}: 짝 없는 ${ch}`).toBe(pairs[ch])
      }
      expect(stack, `${file}: 닫히지 않은 괄호`).toEqual([])
    }
  })
})

describe('kkanari init', () => {
  const FILES = [
    '.github/workflows/kkanari-control.yml',
    '.github/workflows/kkanari-deploy.yml',
    '.github/workflows/kkanari-tick.yml',
    'kkanari-stack.json',
    'kkanari.config.ts',
  ]

  function makeEnv(
    flags: CliEnv['flags'] = {},
    opts: { cwd?: string; json?: boolean; files?: Record<string, string>; prompt?: CliEnv['prompt'] } = {},
  ) {
    const cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), 'kkanari-init-'))
    for (const [name, content] of Object.entries(opts.files ?? {})) writeFileSync(join(cwd, name), content)
    const lines: string[] = []
    const results: any[] = []
    const never = () => {
      throw new Error('init은 설정 파일도 AWS도 쓰지 않는다')
    }
    const env: CliEnv = {
      cwd,
      positionals: [],
      flags,
      json: opts.json ?? false,
      yes: false,
      dryRun: false,
      configPath: never,
      loadConfig: never,
      createCtx: never,
      out: (text) => void lines.push(text),
      result: (data) => void results.push(data),
      confirm: never,
      ...(opts.prompt ? { prompt: opts.prompt } : {}),
    }
    const walk = (dir: string): string[] =>
      readdirSync(join(cwd, dir), { withFileTypes: true }).flatMap((e) => {
        const path = dir ? `${dir}/${e.name}` : e.name
        return e.isDirectory() ? walk(path) : [path]
      })
    return { env, cwd, lines, results, text: () => lines.join('\n'), list: () => walk('').sort(), read: (name: string) => readFileSync(join(cwd, name), 'utf8') }
  }

  /** 만들어진 설정 파일을 CLI와 같은 방식(jiti)으로 읽는다. '@kkanari/cli'는 소스로 잇는다 */
  async function loadGenerated(cwd: string) {
    const jiti = createJiti(import.meta.url, {
      alias: { '@kkanari/cli': fileURLToPath(new URL('../src/index.ts', import.meta.url)) },
      moduleCache: false,
    })
    return validateConfig(await jiti.import(join(cwd, 'kkanari.config.ts'), { default: true }))
  }

  it('설정 파일·스택·워크플로 세 개를 만든다', async () => {
    const t = makeEnv({ app: 'shop', region: 'us-east-1' })
    expect(await init(t.env)).toBe(0)
    expect(t.list()).toEqual(FILES)
    for (const f of FILES) expect(t.text()).toContain(f)
    expect(t.text()).toContain(
      'aws cloudformation deploy --template-file kkanari-stack.json --stack-name shop-canary --capabilities CAPABILITY_NAMED_IAM',
    )
    expect(t.text()).toContain('kkanari link --stack shop-canary')
    expect(t.text()).toContain('docs/adoption.md')
  })
  describe('오류 수집 도구', () => {
    const pkg = (deps: Record<string, string>) => ({ 'package.json': JSON.stringify({ name: 'x', dependencies: deps }) })
    /** 정해 둔 답을 차례로 돌려주는 가짜 질문 도구 */
    function answers(choice: string, ...inputs: string[]) {
      const asked: string[] = []
      const prompt: NonNullable<CliEnv['prompt']> = {
        choose: async (question, options, fallback) => {
          asked.push(`${question} [${fallback}] ${options.map((o) => o.label).join(' | ')}`)
          return (choice || fallback) as never
        },
        ask: async (question, fallback) => {
          asked.push(question)
          const next = inputs.shift()
          return next === undefined || next === '' ? fallback : next
        },
      }
      return { prompt, asked }
    }

    it('물을 수 없으면 package.json에서 찾은 도구로 채운다 (Sentry)', async () => {
      const t = makeEnv({ app: 'shop' }, { files: pkg({ react: '18', '@sentry/react': '8' }) })
      expect(await init(t.env)).toBe(0)
      const res = await loadGenerated(t.cwd)
      if (!res.ok) throw new Error(JSON.stringify(res.errors))
      expect(res.config.guard?.provider).toMatchObject({ type: 'sentry', org: 'my-org', project: 'shop', tokenEnv: 'SENTRY_AUTH_TOKEN' })
      expect(res.config.guard?.rules.map((r) => r.metric)).toEqual(['errorRate']) // newIssues는 검증 전이라 주석으로만
      expect(t.read('kkanari.config.ts')).toContain("// { metric: 'newIssues', max: 0 },")
      expect(res.config.rollout.steps[0]).toMatchObject({ weight: 5, pauseMs: 30 * 60_000 })
      expect(t.text()).toContain('package.json에서 찾음')
      expect(t.text()).toContain('아직 채우지 않은 값: --sentry-org')
      expect(t.text()).toContain('Sentry.init({ dsn: ')
      // tick 워크플로가 토큰을 넘긴다
      expect(t.read('.github/workflows/kkanari-tick.yml')).toContain('SENTRY_AUTH_TOKEN: ${{ secrets.SENTRY_AUTH_TOKEN }}')
    })
    it('물을 수 있으면 감지한 것을 기본값으로 묻고, 답한 값을 넣는다 (Datadog)', async () => {
      const { prompt, asked } = answers('datadog-rum', 'app-123', 'datadoghq.eu')
      const t = makeEnv({ app: 'shop' }, { files: pkg({ '@datadog/browser-rum': '5', '@sentry/browser': '8' }), prompt })
      expect(await init(t.env)).toBe(0)
      expect(asked[0]).toContain('[sentry]') // 앞선 것이 기본값
      expect(asked[0]).toContain('Datadog RUM (package.json에서 찾음)')
      const res = await loadGenerated(t.cwd)
      if (!res.ok) throw new Error(JSON.stringify(res.errors))
      expect(res.config.guard?.provider).toMatchObject({ type: 'datadog-rum', applicationId: 'app-123', site: 'datadoghq.eu' })
      const tick = t.read('.github/workflows/kkanari-tick.yml')
      expect(tick).toContain('DD_API_KEY: ${{ secrets.DD_API_KEY }}')
      expect(tick).toContain('DD_APP_KEY: ${{ secrets.DD_APP_KEY }}')
      expect(t.text()).toContain('version: release')
    })
    it('--metrics cloudwatch: 토큰 없이 권한만 필요하다', async () => {
      const t = makeEnv({ app: 'shop', metrics: 'cloudwatch' }, { json: true })
      expect(await init(t.env)).toBe(0)
      expect(t.results[0].metrics).toEqual({ choice: 'cloudwatch', how: 'flag', envVars: [], placeholders: [] })
      const res = await loadGenerated(t.cwd)
      if (!res.ok) throw new Error(JSON.stringify(res.errors))
      expect(res.config.guard?.provider).toMatchObject({ type: 'cloudwatch', namespace: 'shop/Web', samplesMetric: 'Sessions', errorsMetric: 'ErrorSessions' })
      const tick = t.read('.github/workflows/kkanari-tick.yml')
      expect(tick).not.toContain('SENTRY_AUTH_TOKEN')
      expect(tick).not.toContain('DD_API_KEY')
    })
    it('--metrics http와 none, 잘못된 값', async () => {
      const http = makeEnv({ app: 'shop', metrics: 'http', 'metrics-url': 'https://m.internal/k' })
      expect(await init(http.env)).toBe(0)
      const res = await loadGenerated(http.cwd)
      expect(res.ok && res.config.guard?.provider).toMatchObject({ type: 'http', url: 'https://m.internal/k' })

      const none = makeEnv({ app: 'shop', metrics: 'none' }, { files: pkg({ '@sentry/react': '8' }) })
      expect(await init(none.env)).toBe(0)
      const r2 = await loadGenerated(none.cwd)
      expect(r2.ok && r2.config.guard).toBeNull()
      expect(r2.ok && r2.config.rollout.steps.map((s) => s.approval)).toEqual([false, true, true])
      expect(none.text()).toContain('비율은 사람이 올린다')

      const bad = makeEnv({ app: 'shop', metrics: 'newrelic' })
      expect(await init(bad.env)).toBe(2)
      const badUrl = makeEnv({ app: 'shop', metrics: 'http', 'metrics-url': 'ftp://x' })
      expect(await init(badUrl.env)).toBe(2)
    })
    it('세 워크플로 모두 알림 웹훅을 넘기고, 배포는 진행 중이면 건너뛴다 (외부 검토 7·9번)', async () => {
      const t = makeEnv({ app: 'shop' })
      await init(t.env)
      for (const name of ['deploy', 'control', 'tick']) {
        expect(t.read(`.github/workflows/kkanari-${name}.yml`), name).toContain('SLACK_WEBHOOK_URL: ${{ secrets.SLACK_WEBHOOK_URL }}')
      }
      expect(t.read('.github/workflows/kkanari-deploy.yml')).toContain('kkanari deploy --json --if-busy=skip')
      const control = t.read('.github/workflows/kkanari-control.yml')
      expect(control).toContain('notify-test)')
      expect(control).toContain('args=(notify --test)')
    })
    it('수동 제어 워크플로는 kkanari 명령을 실행한다 (이름을 바꿀 때 남았던 결함)', async () => {
      const t = makeEnv({ app: 'shop' })
      await init(t.env)
      const control = t.read('.github/workflows/kkanari-control.yml')
      expect(control).toMatch(/npx kkanari "\$\{args\[@\]\}"/)
      expect(control).not.toMatch(/\bcanary "\$/)
    })
  })
  it('만든 설정 파일이 검증을 통과한다', async () => {
    const t = makeEnv({ app: 'shop', region: 'us-east-1', bucket: 'my-bucket' })
    await init(t.env)
    const res = await loadGenerated(t.cwd)
    if (!res.ok) throw new Error(JSON.stringify(res.errors))
    expect(res.config).toMatchObject({
      app: 'shop',
      provider: { region: 'us-east-1', bucket: 'my-bucket', kvsArn: PLACEHOLDER_KVS_ARN, prefix: 'releases' },
      build: { outDir: 'dist' },
      routing: { mode: 'spa' },
      guard: null,
    })
    // 오류 수집 도구를 찾지 못하면 비율을 올릴 때마다 사람이 승인한다
    expect(res.config.rollout.steps).toEqual([
      { weight: 5, pauseMs: 0, approval: false, segments: [] },
      { weight: 25, pauseMs: 0, approval: true, segments: [] },
      { weight: 100, pauseMs: 0, approval: true, segments: [] },
    ])
    // 스택의 함수 옵션이 설정 파일과 같다
    const stack = JSON.parse(t.read('kkanari-stack.json')) as Template
    const options = extractOptions(stack.Resources.ViewerRequestFunction!.Properties.FunctionCode)
    expect(options?.secret).toMatch(/^[0-9a-f]{32}$/)
    expect(options).toEqual(toEdgeOptions(res.config, options!.secret))
  })
  it('기본값: 앱 이름은 폴더 이름, 버킷은 <app>-releases', async () => {
    const t = makeEnv({}, { json: true })
    await init(t.env)
    const res = await loadGenerated(t.cwd)
    if (!res.ok) throw new Error(JSON.stringify(res.errors))
    expect(res.config.app).toMatch(/^kkanari-init-/)
    expect(res.config.provider.bucket).toBe(`${res.config.app}-releases`)
  })
  it('package.json에 next가 있으면 static 라우팅으로 만든다', async () => {
    const t = makeEnv({ app: 'shop' }, { files: { 'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }) } })
    await init(t.env)
    const res = await loadGenerated(t.cwd)
    expect(res).toMatchObject({ ok: true, config: { routing: { mode: 'static' }, build: { outDir: 'out' } } })
    const stack = JSON.parse(t.read('kkanari-stack.json')) as Template
    expect(extractOptions(stack.Resources.ViewerRequestFunction!.Properties.FunctionCode)?.routing).toBe('static')
    expect(t.text()).toContain('@kkanari/next')
  })
  it('--framework가 package.json보다 앞선다', async () => {
    const t = makeEnv({ app: 'shop', framework: 'vite' }, { files: { 'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }) } })
    await init(t.env)
    expect(await loadGenerated(t.cwd)).toMatchObject({ ok: true, config: { routing: { mode: 'spa' } } })
  })
  it('잠금 파일로 패키지 매니저를 고른다', async () => {
    const pnpm = makeEnv({ app: 'shop' }, { files: { 'pnpm-lock.yaml': '' } })
    await init(pnpm.env)
    expect(pnpm.read('.github/workflows/kkanari-deploy.yml')).toContain('pnpm install --frozen-lockfile')
    expect(pnpm.read('.github/workflows/kkanari-deploy.yml')).toContain('pnpm exec kkanari deploy --json')
    expect(pnpm.read('.github/workflows/kkanari-deploy.yml')).toContain('pnpm/action-setup')

    const yarn = makeEnv({ app: 'shop' }, { files: { 'yarn.lock': '' } })
    await init(yarn.env)
    expect(yarn.read('.github/workflows/kkanari-tick.yml')).toContain('yarn kkanari tick')

    const npm = makeEnv({ app: 'shop' }, { files: { 'package-lock.json': '{}' } })
    await init(npm.env)
    expect(npm.read('.github/workflows/kkanari-deploy.yml')).toContain('npm ci')
    expect(npm.read('.github/workflows/kkanari-deploy.yml')).toContain('npx kkanari deploy --json')
  })
  it('워크플로는 OIDC 권한과 저장소 변수의 역할을 쓴다', async () => {
    const t = makeEnv({ app: 'shop', region: 'us-east-1' })
    await init(t.env)
    const deploy = t.read('.github/workflows/kkanari-deploy.yml')
    const control = t.read('.github/workflows/kkanari-control.yml')
    const tick = t.read('.github/workflows/kkanari-tick.yml')
    for (const w of [deploy, control, tick]) {
      expect(w).toContain('permissions:\n  id-token: write\n  contents: read')
      expect(w).toContain('aws-region: us-east-1')
      expect(w).not.toContain('\t')
    }
    expect(deploy).toContain('branches: [main]')
    expect(deploy).toContain('role-to-assume: ${{ vars.KKANARI_DEPLOY_ROLE }}')
    expect(control).toContain('role-to-assume: ${{ vars.KKANARI_CONTROL_ROLE }}')
    expect(control).toContain('environment: production')
    expect(control).toContain('options: [set, approve, promote, rollback, revert, pause, resume, notify-test]')
    expect(tick).toContain("cron: '*/5 * * * *'")
    expect(tick).toContain('workflow_dispatch:')
    expect(tick).toContain('concurrency:\n  group: kkanari-tick')
    expect(tick).toContain('role-to-assume: ${{ vars.KKANARI_CONTROL_ROLE }}')
  })
  it('제어 워크플로는 입력값을 환경변수로만 넘긴다', async () => {
    const t = makeEnv({ app: 'shop' })
    await init(t.env)
    const control = t.read('.github/workflows/kkanari-control.yml')
    const script = control.slice(control.indexOf('run: |'))
    expect(script).not.toContain('${{')
    expect([...control.matchAll(/\$\{\{\s*inputs\.(\w+)\s*\}\}/g)].map((m) => m[1])).toEqual(['action', 'percent', 'reason'])
    for (const line of control.split('\n').filter((l) => l.includes('inputs.'))) expect(line).toMatch(/^\s+[A-Z]+: \$\{\{ inputs\.\w+ \}\}$/)
  })
  it('이미 있는 파일은 건너뛴다', async () => {
    const t = makeEnv({ app: 'shop' }, { json: true, files: { 'kkanari.config.ts': '// 내 설정\n' } })
    expect(await init(t.env)).toBe(0)
    expect(t.results).toMatchObject([{ ok: true, written: FILES.filter((f) => f !== 'kkanari.config.ts').sort(byInitOrder), skipped: ['kkanari.config.ts'] }])
    expect(t.read('kkanari.config.ts')).toBe('// 내 설정\n')
    expect(t.lines).toEqual([])

    const again = makeEnv({ app: 'shop' }, { cwd: t.cwd })
    await init(again.env)
    expect(again.text()).toContain('건너뜀  kkanari.config.ts')
    expect(again.text()).not.toMatch(/만듦/)
  })
  it('--force면 덮어쓰되 비밀값은 유지한다', async () => {
    const t = makeEnv({ app: 'shop' }, { json: true, files: { 'kkanari.config.ts': '// 내 설정\n' } })
    await init(t.env)
    const secretOf = () => extractOptions((JSON.parse(t.read('kkanari-stack.json')) as Template).Resources.ViewerRequestFunction!.Properties.FunctionCode)?.secret
    const before = secretOf()

    const forced = makeEnv({ app: 'shop', force: true, 'with-distribution': true }, { cwd: t.cwd, json: true })
    await init(forced.env)
    expect(forced.results[0]).toMatchObject({ ok: true, skipped: [] })
    expect(forced.results[0].written).toHaveLength(5)
    expect(t.read('kkanari.config.ts')).toContain('defineConfig')
    expect((JSON.parse(t.read('kkanari-stack.json')) as Template).Resources.Distribution).toBeDefined()
    expect(secretOf()).toBe(before)
  })
  it('--print는 템플릿만 출력하고 아무것도 쓰지 않는다', async () => {
    const t = makeEnv({ app: 'shop', print: true, github: 'my-org/shop', 'with-distribution': true })
    expect(await init(t.env)).toBe(0)
    expect(t.list()).toEqual([])
    const printed = JSON.parse(t.text()) as Template
    expect(printed.Resources.Kvs!.Type).toBe('AWS::CloudFront::KeyValueStore')
    expect(Object.keys(printed.Outputs)).toEqual(
      expect.arrayContaining(['KvsArn', 'BucketName', 'DistributionId', 'DistributionDomainName', 'DeployRoleArn', 'ControlRoleArn']),
    )
  })
  it('값이 빠졌거나 틀린 플래그는 종료 코드 2', async () => {
    for (const flags of [{ app: true }, { app: 'my app' }, { framework: 'remix' }, { github: 'no-slash' }, { bucket: 'Upper_Case' }, { region: 'seoul' }]) {
      const t = makeEnv({ app: 'shop', ...flags })
      expect(await init(t.env), JSON.stringify(flags)).toBe(2)
      expect(t.list()).toEqual([])
    }
  })
})

/** init이 파일을 쓰는 순서 */
const ORDER = ['kkanari.config.ts', 'kkanari-stack.json', '.github/workflows/kkanari-deploy.yml', '.github/workflows/kkanari-control.yml', '.github/workflows/kkanari-tick.yml']
function byInitOrder(a: string, b: string): number {
  return ORDER.indexOf(a) - ORDER.indexOf(b)
}
