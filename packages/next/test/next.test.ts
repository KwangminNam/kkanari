import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'

const { withCanary } = createRequire(import.meta.url)('../src/index.cjs') as typeof import('../src/index.js')

describe('withCanary (Next.js static export)', () => {
  afterEach(() => {
    delete process.env.KKANARI_BASE
    delete process.env.KKANARI_RELEASE
  })

  it('B-07 배포 빌드에서는 assetPrefix와 릴리스 ID를 넣는다', () => {
    process.env.KKANARI_BASE = '/releases/c3d4e5f/'
    process.env.KKANARI_RELEASE = 'c3d4e5f'
    expect(withCanary({ output: 'export', env: { KEEP: '1' }, images: { unoptimized: true } })).toEqual({
      output: 'export',
      images: { unoptimized: true },
      assetPrefix: '/releases/c3d4e5f',
      env: { KEEP: '1', NEXT_PUBLIC_KKANARI_RELEASE: 'c3d4e5f' },
    })
  })
  it("B-08 output이 'export'가 아니면 배포 빌드를 실패시킨다", () => {
    process.env.KKANARI_BASE = '/releases/c3d4e5f/'
    expect(() => withCanary({})).toThrow('static export')
    expect(() => withCanary({ output: 'standalone' })).toThrow('static export')
  })
  it('B-12 로컬 개발에서는 설정을 건드리지 않고 release만 local', () => {
    expect(withCanary({ output: 'standalone', reactStrictMode: true })).toEqual({
      output: 'standalone',
      reactStrictMode: true,
      env: { NEXT_PUBLIC_KKANARI_RELEASE: 'local' },
    })
    expect(withCanary()).toEqual({ env: { NEXT_PUBLIC_KKANARI_RELEASE: 'local' } })
  })
  it('이미 있는 assetPrefix·basePath와는 함께 쓰지 못한다', () => {
    process.env.KKANARI_BASE = '/releases/c3d4e5f/'
    expect(() => withCanary({ output: 'export', assetPrefix: 'https://cdn.example.com' })).toThrow('assetPrefix')
    expect(() => withCanary({ output: 'export', basePath: '/shop' })).toThrow('basePath')
  })
  it('ESM으로도 불러올 수 있다', async () => {
    const mod = await import('../src/index.mjs')
    expect(mod.withCanary({ reactStrictMode: true })).toEqual(withCanary({ reactStrictMode: true }))
    expect(mod.default).toBe(mod.withCanary)
  })
})
