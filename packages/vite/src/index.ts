import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { Plugin } from 'vite'

export interface CanaryPluginOptions {
  /** 릴리스 ID. 기본값은 환경변수 KKANARI_RELEASE, 없으면 'local' */
  release?: string
  /** 자산 경로 접두어. 기본값은 환경변수 KKANARI_BASE, 없으면 Vite 설정 그대로 */
  base?: string
  /**
   * 앱 안 패널. 이 화면이 어느 버전인지 보여 주고 내 브라우저만 canary·stable로 고정한다.
   * 일반 방문자에게는 뜨지 않는다(`?__kkanari_debug=1`로 켜거나 고정된 화면일 때만).
   * 모든 방문자는 1.5KB 이하의 로더만 받고, 패널 본체는 켤 때만 받는다.
   */
  panel?: boolean
}

/** 빌드 결과 안의 패널 파일 경로. base 아래에 놓인다 */
const PANEL_DIR = 'kkanari'

const hash8 = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 8)

/**
 * 패널 파일. 이름에 내용의 해시를 넣는다.
 * 사내 배포는 버킷 루트의 정적 파일을 오래 캐시하는 일이 많다. 이름이 `loader.js`로 고정이면
 * 패널 코드를 고쳐도 방문자의 브라우저는 옛 파일을 계속 쓴다(실제로 그랬다).
 */
function panelFiles(): { loader: string; files: Record<string, string> } {
  const require = createRequire(import.meta.url)
  const panelBody = readFileSync(require.resolve('@kkanari/runtime/browser/panel.js'), 'utf8')
  const panelName = `panel.${hash8(panelBody)}.js`
  const loaderBody = readFileSync(require.resolve('@kkanari/runtime/browser/loader.js'), 'utf8').split('./panel.js').join(`./${panelName}`)
  const loaderName = `loader.${hash8(loaderBody)}.js`
  return { loader: loaderName, files: { [loaderName]: loaderBody, [panelName]: panelBody } }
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
  let resolvedBase = '/'
  let files: ReturnType<typeof panelFiles> | null = null
  const panel = () => (files ??= panelFiles())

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
    configResolved(config) {
      resolvedBase = config.base
    },
    configureServer(server) {
      if (!options.panel) return
      // 개발 서버에서도 같은 주소로 준다 (엣지 헤더가 없으니 채널은 '알 수 없음'으로 보인다)
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0] ?? ''
        const prefix = `${resolvedBase}${PANEL_DIR}/`
        const name = path.startsWith(prefix) ? path.slice(prefix.length) : ''
        const body = name ? panel().files[name] : undefined
        if (body === undefined) return next()
        res.setHeader('content-type', 'text/javascript; charset=utf-8')
        res.end(body)
      })
    },
    generateBundle() {
      if (!options.panel) return
      for (const [name, source] of Object.entries(panel().files)) {
        this.emitFile({ type: 'asset', fileName: `${PANEL_DIR}/${name}`, source })
      }
    },
    transformIndexHtml() {
      const tags: { tag: string; attrs: Record<string, string>; injectTo: 'head' | 'body' }[] = [
        { tag: 'meta', attrs: { name: 'kkanari-release', content: release }, injectTo: 'head' },
      ]
      // 인라인 스크립트를 쓰지 않는다. 앱의 CSP가 인라인을 막아도 동작하게
      if (options.panel) {
        tags.push({ tag: 'script', attrs: { type: 'module', src: `${resolvedBase}${PANEL_DIR}/${panel().loader}` }, injectTo: 'body' })
      }
      return tags
    },
  }
}

export default canary
