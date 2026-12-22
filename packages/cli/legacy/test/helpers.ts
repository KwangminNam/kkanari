import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ChannelState } from '@kkanari/edge'
import type { Ctx } from '../src/commands/context.js'
import { validateConfig, type CanaryConfig, type ResolvedConfig } from '../src/core/config.js'
import {
  FakeClock,
  FakeMetrics,
  MemoryChannelStore,
  MemoryLogger,
  MemoryReleaseStorage,
  RecordingNotifier,
} from '../src/testing/index.js'

export const STABLE = 'a1b2c3d'
export const CANARY = 'c3d4e5f'
export const MIN = 60_000

export const baseConfig: CanaryConfig = {
  app: 'shop',
  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'shop-releases',
    kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd',
  },
  build: { command: 'true', outDir: 'dist' },
  rollout: {
    steps: [
      { weight: 5, pause: '30m' },
      { weight: 25, pause: '1h' },
      { weight: 100, approval: true },
    ],
  },
}

export function resolveConfig(patch: Partial<CanaryConfig> = {}): ResolvedConfig {
  const res = validateConfig({ ...baseConfig, ...patch })
  if (!res.ok) throw new Error(JSON.stringify(res.errors))
  return res.config
}

export interface TestCtx extends Ctx {
  store: MemoryChannelStore
  storage: MemoryReleaseStorage
  metrics: FakeMetrics
  notifier: RecordingNotifier
  clock: FakeClock
  log: MemoryLogger
}

export function makeCtx(opts: { config?: Partial<CanaryConfig>; channel?: ChannelState | null; releases?: string[] } = {}): TestCtx {
  const clock = new FakeClock()
  const channel =
    opts.channel === undefined ? { stable: STABLE, canary: null, weight: 0, salt: STABLE, previews: [] } : opts.channel
  const storage = new MemoryReleaseStorage()
  storage.now = () => clock.now()
  for (const id of opts.releases ?? [STABLE, CANARY]) storage.seed(id)
  if (channel) storage.mirror = channel.stable
  return {
    config: resolveConfig(opts.config),
    store: new MemoryChannelStore(channel ?? undefined),
    storage,
    metrics: new FakeMetrics(),
    notifier: new RecordingNotifier(),
    clock,
    actor: 'tester',
    log: new MemoryLogger(),
    dryRun: false,
  }
}

/** 빌드 결과 폴더를 임시로 만든다 */
export function makeDist(release: string, extra: Record<string, string> = {}, prefix = 'releases'): { cwd: string; outDir: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'kkanari-'))
  const base = `/${prefix}/${release}/`
  const files: Record<string, string> = {
    'index.html': `<!doctype html><html><head><link rel="stylesheet" href="${base}assets/main.css"><link rel="icon" href="/favicon.ico"></head><body><script type="module" src="${base}assets/main.js"></script></body></html>`,
    'assets/main.js': `console.log(${JSON.stringify(release)})`,
    'assets/main.css': 'body{}',
    'assets/main.js.map': '{}',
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
