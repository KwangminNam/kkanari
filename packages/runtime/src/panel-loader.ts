/**
 * `@kkanari/vite`의 `panel: true`가 빌드 결과에 넣는 로더. 앱 번들과 따로 실행된다.
 * 조건이 맞을 때만 옆에 있는 패널 본체(panel.js)를 받는다. 일반 방문자는 이 파일만 받는다.
 */
import { shouldShowPanel } from './panel-gate.js'

if (shouldShowPanel()) {
  // 로더와 같은 폴더의 panel.js. 릴리스 폴더(/releases/<id>/) 안에 함께 올라간다
  const url = new URL('./panel.js', import.meta.url).href
  import(/* @vite-ignore */ url)
    .then((m: { mountPanel: () => void }) => m.mountPanel())
    .catch(() => {
      // 패널은 부가 기능이다. 못 받아도 앱에 영향을 주지 않는다
    })
}
