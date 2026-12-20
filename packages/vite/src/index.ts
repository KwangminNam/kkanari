import type { Plugin } from 'vite'

export interface CanaryPluginOptions {
  /** 릴리스 ID. 기본값은 환경변수 KKANARI_RELEASE, 없으면 'local' */
  release?: string
  /** 자산 경로 접두어. 기본값은 환경변수 KKANARI_BASE, 없으면 Vite 설정 그대로 */
  base?: string
}

/**
 * `kkanari deploy`가 넘겨 주는 환경변수를 Vite 설정에 반영한다.
 *
 * - base를 `/releases/<id>/`로 바꿔 JS·CSS·이미지가 이 릴리스의 폴더를 가리키게 한다.
 *   브라우저 주소는 그대로이므로 라우터의 basename은 바꾸지 않는다.
 * - `__KKANARI_RELEASE__`를 릴리스 ID로 치환한다 (@kkanari/runtime이 읽는다).
 * - index.html에 `<meta name="kkanari-release">`를 넣는다.
 *
 * 환경변수가 없으면(로컬 개발) 아무것도 바꾸지 않고 release만 'local'이 된다.
 */
export function canary(options: CanaryPluginOptions = {}): Plugin {
  const release = options.release ?? process.env.KKANARI_RELEASE ?? 'local'
  const base = options.base ?? process.env.KKANARI_BASE

  return {
    name: 'kkanari',
    config(userConfig) {
      if (base && userConfig.base && userConfig.base !== '/' && userConfig.base !== base) {
        throw new Error(
          `[kkanari] vite.config의 base('${userConfig.base}')와 KKANARI_BASE('${base}')가 다르다. ` +
            'base 설정을 지우거나 `base: process.env.KKANARI_BASE ?? "/"`로 둔다',
        )
      }
      return {
        ...(base ? { base } : {}),
        define: { __KKANARI_RELEASE__: JSON.stringify(release) },
      }
    },
    transformIndexHtml() {
      return [{ tag: 'meta', attrs: { name: 'kkanari-release', content: release }, injectTo: 'head' }]
    },
  }
}

export default canary
