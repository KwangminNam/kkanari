import { serverTiming } from './timing.js'

/**
 * 앱 안 패널을 띄울지 정한다. 로더에 들어가므로 작게 유지한다(패널 본체를 import하지 않는다).
 *
 * 패널은 운영에서 떠야 쓸모가 있어 빌드로 끄지 않고, 일반 방문자에게는 숨긴다.
 * - `?__kkanari_debug=1`로 들어오면 켜고 같은 탭 동안 유지한다. `=0`이면 끈다
 * - 강제 지정(`?__canary=`)으로 고정된 화면이면 켠다. 고정을 풀 수단이 보여야 하므로
 * - 패널의 닫기 버튼은 `=0`과 같다
 */

export const DEBUG_QUERY = '__kkanari_debug'
export const PANEL_KEY = '__kkanari_panel'

export interface GateEnv {
  search: string
  storage: Pick<Storage, 'getItem' | 'setItem'> | null
  pinned: boolean
}

export function decidePanel(env: GateEnv): boolean {
  let q: string | null = null
  try {
    q = new URLSearchParams(env.search).get(DEBUG_QUERY)
  } catch {
    // URLSearchParams가 없는 환경
  }
  if (q === '1' || q === '0') {
    try {
      env.storage && env.storage.setItem(PANEL_KEY, q)
    } catch {
      // 저장소를 못 써도 이번 화면에서는 쿼리대로 한다
    }
    return q === '1'
  }
  let saved: string | null = null
  try {
    saved = env.storage ? env.storage.getItem(PANEL_KEY) : null
  } catch {
    // 사생활 보호 모드 등
  }
  if (saved === '1') return true
  if (saved === '0') return false
  return env.pinned
}

export function shouldShowPanel(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  let storage: Storage | null = null
  try {
    storage = window.sessionStorage
  } catch {
    storage = null
  }
  return decidePanel({ search: window.location.search, storage, pinned: serverTiming('canary-pinned') === '1' })
}
