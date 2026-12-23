import { FUNCTION_SIZE_LIMIT, PROTO, buildFunctionCode } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import { configId, toEdgeOptions, validateConfig, type CanaryConfig } from '../src/core/config.js'
import { baseConfig, resolveConfig } from './helpers.js'

function errorsOf(patch: Record<string, unknown>): string[] {
  const res = validateConfig({ ...baseConfig, ...patch } as CanaryConfig)
  return res.ok ? [] : res.errors.map((e) => e.path)
}

describe('설정 (새 구조)', () => {
  it('A15 KVS 키 이름에 점을 쓸 수 없다. 키가 state.run이면 다른 앱의 state와 진행 상태 키가 겹친다', () => {
    const provider = (key: string) => ({ provider: { ...baseConfig.provider, key } })
    expect(errorsOf(provider('state.run'))).toEqual(['provider.key'])
    expect(errorsOf(provider('shop.state'))).toEqual(['provider.key'])
    expect(errorsOf(provider('a/b'))).toEqual(['provider.key'])
    expect(errorsOf(provider('shop-state_2'))).toEqual([])
  })
  it('기본값: 폴더 _kk, 유효 시간 30분, 상태 주소 공개, 시작 비율 5%', () => {
    const c = resolveConfig()
    expect(c.provider).toMatchObject({ prefix: '_kk', key: 'state', publicStatus: true, siteUrl: 'https://shop.example.com' })
    expect(c.rollout).toMatchObject({ steps: [], initialWeight: 5, leaseMs: 30 * 60_000 })
    expect(c.routing.pagePatterns).toEqual([])
  })
  it('SPA만 받는다. static과 trailingSlash는 아직 지원하지 않는다고 말한다', () => {
    expect(errorsOf({ routing: {} })).toEqual([])
    expect(errorsOf({ routing: { mode: 'spa', pagePatterns: ['/user/*'] } })).toEqual([])
    expect(errorsOf({ routing: { mode: 'static' } })).toEqual(['routing.mode'])
    expect(errorsOf({ routing: { trailingSlash: true } })).toEqual(['routing.mode'])
    expect(errorsOf({ routing: { mode: 'ssr' } })).toEqual(['routing.mode'])
  })
  it('유효 시간: 5분 이상이거나 false', () => {
    expect(resolveConfig({ rollout: { steps: [{ weight: 5 }], lease: '30m' } }).rollout.leaseMs).toBe(1_800_000)
    expect(resolveConfig({ rollout: { steps: [{ weight: 5 }], lease: false } }).rollout.leaseMs).toBeNull()
    for (const lease of ['1m', '10', true, 0]) expect(errorsOf({ rollout: { steps: [{ weight: 5 }], lease } }), String(lease)).toEqual(['rollout.lease'])
  })
  it('사이트 주소는 경로 없는 https 주소', () => {
    const p = baseConfig.provider
    for (const siteUrl of ['http://shop.example.com', 'https://shop.example.com/', 'https://shop.example.com/app', 'shop.example.com']) {
      expect(errorsOf({ provider: { ...p, siteUrl } }), siteUrl).toEqual(['provider.siteUrl'])
    }
    expect(resolveConfig({ provider: { ...p, siteUrl: undefined } }).provider.siteUrl).toBeNull()
    expect(errorsOf({ provider: { ...p, publicStatus: 'no' } })).toEqual(['provider.publicStatus'])
  })
  it('모르는 항목은 거절한다 (오타로 기본값이 조용히 쓰이지 않게)', () => {
    expect(errorsOf({ provider: { ...baseConfig.provider, prefx: 'x' } })).toEqual(['provider.prefx'])
    expect(errorsOf({ rollout: { steps: [{ weight: 5 }], leese: '1h' } })).toEqual(['rollout.leese'])
  })
  it('IPv6 대역은 거절하고 대신 쓸 조건을 알려 준다', () => {
    const res = validateConfig({ ...baseConfig, segments: { internal: { ip: ['10.0.0.0/8', '2001:db8::/32'] } } })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors[0]).toMatchObject({ path: 'segments.internal.ip[1]' })
      expect(res.errors[0]!.message).toContain('헤더나 쿠키')
    }
  })
})

describe('엣지 함수 옵션', () => {
  it('설정에서 만든 옵션으로 두 함수가 한도 안에 만들어진다', () => {
    const opts = toEdgeOptions(resolveConfig(), 's'.repeat(32))
    expect(opts).toMatchObject({ proto: PROTO, key: 'state', prefix: '_kk', now: true, cookie: '__cv' })
    expect(opts).not.toHaveProperty('routing')
    expect(opts).not.toHaveProperty('segments')
    for (const kind of ['viewer-request', 'viewer-response'] as const) {
      expect(Buffer.byteLength(buildFunctionCode(kind, opts))).toBeLessThan(FUNCTION_SIZE_LIMIT)
    }
  })
  it('설정 확인값은 앱 이름·KVS·키가 같으면 같고, 하나라도 다르면 다르다', () => {
    const base = resolveConfig()
    const id = configId(base)
    expect(id).toMatch(/^[0-9a-f]{8}$/)
    expect(toEdgeOptions(base, 'x').id).toBe(id)
    expect(configId(resolveConfig())).toBe(id)
    expect(configId(resolveConfig({ app: 'toss' }))).not.toBe(id)
    expect(configId(resolveConfig({ provider: { ...baseConfig.provider, key: 'other' } }))).not.toBe(id)
    expect(configId(resolveConfig({ provider: { ...baseConfig.provider, kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/zzzz' } }))).not.toBe(id)
  })
  it('상태 주소를 끄면 함수 옵션에도 꺼진다', () => {
    expect(toEdgeOptions(resolveConfig({ provider: { ...baseConfig.provider, publicStatus: false } }), 'x').now).toBe(false)
  })
  it('개수 안이어도 함수 크기(10KB)를 넘는 설정은 거절한다', () => {
    const big = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`seg-${i}`, { userAgent: `P${i}/[0-9]+\\.|${'x'.repeat(180)}`, header: { name: `x-team-${i}`, value: 'v'.repeat(200) }, cookie: { name: `team_${i}`, value: 'c'.repeat(200) } }]),
    )
    const res = validateConfig({ ...baseConfig, segments: big })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.errors[0]!.message).toContain('10240B')
  })
})
