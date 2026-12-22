import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation'
import { GetDistributionConfigCommand } from '@aws-sdk/client-cloudfront'
import { extractOptions } from '@kkanari/edge'
import {
  createCloudFront,
  functionNameFromArn,
  readFunction,
  type CfSend,
  type DistributionConfigLike,
} from '../aws/cloudfront.js'
import { ConfigLoadError } from '../load-config.js'
import type { CliEnv, ExtraCommand } from './extra.js'
import { CommandError, fail, flagString } from './shared.js'

export const PROVIDER_KEYS = ['region', 'bucket', 'kvsArn', 'distributionId', 'prefix', 'key'] as const
export type ProviderKey = (typeof PROVIDER_KEYS)[number]
export type ProviderValues = Partial<Record<ProviderKey, string>>

// ───────────────────────── 설정 파일 글자 단위 수정 (순수) ─────────────────────────

interface Prop {
  key: string
  start: number
  /** 값이 문자열 리터럴 하나일 때만 */
  literal: { start: number; end: number; value: string; quote: string } | null
}
interface Block {
  open: number
  close: number
  props: Prop[]
}

/** 공백과 주석을 건너뛴 위치 */
function skipTrivia(s: string, from: number): number {
  let i = from
  for (;;) {
    const c = s[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i++
    else if (c === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i)
      i = nl === -1 ? s.length : nl + 1
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2)
      i = end === -1 ? s.length : end + 2
    } else return i
  }
}

/** 따옴표에서 시작하는 문자열 리터럴. 끝나지 않거나 `${}`가 있으면 null */
function readString(s: string, at: number): { end: number; value: string } | null {
  const quote = s[at]
  let value = ''
  for (let i = at + 1; i < s.length; i++) {
    const c = s[i] as string
    if (c === '\\') {
      value += s[i + 1] ?? ''
      i++
    } else if (c === quote) return { end: i + 1, value }
    else if (c === '\n' && quote !== '`') return null
    else if (c === '$' && s[i + 1] === '{' && quote === '`') return null
    else value += c
  }
  return null
}

const isQuote = (c: string | undefined): c is string => c === "'" || c === '"' || c === '`'

/** 값 하나를 건너뛴다. 같은 깊이의 `,`나 블록을 닫는 `}` 위치를 돌려준다 */
function skipValue(s: string, from: number): number | null {
  let depth = 0
  let i = from
  while (i < s.length) {
    const c = s[i] as string
    if (isQuote(c)) {
      const str = readString(s, i)
      if (!str) return null
      i = str.end
    } else if (c === '/' && (s[i + 1] === '/' || s[i + 1] === '*')) {
      i = skipTrivia(s, i)
    } else if (c === '(' || c === '[' || c === '{') {
      depth++
      i++
    } else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return c === '}' ? i : null
      depth--
      i++
    } else if (c === ',' && depth === 0) return i
    else i++
  }
  return null
}

/** `{`에서 시작하는 객체 리터럴의 속성들. 이해하지 못하는 모양이면 null */
function parseBlock(s: string, open: number): Block | null {
  const props: Prop[] = []
  let i = open + 1
  for (;;) {
    i = skipTrivia(s, i)
    const c = s[i]
    if (c === undefined) return null
    if (c === '}') return { open, close: i, props }
    if (c === ',') {
      i++
      continue
    }
    const start = i
    let key: string
    if (c === "'" || c === '"') {
      const str = readString(s, i)
      if (!str) return null
      key = str.value
      i = str.end
    } else if (s.startsWith('...', i)) {
      const end = skipValue(s, i + 3)
      if (end === null) return null
      props.push({ key: '...', start, literal: null })
      i = end
      continue
    } else {
      const m = /^[A-Za-z_$][\w$]*/.exec(s.slice(i, i + 80))
      if (!m) return null
      key = m[0]
      i += key.length
    }
    i = skipTrivia(s, i)
    if (s[i] === ',' || s[i] === '}') {
      props.push({ key, start, literal: null }) // { bucket } 같은 축약
      continue
    }
    if (s[i] !== ':') return null
    i = skipTrivia(s, i + 1)
    let literal: Prop['literal'] = null
    if (isQuote(s[i])) {
      const str = readString(s, i)
      if (str) {
        const after = skipTrivia(s, str.end)
        if (s[after] === ',' || s[after] === '}') {
          literal = { start: i, end: str.end, value: str.value, quote: s[i] as string }
          i = str.end
        }
      }
    }
    if (!literal) {
      const end = skipValue(s, i)
      if (end === null) return null
      i = end
    }
    props.push({ key, start, literal })
  }
}

