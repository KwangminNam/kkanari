import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ChannelState } from '@kkanari/edge'
import { runCli, type CliIo } from '../src/cli.js'
import type { Ctx } from '../src/commands/context.js'
import { emptyChannel } from '../src/core/actions.js'
import { validateConfig, type CanaryConfig, type ResolvedConfig } from '../src/core/config.js'
import type { Stats } from '../src/core/guard.js'
import type { RunState } from '../src/core/run.js'
import { buildFunctionCode } from '@kkanari/edge'
import { toEdgeOptions } from '../src/core/config.js'
import { FakeClock, MemoryChannelStore, MemoryInfra, MemoryReleaseStorage } from '../src/testing/index.js'
import { FakeSite } from '../src/testing/site.js'

export const A = 'a1b2c3d'
export const B = 'b2c3d4e'
export const MIN = 60_000
export const HOUR = 3_600_000
/** 테스트의 지금 */
export const T0 = new Date('2027-01-15T03:00:00.000Z')
export const T0_SEC = Math.floor(T0.getTime() / 1000)

export const baseConfig: CanaryConfig = {
  app: 'shop',
  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'shop-site',
    kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd',
    siteUrl: 'https://shop.example.com',
    distributionId: 'E1TESTDIST',
  },
  build: { command: 'true', outDir: 'dist' },
}

export function resolveConfig(patch: Partial<CanaryConfig> = {}): ResolvedConfig {
  const res = validateConfig({ ...baseConfig, ...patch })
  if (!res.ok) throw new Error(JSON.stringify(res.errors))
  return res.config
}

/** 진행 중인 카나리의 KVS 값 */
export function live(release: string, weight: number, patch: Partial<ChannelState> = {}): ChannelState {
  return { canary: release, weight, salt: `${release}.salt`, previews: [], segments: [], fixed: {}, expires: T0_SEC + 24 * 3600, app: 'shop', rev: 5, ...patch }
}

export function runOf(channel: ChannelState, patch: Partial<RunState> = {}): RunState {
  return {
    canary: channel.canary as string,
    salt: channel.salt,
    phase: 'progressing',
    resumePhase: null,
    step: null,
    stepAt: T0_SEC - 600,
    planName: null,
    plan: null,
    guard: null,
    leaseSec: 24 * 3600,
    startedAt: T0_SEC - 600,
    by: 'alice',
    initialWeight: 5,
    rootEtag: '"root-1"',
    rootModified: 1_799_000_000,
    ...patch,
  }
}

export interface TestCtx extends Ctx {
  store: MemoryChannelStore
  storage: MemoryReleaseStorage
  clock: FakeClock
  logs: string[]
  /** 사이트 주소로 요청한 것 */
  fetched: string[]
  /** 실제 엣지 함수 코드를 돌리는 가짜 사이트 */
  site: FakeSite
  infra: MemoryInfra
  /** 가짜 지표. 릴리스 ID별 값과 전체 값. 값이 Error면 그 조회가 실패한다 */
  stats: { byRelease: Map<string, Stats | Error>; total: Stats | Error; calls: { release?: string; since: Date; until: Date }[]; down: Error | null }
}

export const DIST = 'E1TESTDIST'
export const REQ_ARN = 'arn:aws:cloudfront::123456789012:function/shop-canary-viewer-request'
export const RES_ARN = 'arn:aws:cloudfront::123456789012:function/shop-canary-viewer-response'

