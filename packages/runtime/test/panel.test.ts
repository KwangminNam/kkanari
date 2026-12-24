import { afterEach, describe, expect, it, vi } from 'vitest'
import { decidePanel, takeMissingPin, trackTab } from '../src/panel-gate.js'
import { pinUrl, readView, renderPanel } from '../src/panel.js'

function memory(init: Record<string, string> = {}) {
  const data = { ...init }
  return { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v), data }
}

describe('탭마다 보던 버전을 기억한다 (끝난 버전을 탭이 스스로 알아챈다)', () => {
  it('미리 보기를 보던 탭이 새로고침했는데 그 버전이 아니면, 그 탭이 알린다. 새로고침해도 계속 알린다', () => {
    const tab = memory()
    expect(trackTab(tab, 'pv1', false)).toBe(null)
    // 그새 미리 보기가 지워졌다. 엣지는 사내 배포를 준다(고정 표시 없음)
    expect(trackTab(tab, null, false)).toBe('pv1')
    expect(trackTab(tab, null, false)).toBe('pv1')
    // 다른 탭이 쿠키 표시를 먼저 읽어 지웠어도 상관없다
    const other = memory()
    trackTab(other, 'pv1', false)
    expect(trackTab(other, null, false)).toBe('pv1')
  })
  it('다시 어떤 버전에 고정되면 안내를 지운다', () => {
    const tab = memory()
    trackTab(tab, 'pv1', false)
    trackTab(tab, null, false)
    expect(trackTab(tab, 'pv2', false)).toBe(null)
    expect(trackTab(tab, null, false)).toBe('pv2')
  })
  it('보던 것과 다른 버전으로 고정되면 알리고, 닫아 둔 패널도 다시 띄운다', () => {
    const tab = memory()
    trackTab(tab, 'pv1', false)
    tab.setItem('__kkanari_panel', '0')
    expect(trackTab(tab, 'pv2', false)).toBe('pv1')
    expect(tab.getItem('__kkanari_panel')).toBe('')
    // 닫을 때까지 계속 알린다
    expect(trackTab(tab, 'pv2', false)).toBe('pv1')
    expect(renderPanel(readView({ channel: 'preview', timingRelease: 'pv2', buildRelease: 'pv2', pinned: true, navigationType: 'navigate', want: null, missing: 'pv1' }))).toContain('이 탭에서 보던 pv1가 아니다. 지금은 pv2를 보고 있다')
  })

  it('닫아 둔 탭에서 새 링크를 열면 패널이 다시 뜬다', () => {
    const tab = memory()
    tab.setItem('__kkanari_panel', '0')
    expect(trackTab(tab, 'pv1', false)).toBe(null)
    expect(decidePanel({ search: '', storage: tab, pinned: true })).toBe(true)
    // 같은 버전을 보는 동안 닫으면 닫힌 채로 있다
    tab.setItem('__kkanari_panel', '0')
    trackTab(tab, 'pv1', false)
    expect(decidePanel({ search: '', storage: tab, pinned: true })).toBe(false)
  })

  it('본 적 없는 탭: 엣지가 남긴 표시(쿠키)가 있으면 알리고, 그 탭은 새로고침해도 계속 알린다', () => {
    const tab = memory()
    expect(trackTab(tab, null, false)).toBe(null)
    expect(trackTab(tab, null, true)).toBe('?')
    expect(trackTab(tab, null, false)).toBe('?')
  })
  it('저장소를 못 쓰면 쿠키 표시만으로 한 번 알린다', () => {
    const broken = { getItem: () => { throw new Error('x') }, setItem: () => { throw new Error('x') } }
    expect(trackTab(broken, null, true)).toBe('?')
    expect(trackTab(broken, null, false)).toBe(null)
    expect(trackTab(null, null, true)).toBe('?')
  })
})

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
  // 엣지가 보낸 릴리스와 빌드에 적힌 릴리스가 같다 (평소). 다르면 방금 롤백된 것이다 (아래 '빠른 롤백')
  const base = { timingRelease: 'c3d4e5f', buildRelease: 'c3d4e5f', pinned: false, navigationType: 'navigate', want: null }

  it('채널·릴리스·고정 여부', () => {
    const v = readView({ ...base, channel: 'canary', pinned: true })
    expect(v).toEqual({ channel: 'canary', release: 'c3d4e5f', pinned: true, segment: null, unknown: null, noCanary: false, assumed: false, missing: null, chose: null, rolledBack: null })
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
    expect(readView({ ...base, buildRelease: 'local', channel: null, timingRelease: null, navigationType: 'back_forward' })).toMatchObject({
      unknown: 'restored',
      release: 'local',
    })
    // 카나리 빌드인데 헤더가 없으면 모른다고 한다
    expect(renderPanel(readView({ ...base, channel: null, timingRelease: null, buildRelease: 'c3d4e5f' }))).toContain('엣지 응답 헤더가 없다')
  })
  it('사내 배포 빌드는 헤더가 없어도 stable이다 (깊은 주소는 오류 응답으로 나가 엣지가 헤더를 못 붙인다)', () => {
    const v = readView({ ...base, buildRelease: 'local', channel: null, timingRelease: null })
    expect(v).toMatchObject({ channel: 'stable', release: 'local', unknown: null, assumed: true })
    const html = renderPanel(v)
    expect(html).toContain('data-ch="stable"')
    expect(html).not.toContain('알 수 없음')
    expect(html).toContain('사내 배포 빌드')
    // canary로 고정하려 했는데 사내 배포가 왔으면 canary가 없다는 것도 말한다
    expect(renderPanel(readView({ ...base, buildRelease: 'local', channel: null, timingRelease: null, want: 'canary' }))).toContain('지금 canary가 없다')
  })
  it('이 탭이 보던 버전이 끝났으면 그 이름을 말한다', () => {
    const html = renderPanel(readView({ ...base, buildRelease: 'local', channel: null, timingRelease: null, missing: 'pv1' }))
    expect(html).toContain('이 탭에서 보던 pv1')
    expect(html).toContain('<div class="card" role="dialog"')
  })
  it('사내 배포로 고정했으면 stable이 눌린 상태다 (사내 배포 응답에는 고정 표시가 실려 오지 않는다)', () => {
    const html = renderPanel(readView({ ...base, buildRelease: 'local', channel: null, timingRelease: null, chose: 'stable' }))
    expect(html).toContain('data-t="stable" aria-pressed="true"')
    expect(html).toContain('data-t="off" aria-pressed="false"')
  })
  it('긴 릴리스 ID도 배지에서 서로 구분된다', () => {
    const a = renderPanel(readView({ ...base, channel: 'preview', timingRelease: 'r20261223-154825', buildRelease: 'r20261223-154825' }))
    const b = renderPanel(readView({ ...base, channel: 'preview', timingRelease: 'r20261223-160102', buildRelease: 'r20261223-160102' }))
    const id = (h: string) => /<span class="id">([^<]*)</.exec(h)![1]
    expect(id(a)).not.toBe(id(b))
  })
  it('열려던 버전이 지금 없으면 그렇게 말하고, 접지 않은 채로 보여 준다', () => {
    const html = renderPanel(readView({ ...base, buildRelease: 'local', channel: null, timingRelease: null, missing: '?' }))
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
    expect(renderPanel(readView({ ...base, channel: 'fixed', segment: 'app-old', timingRelease: '0ldapp1', buildRelease: '0ldapp1' }))).toContain('data-ch="fixed"')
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

describe('빠른 롤백: 헤더는 옛 릴리스인데 화면은 사내 배포다', () => {
  const env = { channel: 'canary' as const, timingRelease: 'a1b2c3d', buildRelease: 'local', pinned: true, navigationType: 'navigate', want: null }
  it('패널은 헤더가 아니라 빌드를 믿는다: stable이고, 그 릴리스가 방금 끝났다고 알린다', () => {
    const v = readView(env)
    expect(v).toMatchObject({ channel: 'stable', release: 'local', pinned: false, rolledBack: 'a1b2c3d' })
    const html = renderPanel(v)
    expect(html).toContain('a1b2c3d는 방금 끝났다(롤백). 지금 보는 것은 사내 배포다')
    expect(html).not.toContain('canary로 고정됐다')
    // 놓치지 않게 카드를 열어 둔다
    expect(html).not.toMatch(/class="card" hidden/)
  })
  it('미리 보기로 보던 릴리스가 롤백돼도 같다', () => {
    expect(readView({ ...env, channel: 'preview' }).rolledBack).toBe('a1b2c3d')
  })
  it('카나리 빌드가 카나리 헤더와 함께 오면 평소와 같다', () => {
    expect(readView({ ...env, buildRelease: 'a1b2c3d' })).toMatchObject({ channel: 'canary', release: 'a1b2c3d', rolledBack: null })
  })
  it('사내 배포를 사내 배포라고 한 응답(카나리 중 뽑히지 않음)도 평소와 같다', () => {
    expect(readView({ ...env, channel: 'stable', timingRelease: 'root', pinned: false }).rolledBack).toBe(null)
  })
})