/** 소스에서 `provider: { ... }` 블록을 모두 찾는다 (문자열·주석 안은 보지 않는다) */
function findProviderBlocks(s: string): Block[] {
  const blocks: Block[] = []
  let i = 0
  while (i < s.length) {
    const c = s[i] as string
    if (isQuote(c)) {
      const str = readString(s, i)
      i = str ? str.end : i + 1
    } else if (c === '/' && (s[i + 1] === '/' || s[i + 1] === '*')) {
      i = skipTrivia(s, i)
    } else if (/[A-Za-z_$]/.test(c)) {
      const word = (/^[\w$]+/.exec(s.slice(i, i + 80)) as RegExpExecArray)[0]
      const before = s[i - 1]
      i += word.length
      if (word !== 'provider' || before === '.') continue
      let j = skipTrivia(s, i)
      if (s[j] !== ':') continue
      j = skipTrivia(s, j + 1)
      if (s[j] !== '{') continue
      const block = parseBlock(s, j)
      if (block) blocks.push(block)
    } else i++
  }
  return blocks
}

function quoteLiteral(value: string, quote: string): string {
  const q = quote === '"' ? '"' : "'"
  return q + value.replace(/\\/g, '\\\\').split(q).join(`\\${q}`) + q
}

/**
 * 설정 파일 소스의 `provider: { type: 'aws', ... }` 블록에서 문자열 속성을 바꾸거나 넣는다.
 * 블록을 하나로 특정하지 못하거나 바꿀 값이 문자열 리터럴이 아니면(환경변수 참조 등) 손대지 않는다.
 */
export function applyProviderValues(source: string, values: ProviderValues): { ok: true; source: string } | { ok: false } {
  const candidates = findProviderBlocks(source).filter((b) => b.props.some((p) => p.key === 'type' && p.literal?.value === 'aws'))
  if (candidates.length !== 1) return { ok: false }
  const block = candidates[0] as Block

  const edits: { start: number; end: number; text: string }[] = []
  const missing: [ProviderKey, string][] = []
  for (const key of PROVIDER_KEYS) {
    const value = values[key]
    if (value === undefined) continue
    const found = block.props.filter((p) => p.key === key)
    if (found.length > 1) return { ok: false }
    const prop = found[0]
    if (!prop) missing.push([key, value])
    else if (!prop.literal) return { ok: false }
    else if (prop.literal.value !== value) {
      edits.push({ start: prop.literal.start, end: prop.literal.end, text: quoteLiteral(value, prop.literal.quote) })
    }
  }

  if (missing.length) {
    const first = block.props[0]
    const head = source.slice(block.open + 1, first ? first.start : block.close)
    let text: string
    if (head.includes('\n')) {
      const lineStart = source.lastIndexOf('\n', block.open) + 1
      const outer = (/^[ \t]*/.exec(source.slice(lineStart)) as RegExpExecArray)[0]
      const indent = first ? (/[ \t]*$/.exec(head) as RegExpExecArray)[0] : `${outer}  `
      text = missing.map(([k, v]) => `\n${indent}${k}: ${quoteLiteral(v, "'")},`).join('')
    } else {
      text = missing.map(([k, v]) => ` ${k}: ${quoteLiteral(v, "'")},`).join('')
    }
    edits.push({ start: block.open + 1, end: block.open + 1, text })
  }

  let out = source
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return { ok: true, source: out }
}

// ───────────────────────── 값 찾기 ─────────────────────────

/** S3 오리진 도메인에서 버킷과 리전을 꺼낸다. S3가 아니면 null */
export function parseS3Origin(domain: string): { bucket: string; region: string | null } | null {
  const m = /^(.+?)\.s3(?:-website)?(?:[.-]([a-z]{2}(?:-[a-z]+)+-\d+))?\.amazonaws\.com(?:\.cn)?$/.exec(domain)
  if (!m) return null
  return { bucket: m[1] as string, region: m[2] ?? null }
}

export type DefaultOrigin =
  | { kind: 's3'; bucket: string; region: string | null; domain: string }
  | { kind: 'custom'; domain: string }
  | { kind: 'missing'; target: string | null }

/**
 * 기본 동작이 가리키는 오리진. 첫 번째 오리진으로 물러나지 않는다 — 엉뚱한 버킷을 고를 수 있다.
 * attach·doctor·link가 "이 배포가 설정한 버킷을 보는가"를 확인할 때 쓴다
 */
