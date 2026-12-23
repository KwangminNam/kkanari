import { afterEach, describe, expect, it, vi } from 'vitest'
import { decidePanel, takeMissingPin } from '../src/panel-gate.js'
import { pinUrl, readView, renderPanel } from '../src/panel.js'

function memory(init: Record<string, string> = {}) {
  const data = { ...init }
  return { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v), data }
}

describe('패널을 띄울지 (P)', () => {
  it('열려던 버전이 없다는 표시(쿠키)가 있으면 닫아 둔 패널도 띄운다. 표시는 읽고 지운다', () => {
    const doc = { cookie: 'a=1; __cv_pin=-; b=2' }
    expect(takeMissingPin(doc)).toBe(true)
    expect(doc.cookie).toBe('__cv_pin=; Path=/; Max-Age=0')
    expect(takeMissingPin({ cookie: 'a=1; __cv_pin=c3d4e5f' })).toBe(false)
    expect(takeMissingPin({ cookie: '' })).toBe(false)
    expect(takeMissingPin({ cookie: 'shop_pin=-' })).toBe(true)
    expect(decidePanel({ search: '', storage: memory({ __kkanari_panel: '0' }), pinned: false, missing: true })).toBe(true)
    expect(decidePanel({ search: '', storage: memory(), pinned: false, missing: false })).toBe(false)
  })
  it('일반 방문자에게는 뜨지 않는다', () => {
    expect(decidePanel({ search: '', storage: memory(), pinned: false })).toBe(false)
    expect(decidePanel({ search: '?q=1', storage: null, pinned: false })).toBe(false)
  })
  it('?__kkanari_debug=1이면 켜고 같은 탭 동안 기억한다. =0이면 끈다', () => {
    const s = memory()
    expect(decidePanel({ search: '?__kkanari_debug=1', storage: s, pinned: false })).toBe(true)
    expect(decidePanel({ search: '', storage: s, pinned: false })).toBe(true)
    expect(decidePanel({ search: '?__kkanari_debug=0', storage: s, pinned: true })).toBe(false)
    expect(decidePanel({ search: '', storage: s, pinned: true })).toBe(false)
  })
  it('고정된 화면이면 켠다. 고정을 풀 수단이 보여야 한다', () => {
    expect(decidePanel({ search: '', storage: memory(), pinned: true })).toBe(true)
  })
  it('저장소가 예외를 던져도 쿼리대로 한다', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(decidePanel({ search: '?__kkanari_debug=1', storage: broken, pinned: false })).toBe(true)
    expect(decidePanel({ search: '', storage: broken, pinned: false })).toBe(false)
  })
})

describe('고정 주소', () => {
  it('다른 쿼리와 해시는 그대로 두고 __canary만 바꾼다', () => {
    expect(pinUrl('https://shop.example/cart?sort=price#top', 'canary')).toBe(
      'https://shop.example/cart?sort=price&__canary=canary#top',
    )
    expect(pinUrl('https://shop.example/?__canary=stable', 'off')).toBe('https://shop.example/?__canary=off')
  })
  it('경로가 //로 시작해도 다른 도메인 주소가 되지 않는다', () => {
    const href = pinUrl('https://shop.example//evil.com/', 'stable')
    expect(new URL(href, 'https://shop.example/').origin).toBe('https://shop.example')
  })
})

describe('패널 화면', () => {
  const base = { timingRelease: 'c3d4e5f', buildRelease: 'local', pinned: false, navigationType: 'navigate', want: null }

  it('채널·릴리스·고정 여부', () => {
    const v = readView({ ...base, channel: 'canary', pinned: true })
    expect(v).toEqual({ channel: 'canary', release: 'c3d4e5f', pinned: true, segment: null, unknown: null, noCanary: false, assumed: false, missing: false })
    const html = renderPanel(v)
    expect(html).toContain('data-t="canary" aria-pressed="true"')
    expect(html).toContain('고정됐다')
  })
  it('분배로 canary가 된 화면은 "자동"이 눌린 상태다', () => {
    const html = renderPanel(readView({ ...base, channel: 'canary' }))
    expect(html).toContain('data-t="off" aria-pressed="true"')
    expect(html).not.toContain('고정됐다')
  })
  it('채널을 모르면 이유를 보여 준다', () => {
    expect(readView({ ...base, channel: null, timingRelease: null, navigationType: 'back_forward' })).toMatchObject({
      unknown: 'restored',
      release: 'local',
    })
    // 카나리 빌드인데 헤더가 없으면 모른다고 한다
    expect(renderPanel(readView({ ...base, channel: null, timingRelease: null, buildRelease: 'c3d4e5f' }))).toContain('엣지 응답 헤더가 없다')
  })
  it('사내 배포 빌드는 헤더가 없어도 stable이다 (깊은 주소는 오류 응답으로 나가 엣지가 헤더를 못 붙인다)', () => {
    const v = readView({ ...base, channel: null, timingRelease: null })
    expect(v).toMatchObject({ channel: 'stable', release: 'local', unknown: null, assumed: true })
    const html = renderPanel(v)
    expect(html).toContain('data-ch="stable"')
    expect(html).not.toContain('알 수 없음')
    expect(html).toContain('사내 배포 빌드')
    // canary로 고정하려 했는데 사내 배포가 왔으면 canary가 없다는 것도 말한다
    expect(renderPanel(readView({ ...base, channel: null, timingRelease: null, want: 'canary' }))).toContain('지금 canary가 없다')
  })
  it('열려던 버전이 지금 없으면 그렇게 말하고, 접지 않은 채로 보여 준다', () => {
    const html = renderPanel(readView({ ...base, channel: null, timingRelease: null, missing: true }))
    expect(html).toContain('열려던 버전은 지금 없다')
    expect(html).toContain('<div class="card" role="dialog"')
    expect(html).toContain('aria-expanded="true"')
    expect(renderPanel(readView({ ...base, channel: 'stable' }))).toContain('<div class="card" hidden')
  })
  it('canary로 고정하려 했는데 canary가 없으면 알려 준다', () => {
    expect(renderPanel(readView({ ...base, channel: 'stable', want: 'canary' }))).toContain('지금 canary가 없다')
  })
  it('대상 지정으로 받은 화면이면 대상 이름을 보여 준다', () => {
    const html = renderPanel(readView({ ...base, channel: 'canary', segment: 'internal' }))
    expect(html).toContain('대상 지정: internal')
    expect(renderPanel(readView({ ...base, channel: 'fixed', segment: 'app-old', timingRelease: '0ldapp1' }))).toContain('data-ch="fixed"')
  })
  it('헤더 값을 그대로 HTML에 넣지 않는다', () => {
    const html = renderPanel(readView({ ...base, channel: 'stable', timingRelease: '<img src=x onerror=alert(1)>' }))
    expect(html).not.toContain('<img')
  })
})

describe('isPinned', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('엣지가 실어 준 canary-pinned를 읽는다', async () => {
    vi.resetModules()
    const { isPinned } = await import('../src/index.js')
    expect(isPinned()).toBeNull()
    vi.stubGlobal('performance', {
      getEntriesByType: () => [
        { serverTiming: [{ name: 'canary-channel', description: 'canary' }, { name: 'canary-pinned', description: '1' }] },
      ],
    })
    expect(isPinned()).toBe(true)
    vi.stubGlobal('performance', {
      getEntriesByType: () => [{ serverTiming: [{ name: 'canary-channel', description: 'stable' }] }],
    })
    expect(isPinned()).toBe(false)
  })
})
