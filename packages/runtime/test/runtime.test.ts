import { afterEach, describe, expect, it, vi } from 'vitest'

async function load() {
  vi.resetModules()
  return import('../src/index.js')
}

describe('@kkanari/runtime', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.NEXT_PUBLIC_KKANARI_RELEASE
  })

  it('B-12 아무 정보도 없으면 local', async () => {
    expect((await load()).release).toBe('local')
  })
  it('빌드 도구가 치환한 값을 가장 먼저 쓴다', async () => {
    vi.stubGlobal('__KKANARI_RELEASE__', 'c3d4e5f')
    process.env.NEXT_PUBLIC_KKANARI_RELEASE = 'other'
    expect((await load()).release).toBe('c3d4e5f')
  })
  it('Next.js 환경변수, 그다음 meta 태그', async () => {
    process.env.NEXT_PUBLIC_KKANARI_RELEASE = 'e5f6a7b'
    expect((await load()).release).toBe('e5f6a7b')
    delete process.env.NEXT_PUBLIC_KKANARI_RELEASE
    vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'meta-rel' }) })
    expect((await load()).release).toBe('meta-rel')
  })
  it('채널은 Server-Timing에서 읽고, 없으면 null', async () => {
    const { getChannel, isCanary } = await load()
    expect(getChannel()).toBeNull()
    expect(isCanary()).toBeNull()

    const timing = (description: string) => ({
      getEntriesByType: () => [{ serverTiming: [{ name: 'cdn-cache', description: 'HIT' }, { name: 'canary-channel', description }] }],
    })
    vi.stubGlobal('performance', timing('canary'))
    expect(getChannel()).toBe('canary')
    expect(isCanary()).toBe(true)
    vi.stubGlobal('performance', timing('stable'))
    expect(isCanary()).toBe(false)
    vi.stubGlobal('performance', timing('<script>'))
    expect(getChannel()).toBeNull()
  })
  it('조각을 못 받으면 탭마다 한 번만 새로고침한다', async () => {
    const listeners = new Map<string, (e: unknown) => void>()
    const store = new Map<string, string>()
    const reload = vi.fn()
    vi.stubGlobal('window', {
      addEventListener: (name: string, fn: (e: unknown) => void) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
      location: { reload },
    })
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
    const { reloadOnChunkError } = await load()
    const off = reloadOnChunkError()

    listeners.get('unhandledrejection')!({ reason: new Error('무관한 오류') })
    expect(reload).not.toHaveBeenCalled()
    listeners.get('unhandledrejection')!({ reason: { name: 'ChunkLoadError', message: 'Loading chunk 3 failed' } })
    listeners.get('vite:preloadError')!({ preventDefault: () => {} })
    expect(reload).toHaveBeenCalledTimes(1)

    off()
    expect(listeners.size).toBe(0)
  })
})