export function defaultOrigin(dc: DistributionConfigLike): DefaultOrigin {
  const target = dc.DefaultCacheBehavior?.TargetOriginId ?? null
  const origin = target ? dc.Origins?.Items?.find((o) => o.Id === target) : undefined
  if (!origin?.DomainName) return { kind: 'missing', target }
  const s3 = parseS3Origin(origin.DomainName)
  return s3 ? { kind: 's3', ...s3, domain: origin.DomainName } : { kind: 'custom', domain: origin.DomainName }
}

export interface Discovery {
  values: ProviderValues
  notes: string[]
}

const envRegion = () => process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || undefined

/** 배포 → 기본 동작의 viewer-request 함수 → 함수에 묶인 KVS와 코드 속 옵션 */
export async function discoverFromDistribution(
  cf: CfSend,
  input: { distributionId: string; functionName?: string | undefined; region?: string | undefined; bucket?: string | undefined },
): Promise<Discovery> {
  const notes: string[] = []
  const res = await cf.send(new GetDistributionConfigCommand({ Id: input.distributionId }))
  const dc = (res.DistributionConfig ?? {}) as DistributionConfigLike
  const behavior = dc.DefaultCacheBehavior ?? {}

  const attached = behavior.FunctionAssociations?.Items?.find((a) => a.EventType === 'viewer-request')?.FunctionARN
  const name = input.functionName ?? (attached ? functionNameFromArn(attached) : null)
  if (!name) {
    throw new CommandError(
      3,
      `배포 ${input.distributionId}의 기본 동작 viewer-request에 CloudFront Function이 없다. 아직 연결 전이라면 --function=<함수 이름>으로 함수를 지정한다`,
    )
  }
  const fn = (await readFunction(cf, name, 'LIVE')) ?? (input.functionName ? await readFunction(cf, name, 'DEVELOPMENT') : null)
  if (!fn) throw new CommandError(3, `함수 ${name}를 찾지 못했다 (게시되지 않았거나 이름이 다르다)`)
  if (!fn.kvsArn) throw new CommandError(3, `함수 ${name}에 KeyValueStore가 묶여 있지 않다. kkanari의 viewer-request 함수가 맞는지 확인한다`)

  const values: ProviderValues = { kvsArn: fn.kvsArn, distributionId: input.distributionId }
  const options = extractOptions(fn.code)
  if (options) {
    values.prefix = options.prefix
    values.key = options.key
  } else {
    notes.push(`함수 ${name}의 코드에서 옵션을 찾지 못했다. prefix와 key는 직접 확인한다`)
  }

  const origin = defaultOrigin(dc)
  if (origin.kind === 'missing') {
    throw new CommandError(3, `기본 동작의 오리진(${origin.target ?? '지정 없음'})을 배포의 오리진 목록에서 찾지 못했다`)
  }
  const s3 = origin.kind === 's3' ? origin : null
  if (input.bucket && s3 && input.bucket !== s3.bucket) {
    notes.push(`경고: --bucket(${input.bucket})이 기본 동작의 오리진 버킷(${s3.bucket})과 다르다. 이대로 attach하면 릴리스가 없는 버킷으로 요청이 간다`)
  }
  const bucket = input.bucket ?? s3?.bucket
  if (bucket) values.bucket = bucket
  else notes.push(`기본 동작의 오리진(${origin.domain})이 S3 버킷 주소가 아니다. --bucket=<이름>으로 지정한다`)
  const region = s3?.region ?? input.region ?? envRegion()
  if (region) values.region = region
  else notes.push('리전을 알 수 없다. --region=<리전>으로 지정한다')
  return { values, notes }
}

/** `kkanari init`이 만든 CloudFormation 스택의 출력 */
export async function discoverFromStack(cfn: CfSend, input: { stack: string; region: string }): Promise<Discovery> {
  const res = await cfn.send(new DescribeStacksCommand({ StackName: input.stack }))
  const outputs = new Map<string, string>()
  for (const o of (res.Stacks?.[0]?.Outputs ?? []) as { OutputKey?: string; OutputValue?: string }[]) {
    if (o.OutputKey && o.OutputValue) outputs.set(o.OutputKey, o.OutputValue)
  }
  const kvsArn = outputs.get('KvsArn')
  if (!kvsArn) {
    throw new CommandError(3, `스택 ${input.stack}에 KvsArn 출력이 없다. \`kkanari init\`이 만든 템플릿으로 올린 스택인지 확인한다`)
  }
  const values: ProviderValues = { region: input.region, kvsArn }
  const notes: string[] = []
  const bucket = outputs.get('BucketName')
  const distributionId = outputs.get('DistributionId')
  if (bucket) values.bucket = bucket
  else notes.push('스택에 BucketName 출력이 없다. bucket은 직접 채운다')
  if (distributionId) values.distributionId = distributionId
  return { values, notes }
}

