/**
 * 앱 안 패널. 이 화면이 어느 버전인지 보여 주고, **내 브라우저 하나만** canary·stable로 고정한다.
 *
 * 운영 조작(비율, 승인, 롤백)은 넣지 않는다. 그러려면 AWS 자격증명이 브라우저에 있어야 한다.
 * 그 일은 `kkanari ui`가 한다.
 *
 *   import { mountPanel } from '@kkanari/runtime/panel'
 *   if (shouldShowPanel()) mountPanel()
 */
import { getChannel, getSegment, release as buildRelease, type Channel } from './index.js'
import { GONE_KEY, MISSING_FLAG, PANEL_KEY, SEEN_KEY, shouldShowPanel, takeMissingPin } from './panel-gate.js'
import { serverTiming } from './timing.js'

export { shouldShowPanel, decidePanel } from './panel-gate.js'

export type PinTarget = 'canary' | 'stable' | 'off'

export interface PanelOptions {
  position?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left'
}

const TAG = 'kkanari-panel'
const WANT_KEY = '__kkanari_panel_want'

/**
 * 지금 주소에서 `__canary`만 바꾼 주소. 다른 쿼리와 해시는 그대로 둔다.
 * 경로만 돌려주면 `//evil.com/` 같은 경로가 다른 도메인 주소가 되므로 origin까지 붙인 전체 주소를 쓴다
 */
export function pinUrl(href: string, target: PinTarget): string {
  const url = new URL(href)
  url.searchParams.set('__canary', target)
  return url.href
}

export interface PanelView {
  channel: Channel | null
  release: string
  pinned: boolean
  /** 대상 지정으로 정해졌으면 그 이름 */
  segment: string | null
  /** 채널을 모를 때 이유 */
  unknown: 'restored' | 'no-header' | null
  /** 방금 canary 고정을 눌렀는데 canary가 없었다 */
  noCanary: boolean
  /** 엣지 헤더는 없지만 사내 배포 빌드라서 stable로 본 것이다 */
  assumed: boolean
  /** 열려던 버전이나 이 탭이 보던 버전이 지금은 없다. 그 릴리스 ID, 모르면 '?' */
  missing: string | null
  /** 이 탭에서 패널로 고른 것. 사내 배포 응답에는 고정 표시가 실려 오지 않아 탭이 기억한다 */
  chose: PinTarget | null
  /**
   * 엣지는 이 릴리스로 보냈는데 화면은 사내 배포 빌드다. 그 릴리스는 방금 롤백됐다.
   * 롤백은 그 릴리스의 첫 화면을 사내 배포의 것으로 덮어쓴다. 엣지에 퍼지는 1분쯤 동안 헤더는 옛 릴리스를 말한다
   */
  rolledBack: string | null
}

export function readView(env: {
  channel: Channel | null
  timingRelease: string | null
  buildRelease: string
  pinned: boolean
  navigationType: string | null
  want: string | null
  segment?: string | null
  missing?: string | null
  chose?: string | null
}): PanelView {
  // 깊은 주소(/products/1)의 사내 배포는 CloudFront의 오류 응답으로 나가고, 그 응답에는 엣지가 헤더를 붙이지 못한다.
  // 그래도 이 빌드가 카나리 빌드가 아니라는 것은 빌드에 적힌 릴리스 ID('local')로 안다
  const assumed = !env.channel && env.buildRelease === 'local' && env.navigationType !== 'back_forward'
  // 헤더는 카나리(또는 미리 보기) 릴리스인데 이 빌드는 사내 배포다: 방금 롤백된 릴리스의 자리에 사내 배포의 화면이 들어 있다.
  // 헤더를 믿고 "canary"라고 하면 옛 화면을 새 버전으로 알고 확인하게 된다. 빌드에 적힌 것을 믿는다
  const rolledBack = env.channel && env.channel !== 'stable' && env.buildRelease === 'local' && env.timingRelease && env.timingRelease !== 'root' ? env.timingRelease : null
  if (rolledBack) {
    return { channel: 'stable', release: env.buildRelease, pinned: false, segment: null, unknown: null, noCanary: false, assumed: false, missing: env.missing || null, chose: null, rolledBack }
  }
  const channel: Channel | null = env.channel ?? (assumed ? 'stable' : null)
  const unknown = channel ? null : env.navigationType === 'back_forward' ? 'restored' : 'no-header'
  return {
    channel,
    release: env.timingRelease || env.buildRelease,
    pinned: env.channel ? env.pinned : false,
    segment: env.channel ? (env.segment ?? null) : null,
    unknown,
    noCanary: env.want === 'canary' && channel !== null && channel !== 'canary',
    assumed,
    missing: env.missing || null,
    // 엣지가 알려 주면 그것을 쓴다. 헤더가 없을 때만 탭의 기억을 쓴다
    chose: !env.channel && env.chose === 'stable' ? 'stable' : null,
    rolledBack: null,
  }
}