/** Terraform 모듈을 적용하고 함수를 붙인 상태의 배포·함수·버킷 정책 */
export function attachedInfra(config: ResolvedConfig): MemoryInfra {
  const infra = new MemoryInfra()
  const options = toEdgeOptions(config, 'test-secret')
  infra.distributions.set(DIST, {
    DefaultCacheBehavior: {
      TargetOriginId: 's3',
      CachePolicyId: 'cp-optimized',
      FunctionAssociations: { Items: [{ EventType: 'viewer-request', FunctionARN: REQ_ARN }, { EventType: 'viewer-response', FunctionARN: RES_ARN }] },
    },
    Origins: { Items: [{ Id: 's3', DomainName: `${config.provider.bucket}.s3.${config.provider.region}.amazonaws.com`, OriginPath: '' }] },
    CustomErrorResponses: { Items: [{ ErrorCode: 403, ResponsePagePath: '/index.html' }] },
  })
  infra.cachePolicies.set('cp-optimized', { Name: 'CachingOptimized', ParametersInCacheKeyAndForwardedToOrigin: { CookiesConfig: { CookieBehavior: 'none' } } })
  infra.functions.set(REQ_ARN, { code: buildFunctionCode('viewer-request', options), kvsArn: config.provider.kvsArn })
  infra.functions.set(RES_ARN, { code: buildFunctionCode('viewer-response', options), kvsArn: null })
  const base = `arn:aws:s3:::${config.provider.bucket}/${config.provider.prefix}`
  infra.policy = JSON.stringify({
    Statement: [
      { Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject', Resource: `arn:aws:s3:::${config.provider.bucket}/*` },
      { Effect: 'Deny', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject', Resource: [`${base}/_canary/*`, `${base}/*/_release.json`] },
    ],
  })
  return infra
}

/**
 * 가짜 AWS. 기본은 Terraform이 막 만든 상태다: KVS에 "카나리 없음" 값이 있고, 버킷 루트에 사내 배포가 있다.
 * channel에 null을 주면 KVS 키가 아예 없는 상태다.
 */
export function makeCtx(opts: { config?: Partial<CanaryConfig>; channel?: ChannelState | null; run?: RunState | null; key?: string } = {}): TestCtx {
  const config = resolveConfig(opts.config)
  const channel = opts.channel === undefined ? emptyChannel('shop', 1) : opts.channel
  const run = opts.run === undefined ? (channel && channel.canary ? runOf(channel) : null) : opts.run
  const logs: string[] = []
  const store = new MemoryChannelStore(opts.key ?? config.provider.key, channel, run)
  const storage = new MemoryReleaseStorage()
  storage.fast = config.rollback.fast
  const clock = new FakeClock(T0)
  // 함수는 설정의 키를 본다. 테스트가 KVS에 다른 키로 값을 넣었으면 엣지도 읽지 못한다
  const site = new FakeSite(config, store, storage, clock)
  const stats: TestCtx['stats'] = { byRelease: new Map(), total: { samples: 0, errored: 0 }, calls: [], down: null }
  return {
    stats,
    metrics: async () => {
      if (stats.down) throw stats.down
      return {
        getStats: async (input) => {
          stats.calls.push(input)
          const v = input.release === undefined ? stats.total : (stats.byRelease.get(input.release) ?? { samples: 0, errored: 0 })
          if (v instanceof Error) throw v
          return v
        },
      }
    },
    config,
    store,
    storage,
    clock,
    actor: 'tester',
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(`경고: ${m}`) },
    dryRun: false,
    fetch: (url, headers) => site.fetch(url, headers),
    logs,
    fetched: site.requests,
    site,
    infra: attachedInfra(config),
  }
}

/** 빌드 결과 폴더를 임시로 만든다 */
export function makeDist(release: string, extra: Record<string, string> = {}, prefix = '_kk'): { cwd: string; outDir: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'kkanari-'))
  const base = `/${prefix}/${release}/`
  const files: Record<string, string> = {
    'index.html': `<!doctype html><html><head><link rel="stylesheet" href="${base}assets/main.css"><link rel="icon" href="/favicon.ico"></head><body><script type="module" src="${base}assets/main.js"></script></body></html>`,
    'assets/main.js': `console.log(${JSON.stringify(release)})`,
    'assets/main.css': 'body{}',
    'favicon.ico': 'ico',
    ...extra,
  }
  for (const [path, content] of Object.entries(files)) {
    const abs = join(cwd, 'dist', path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return { cwd, outDir: join(cwd, 'dist') }
}

export interface CliRun {
  code: number
  out: string
  err: string
  /** 표준 출력의 마지막 줄 (없으면 표준 오류의 마지막 줄) */
  last: string
}

/** 가짜 AWS로 명령 한 줄을 실행한다. `kkanari`로 시작해도 된다 */
export async function cli(ctx: TestCtx, line: string | string[], io: Partial<CliIo> = {}): Promise<CliRun> {
  const argv = (Array.isArray(line) ? line : line.trim().split(/\s+/)).filter((a, i) => !(i === 0 && a === 'kkanari'))
  let out = ''
  let err = ''
  const code = await runCli(
    argv,
    { stdout: (t) => (out += t), stderr: (t) => (err += t), cwd: io.cwd ?? '/nonexistent', env: {}, interactive: false, ...io },
    { createCtx: async ({ dryRun }) => Object.assign(ctx, { dryRun }) },
  )
  const lines = (out.trim() || err.trim()).split('\n')
  return { code, out, err, last: lines[lines.length - 1] ?? '' }
}

/** 방금 바꾼 명령의 마지막 줄. 평소 문구에 "퍼지는 데 1~2분"이 붙고, "본다"가 "보게 된다"가 된다 */
export function justChanged(line: string): string {
  return line.replace('모두 사내 배포를 본다', '모두 사내 배포를 보게 된다').replace(/ \(앱 ([^)]+)\)$/, '. 엣지 전체에 퍼지는 데 1~2분 걸린다 (앱 $1)')
}

/** 빠른 롤백이 된 뒤의 마지막 줄. "모두 사내 배포를 본다 (앱 shop)" 꼴의 줄에 덮어쓴 릴리스를 적는다 */
export function fastRolledBack(line: string, release: string): string {
  return line.replace(/ \(앱 ([^)]+)\)$/, `. 카나리 ${release}의 첫 화면을 사내 배포의 것으로 덮었다. 엣지에 퍼지는 1~2분 동안에도 새로 여는 화면은 사내 배포다 (앱 $1)`)
}