/** `terraform output -json`의 결과에서 고른다 (순수) */
export function pickTerraformOutputs(
  json: string,
  input: { bucket?: string | undefined; distributionId?: string | undefined; region?: string | undefined },
): Discovery {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new CommandError(1, '`terraform output -json`의 출력을 JSON으로 읽지 못했다')
  }
  const outputs = Object.entries((parsed ?? {}) as Record<string, { value?: unknown }>)
  const notes: string[] = []
  const pick = (suffixes: string[]): string | undefined => {
    const strings = outputs.filter(([, o]) => typeof o?.value === 'string' && o.value !== '')
    const exact = strings.filter(([k]) => suffixes.includes(k))
    const loose = strings.filter(([k]) => suffixes.some((s) => k.endsWith(s)))
    const hits = exact.length ? exact : loose
    if (hits.length > 1) notes.push(`출력 ${hits.map(([k]) => k).join(', ')} 중 ${(hits[0] as [string, unknown])[0]}을 골랐다`)
    return hits[0]?.[1].value as string | undefined
  }
  const kvsArn = pick(['kvs_arn'])
  if (!kvsArn) throw new CommandError(3, 'terraform 출력에 kvs_arn으로 끝나는 값이 없다. 모듈의 kvs_arn을 output으로 내보낸다')
  const values: ProviderValues = { kvsArn }
  const bucket = input.bucket ?? pick(['bucket_name', 'bucket'])
  const distributionId = input.distributionId ?? pick(['distribution_id'])
  const region = input.region ?? envRegion()
  if (bucket) values.bucket = bucket
  else notes.push('버킷 이름을 찾지 못했다. --bucket=<이름>으로 지정한다')
  if (distributionId) values.distributionId = distributionId
  if (region) values.region = region
  else notes.push('리전을 알 수 없다. --region=<리전>으로 지정한다')
  return { values, notes }
}

function terraformOutput(dir: string): Promise<string> {
  return new Promise((done, reject) => {
    execFile('terraform', ['output', '-json'], { cwd: dir, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return done(stdout)
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return reject(new CommandError(1, existsSync(dir) ? 'terraform 명령을 찾지 못했다. Terraform을 설치하거나 PATH를 확인한다' : `폴더 ${dir}가 없다`))
      }
      reject(new CommandError(1, `\`terraform output -json\`이 실패했다 (${dir}): ${stderr.trim() || error.message}`))
    })
  })
}

// ───────────────────────── 명령 ─────────────────────────

const PLACEHOLDER = '<채운다>'

/** 설정 파일이 없을 때 만드는 최소 설정 */
export function minimalConfigSource(app: string, values: ProviderValues): string {
  const lit = (v: string) => quoteLiteral(v, "'")
  const lines = [
    "import { defineConfig } from '@kkanari/cli'",
    '',
    '// `kkanari link`가 찾은 값으로 만든 최소 설정이다. build는 프로젝트에 맞게 고친다.',
    'export default defineConfig({',
    '  // 알림과 상태 출력에 쓰는 이름',
    `  app: ${lit(app)},`,
    '  provider: {',
    "    type: 'aws',",
    `    region: ${lit(values.region ?? PLACEHOLDER)},`,
    '    // 릴리스를 올리는 버킷',
    `    bucket: ${lit(values.bucket ?? PLACEHOLDER)},`,
    '    // 엣지 함수가 읽는 KeyValueStore',
    `    kvsArn: ${lit(values.kvsArn ?? PLACEHOLDER)},`,
    ...(values.distributionId ? ['    // doctor·attach가 쓴다', `    distributionId: ${lit(values.distributionId)},`] : []),
    ...(values.prefix ? ['    // 엣지 함수에 박힌 값과 같아야 한다', `    prefix: ${lit(values.prefix)},`] : []),
    ...(values.key ? [`    key: ${lit(values.key)},`] : []),
    '  },',
    '  build: {',
    '    // KKANARI_BASE, KKANARI_RELEASE 환경변수와 함께 실행된다',
    "    command: 'npm run build',",
    "    outDir: 'dist',",
    '  },',
    '})',
    '',
  ]
  return lines.join('\n')
}