/** 로더가 남긴 "보던 버전이 없다" 표시. 로더 없이 직접 붙인 앱은 탭의 기억과 쿠키를 바로 읽는다 */
function readGone(): string | null {
  try {
    const flag = (window as unknown as Record<string, unknown>)[MISSING_FLAG]
    if (typeof flag === 'string' && flag) return flag
    return session()?.getItem(GONE_KEY) || (takeMissingPin(document) ? '?' : null)
  } catch {
    return null
  }
}

const CHOSE_KEY = '__kkanari_chose'
function readChose(): string | null {
  try {
    return session()?.getItem(CHOSE_KEY) || null
  } catch {
    return null
  }
}

function navigationType(): string | null {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    return nav ? nav.type : null
  } catch {
    return null
  }
}

function session(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

function takeWant(): string | null {
  const s = session()
  if (!s) return null
  try {
    const v = s.getItem(WANT_KEY)
    s.removeItem(WANT_KEY)
    return v
  } catch {
    return null
  }
}

const CSS = `
:host { all: initial; position: fixed; z-index: 2147483646; font: 500 13px/1.3 -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Segoe UI", Roboto, sans-serif; color: #e8eaec; }
:host([data-pos="bottom-right"]) { right: 16px; bottom: 16px; }
:host([data-pos="bottom-left"]) { left: 16px; bottom: 16px; }
:host([data-pos="top-right"]) { right: 16px; top: 16px; }
:host([data-pos="top-left"]) { left: 16px; top: 16px; }
* { box-sizing: border-box; }
button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; padding: 0; }
button:focus-visible { outline: 2px solid #f5c400; outline-offset: 2px; }
.badge { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 12px 0 10px; border-radius: 16px; background: #16191c; box-shadow: 0 0 0 1px #2a3036, 0 6px 20px rgba(0,0,0,.35); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #69717a; flex: none; }
[data-ch="canary"] .dot { background: #f5c400; }
[data-ch="stable"] .dot { background: #c9ced3; }
[data-ch="preview"] .dot { background: #7fb2ff; }
[data-ch="fallback"] .dot { background: #ff7a6b; }
[data-ch="fixed"] .dot { background: #b48cff; }
.id { font: 500 12px/1 ui-monospace, "SF Mono", Menlo, monospace; color: #969da4; }
.pin { width: 10px; height: 10px; flex: none; }
.card { position: absolute; bottom: 42px; right: 0; width: 248px; padding: 14px; border-radius: 12px; background: #16191c; box-shadow: 0 0 0 1px #2a3036, 0 12px 32px rgba(0,0,0,.45); }
:host([data-pos$="left"]) .card { right: auto; left: 0; }
:host([data-pos^="top"]) .card { bottom: auto; top: 42px; }
.card[hidden] { display: none; }
.head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ch { font-size: 17px; font-weight: 700; letter-spacing: -.01em; }
.full { margin-top: 4px; font: 500 12px/1.4 ui-monospace, "SF Mono", Menlo, monospace; color: #969da4; word-break: break-all; }
.note { margin-top: 10px; font-size: 12px; line-height: 1.45; color: #969da4; }
.note.warn { color: #ffb23f; }
.seg { display: grid; grid-template-columns: repeat(3, 1fr); gap: 2px; margin-top: 12px; padding: 2px; border-radius: 8px; background: #22272c; }
.seg button { height: 28px; border-radius: 6px; font-size: 12px; font-weight: 600; color: #969da4; }
.seg button:hover { color: #e8eaec; }
.seg button[aria-pressed="true"] { background: #e8eaec; color: #16191c; }
.seg button[data-t="canary"][aria-pressed="true"] { background: #f5c400; }
.x { width: 22px; height: 22px; margin: -4px -6px 0 0; border-radius: 6px; color: #69717a; font-size: 16px; line-height: 22px; }
.x:hover { color: #e8eaec; }
@media (prefers-reduced-motion: no-preference) { .card { transition: opacity .12s ease; } }
`

const PIN_SVG =
  '<svg class="pin" viewBox="0 0 10 10" aria-hidden="true"><path fill="currentColor" d="M3 0h4v1L6.5 1.5V4L8 5.5V6H5.5v4h-1V6H2v-.5L3.5 4V1.5L3 1z"/></svg>'

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

export function renderPanel(view: PanelView): string {
  const ch = view.channel ?? 'unknown'
  const label = view.channel ?? '알 수 없음'
  // 날짜로 지은 ID(r20261223-154825)는 앞부분이 같다. 앞만 자르면 두 릴리스가 같아 보인다
  const short = view.release.length > 20 ? `${view.release.slice(0, 8)}…${view.release.slice(-6)}` : view.release
  const active: PinTarget | null = view.chose ?? (!view.channel ? null : !view.pinned ? 'off' : view.channel === 'stable' ? 'stable' : view.channel === 'canary' ? 'canary' : null)
  const seg = (t: PinTarget, text: string) =>
    `<button type="button" data-t="${t}" aria-pressed="${active === t}">${text}</button>`
  const notes: string[] = []
  if (view.missing) {
    if (view.pinned && view.missing !== '?') {
      notes.push(`<p class="note warn">이 탭에서 보던 ${escape(view.missing)}가 아니다. 지금은 ${escape(view.release)}를 보고 있다. 직접 바꾼 것이 아니면 ${escape(view.missing)}는 끝났거나, 다른 탭에서 다른 링크를 열었다</p>`)
    } else {
      const what = view.missing === '?' ? '열려던 버전은 지금 없다' : `이 탭에서 보던 ${escape(view.missing)}는 지금 나오지 않는다`
      notes.push(`<p class="note warn">${what}. 끝났거나 아직 퍼지는 중이다(1~2분). 지금 보는 것은 위에 적힌 버전이다. 새 버전을 보려면 받은 링크를 다시 연다</p>`)
    }
  }
  if (view.rolledBack) notes.push(`<p class="note warn">${escape(view.rolledBack)}는 방금 끝났다(롤백). 지금 보는 것은 사내 배포다. 새 버전을 보려면 새 링크를 받는다</p>`)
  if (view.noCanary) notes.push('<p class="note warn">지금 canary가 없다</p>')
  if (view.assumed) notes.push('<p class="note">사내 배포 빌드다 (엣지 헤더는 없다. 깊은 주소이거나 로컬 개발이다)</p>')
  if (view.unknown === 'restored') notes.push('<p class="note">뒤로 가기로 복원된 화면이다. 새로고침하면 보인다</p>')
  if (view.unknown === 'no-header') notes.push('<p class="note">엣지 응답 헤더가 없다. 로컬 개발이거나 엣지 함수가 옛 버전이다</p>')
  if (view.segment && !view.pinned) notes.push(`<p class="note">대상 지정: ${escape(view.segment)}</p>`)
  if (view.pinned) notes.push(`<p class="note">이 브라우저, 이 도메인만 ${escape(label)}로 고정됐다</p>`)
  return `<style>${CSS}</style>
<div class="card"${view.missing || view.rolledBack ? '' : ' hidden'} role="dialog" aria-label="kkanari">
  <div class="head"><span class="ch">${escape(label)}</span><button type="button" class="x" aria-label="패널 닫기">×</button></div>
  <div class="full">${escape(view.release)}</div>
  ${notes.join('')}
  <div class="seg" role="group" aria-label="이 브라우저에서 볼 버전">${seg('canary', 'canary')}${seg('stable', 'stable')}${seg('off', '자동')}</div>
</div>
<button type="button" class="badge" data-ch="${ch}" aria-expanded="${view.missing || view.rolledBack ? 'true' : 'false'}" title="kkanari">
  <span class="dot"></span><span>${escape(label)}</span><span class="id">${escape(short)}</span>${view.pinned ? PIN_SVG : ''}
</button>`
}

/** 패널을 화면에 붙인다. 이미 있으면 그대로 둔다. 붙인 요소를 돌려준다 */
export function mountPanel(options: PanelOptions = {}): HTMLElement | null {
  if (typeof document === 'undefined' || typeof customElements === 'undefined') return null
  const existing = document.querySelector(TAG) as HTMLElement | null
  if (existing) return existing

  const view = readView({
    channel: getChannel(),
    timingRelease: serverTiming('canary-release'),
    buildRelease: buildRelease,
    pinned: serverTiming('canary-pinned') === '1',
    navigationType: navigationType(),
    want: takeWant(),
    segment: getSegment(),
    missing: readGone(),
    chose: readChose(),
  })

  const host = document.createElement(TAG)
  host.setAttribute('data-pos', options.position ?? 'bottom-right')
  const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = renderPanel(view)

  const card = root.querySelector('.card') as HTMLElement
  const badge = root.querySelector('.badge') as HTMLElement
  const toggle = (open: boolean) => {
    card.hidden = !open
    badge.setAttribute('aria-expanded', String(open))
  }
  badge.addEventListener('click', () => toggle(card.hidden))
  root.querySelector('.x')!.addEventListener('click', () => {
    try {
      session()?.setItem(PANEL_KEY, '0')
      session()?.setItem(GONE_KEY, '')
    } catch {
      // 저장소를 못 쓰면 이번 화면에서만 닫힌다
    }
    host.remove()
  })
  root.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) =>
    b.addEventListener('click', () => {
      const t = b.dataset.t as PinTarget
      // 사내 배포 응답에는 고정 표시가 없어 실제 상태와 눌린 표시가 다를 수 있다. 그때는 눌린 것도 다시 누를 수 있어야 한다
      if (b.getAttribute('aria-pressed') === 'true' && !view.assumed) return
      try {
        session()?.setItem(CHOSE_KEY, t === 'off' ? '' : t)
        session()?.setItem(GONE_KEY, '')
        session()?.setItem(SEEN_KEY, '')
        session()?.setItem(WANT_KEY, t)
        // 고정하면 다음 화면에서도 패널이 떠 있어야 결과를 확인할 수 있다
        session()?.setItem(PANEL_KEY, '1')
      } catch {
        // 없어도 동작한다
      }
      window.location.assign(pinUrl(window.location.href, t))
    }),
  )
  // 밖을 누르거나 Esc면 접는다
  document.addEventListener('keydown', (e) => e.key === 'Escape' && toggle(false))
  document.addEventListener('click', (e) => {
    if (!e.composedPath().includes(host)) toggle(false)
  })

  // 앱 루트(#root 등) 바깥, body 끝에 붙인다. 앱이 다시 그려도 영향을 받지 않는다
  document.body.appendChild(host)
  return host
}

/** 조건이 맞을 때만 붙인다. 번들러가 있는 앱에서 직접 부를 때 쓴다 */
export function autoMountPanel(options: PanelOptions = {}): HTMLElement | null {
  return shouldShowPanel() ? mountPanel(options) : null
}
