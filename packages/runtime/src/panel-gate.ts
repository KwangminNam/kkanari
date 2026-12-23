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
  /** 열려던 버전이 지금 없다는 표시가 있었다. 닫아 둔 패널도 띄워 알려야 한다 */
  missing?: boolean
}

/** 패널 본체에 "열려던 버전이 없다"를 넘기는 자리. 로더와 패널이 따로 묶여 있어 모듈 변수로는 못 넘긴다 */
export const MISSING_FLAG = '__kkanariMissing'

/**
 * 엣지가 남긴 "그 버전은 지금 없다"는 표시를 읽고 지운다.
 * 끝났거나 아직 퍼지지 않은 버전의 링크(`?__canary=<id>`)를 열면, 엣지는 말없이 사내 배포를 주는 대신
 * 고정 쿠키에 60초짜리 표시(`-`)를 남긴다. 이것을 읽지 않으면 옛 버전을 새 버전인 줄 알고 확인하게 된다.
 */
export function takeMissingPin(doc: { cookie: string }): boolean {
  try {
    const m = /(\w+_pin)=-(;|$)/.exec(doc.cookie)
    if (m) doc.cookie = m[1] + '=; Path=/; Max-Age=0'
    return !!m
  } catch {
    return false
  }
}

export function decidePanel(env: GateEnv): boolean {
  if (env.missing) return true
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
  const missing = takeMissingPin(document)
  ;(window as unknown as Record<string, unknown>)[MISSING_FLAG] = missing
  return decidePanel({ search: window.location.search, storage, pinned: serverTiming('canary-pinned') === '1', missing })
}
