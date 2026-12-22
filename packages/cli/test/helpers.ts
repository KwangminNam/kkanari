import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ChannelState } from '@kkanari/edge'
import { runCli, type CliIo } from '../src/cli.js'
import type { Ctx } from '../src/commands/context.js'
import { emptyChannel } from '../src/core/actions.js'
import { validateConfig, type CanaryConfig, type ResolvedConfig } from '../src/core/config.js'
import type { RunState } from '../src/core/run.js'
import { FakeClock, MemoryChannelStore, MemoryReleaseStorage } from '../src/testing/index.js'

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
  fetched: string[]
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
  const fetched: string[] = []
  return {
    config,
    store: new MemoryChannelStore(opts.key ?? config.provider.key, channel, run),
    storage: new MemoryReleaseStorage(),
    clock: new FakeClock(T0),
    actor: 'tester',
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(`경고: ${m}`) },
    dryRun: false,
    fetch: async (url) => {
      fetched.push(url)
      return { status: 200 }
    },
    logs,
    fetched,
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