export interface LinkDeps {
  cf?: CfSend
  cfn?: CfSend
  terraformOutput?: (dir: string) => Promise<string>
}

const USAGE = `사용법:
  kkanari link --distribution=<배포 ID> [--function=<함수 이름>] [--region=<리전>]
  kkanari link --stack=<CloudFormation 스택 이름> [--region=<리전>]
  kkanari link --from-terraform=<폴더> [--bucket=<이름>] [--distribution=<배포 ID>] [--region=<리전>]`

/** 이미 있는 리소스를 찾아 설정 파일의 provider를 채운다. AWS에서는 읽기만 한다 */
export async function runLink(env: CliEnv, deps: LinkDeps = {}): Promise<number> {
  try {
    const stack = flagString(env, 'stack')
    const terraformDir = flagString(env, 'from-terraform')
    const distributionId = flagString(env, 'distribution')
    const bucket = flagString(env, 'bucket')
    // --region → AWS_REGION → 설정 파일에 이미 적힌 리전 (init이 적어 둔다)
    let region = flagString(env, 'region') ?? envRegion()
    if (!region) {
      try {
        region = (await env.loadConfig()).provider.region
      } catch {
        // 설정 파일이 없거나 아직 틀리다
      }
    }

    let found: Discovery
    if (stack) {
      const stackRegion = region
      if (!stackRegion) return fail(env, 2, '스택이 있는 리전을 알 수 없다. --region=<리전>으로 지정한다')
      found = await discoverFromStack(deps.cfn ?? new CloudFormationClient({ region: stackRegion }), { stack, region: stackRegion })
    } else if (terraformDir) {
      const json = await (deps.terraformOutput ?? terraformOutput)(resolve(env.cwd, terraformDir))
      found = pickTerraformOutputs(json, { bucket, distributionId, region })
    } else if (distributionId) {
      found = await discoverFromDistribution(deps.cf ?? createCloudFront(), {
        distributionId,
        functionName: flagString(env, 'function'),
        region,
        bucket,
      })
    } else {
      return fail(env, 2, `무엇에서 찾을지 지정해야 한다\n${USAGE}`)
    }

    const { values, notes } = found
    env.out('찾은 값')
    for (const key of PROVIDER_KEYS) if (values[key] !== undefined) env.out(`  ${key.padEnd(15)}${values[key]}`)

    let path: string | null
    try {
      path = env.configPath()
    } catch (e) {
      if (!(e instanceof ConfigLoadError)) throw e
      path = null
    }

    let written = false
    if (path === null) {
      const explicit = typeof env.flags.config === 'string' ? env.flags.config : undefined
      const target = resolve(env.cwd, explicit ?? 'kkanari.config.ts')
      const source = minimalConfigSource(basename(env.cwd) || 'app', values)
      if (env.dryRun) {
        env.out(`--dry-run: ${target}을 만들지 않았다. 만들 내용:\n${source}`)
      } else {
        writeFileSync(target, source)
        written = true
        env.out(`${target}을 만들었다. app과 build를 프로젝트에 맞게 고친다`)
      }
      for (const key of ['region', 'bucket', 'kvsArn'] as const) {
        if (values[key] === undefined) notes.push(`provider.${key}를 찾지 못해 '${PLACEHOLDER}'로 두었다. 직접 채운다`)
      }
    } else {
      const current = readFileSync(path, 'utf8')
      const applied = applyProviderValues(current, values)
      if (!applied.ok) {
        notes.push(`${path}의 provider 블록을 안전하게 고칠 수 없어 파일은 그대로 두었다. 위 값을 provider에 직접 옮겨 적는다`)
      } else if (applied.source === current) {
        env.out(`${path}은 이미 같은 값이다`)
      } else if (env.dryRun) {
        env.out(`--dry-run: ${path}을 고치지 않았다`)
      } else {
        writeFileSync(path, applied.source)
        written = true
        env.out(`${path}의 provider에 반영했다`)
      }
    }

    for (const note of notes) env.out(`참고: ${note}`)
    env.result({ ok: true, provider: values, written, notes })
    return 0
  } catch (e) {
    if (e instanceof CommandError) return fail(env, e.exitCode, e.message)
    throw e
  }
}

export const link: ExtraCommand = (env) => runLink(env)
