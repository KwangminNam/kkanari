/**
 * 이 패키지는 버전을 **고르지 않는다.** 버전은 CDN에서 이미 정해졌고, 여기서는 그 결과를 앱에 알려 줄 뿐이다.
 */

/** 빌드 도구가 치환해 넣는 값 (@kkanari/vite의 define) */
declare const __KKANARI_RELEASE__: string | undefined
declare const process: { env: Record<string, string | undefined> }

export type Channel = 'stable' | 'canary' | 'preview' | 'fallback'

function readRelease(): string {
  try {
    if (typeof __KKANARI_RELEASE__ === 'string' && __KKANARI_RELEASE__) return __KKANARI_RELEASE__
  } catch {
    // 치환되지 않았다
  }
  try {
    // Next.js가 빌드할 때 문자열로 바꿔 넣는다. 이름을 그대로 써야 치환된다
    const fromEnv = process.env.NEXT_PUBLIC_KKANARI_RELEASE
    if (fromEnv) return fromEnv
  } catch {
    // 브라우저에 process가 없다
  }
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="kkanari-release"]')
    const content = meta && meta.getAttribute('content')
    if (content) return content
  }
  return 'local'
}

/**
 * 이 빌드의 릴리스 ID. 로컬 개발에서는 'local'.
 * 오류 수집 도구의 release에 넣으면 버전별 오류율을 비교할 수 있다.
 *
 *   Sentry.init({ dsn, release })
 */
export const release: string = readRelease()

function serverTiming(name: string): string | null {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    const entries = nav && nav.serverTiming
    if (!entries) return null
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry && entry.name === name) return entry.description || null
    }
  } catch {
    // Server-Timing을 지원하지 않는 브라우저
  }
  return null
}

/**
 * 이 페이지가 어느 채널로 나왔는지. 알 수 없으면 null.
 *
 * 문서 응답의 헤더는 JS에서 읽을 수 없어서, 엣지가 붙여 주는 Server-Timing 헤더로 알아낸다.
 * 엣지가 이 헤더를 붙이지 못하는 환경이거나 뒤로 가기로 복원된 페이지에서는 null이다.
 * 분석 태그 용도로만 쓰고, 기능을 켜고 끄는 데 쓰지 않는다.
 */
export function getChannel(): Channel | null {
  const value = serverTiming('canary-channel')
  return value === 'stable' || value === 'canary' || value === 'preview' || value === 'fallback' ? value : null
}

/** canary로 나온 페이지인지. 알 수 없으면 null */
export function isCanary(): boolean | null {
  const channel = getChannel()
  return channel === null ? null : channel === 'canary'
}

const RELOAD_KEY = '__canary_reloaded'

/**
 * 나눠 둔 JS 조각을 받지 못하면 한 번 새로고침한다.
 *
 * 탭을 오래 열어 두는 사이 그 릴리스 폴더가 정리(prune)되면 아직 안 받은 조각을 받을 수 없다.
 * 새로고침하면 지금 stable인 릴리스를 받는다. 무한 새로고침을 막으려고 탭마다 한 번만 한다.
 * 돌려주는 함수를 부르면 해제한다.
 */
export function reloadOnChunkError(): () => void {
  if (typeof window === 'undefined') return () => {}
  const reload = () => {
    try {
      if (sessionStorage.getItem(RELOAD_KEY) === release) return
      sessionStorage.setItem(RELOAD_KEY, release)
    } catch {
      return // 저장소를 못 쓰면 반복을 막을 수 없으니 하지 않는다
    }
    window.location.reload()
  }
  const onPreloadError = (event: Event) => {
    event.preventDefault()
    reload()
  }
  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason as { name?: string; message?: string } | undefined
    const text = `${(reason && reason.name) || ''} ${(reason && reason.message) || ''}`
    if (/ChunkLoadError|Loading chunk|dynamically imported module|Importing a module script failed/i.test(text)) reload()
  }
  window.addEventListener('vite:preloadError', onPreloadError)
  window.addEventListener('unhandledrejection', onRejection)
  return () => {
    window.removeEventListener('vite:preloadError', onPreloadError)
    window.removeEventListener('unhandledrejection', onRejection)
  }
}
