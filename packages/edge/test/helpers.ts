import { createHash } from 'node:crypto'
import { defaultEdgeOptions } from '../src/build.js'
import type { ChannelState, EdgeDeps, EdgeOptions, RouteInput } from '../src/types.js'

export const deps: EdgeDeps = {
  sha256: (s) => createHash('sha256').update(s).digest('hex'),
}

/** 테스트의 지금 시각(초) */
export const NOW = 1_800_000_000

export function options(patch: Partial<EdgeOptions> = {}): EdgeOptions {
  return { ...defaultEdgeOptions('test-secret'), ...patch }
}

export function state(patch: Partial<ChannelState> = {}): ChannelState {
  return { canary: 'c3d4e5f', weight: 25, salt: 'c3d4e5f', previews: [], segments: [], fixed: {}, expires: null, app: 'shop', rev: 1, ...patch }
}

export function input(uri: string, patch: Partial<RouteInput> = {}): RouteInput {
  return {
    uri,
    pinQuery: undefined,
    cookies: {},
    ip: '203.0.113.7',
    userAgent: 'Mozilla/5.0 (Macintosh) Chrome/131.0',
    acceptLanguage: 'ko-KR,ko;q=0.9',
    now: NOW,
    ...patch,
  }
}

/** 고정 시드 난수 (테스트 재현용) */
export function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

export function randomVisitorId(rand: () => number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let out = ''
  for (let i = 0; i < 16; i++) out += chars[Math.floor(rand() * chars.length)]
  return out
}
