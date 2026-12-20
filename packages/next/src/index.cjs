'use strict'

/**
 * `kkanari deploy`가 넘겨 주는 환경변수를 Next.js 설정에 반영한다. static export 전용이다.
 *
 * - assetPrefix를 `/releases/<id>`로 바꿔 `_next/static` 자산이 이 릴리스의 폴더를 가리키게 한다.
 * - NEXT_PUBLIC_KKANARI_RELEASE에 릴리스 ID를 넣는다 (@kkanari/runtime이 읽는다).
 * - `output: 'export'`가 아니면 배포 빌드를 실패시킨다. 서버가 있는 Next.js는 지원 범위 밖이다.
 *
 * 환경변수가 없으면(로컬 개발) 설정을 건드리지 않는다.
 *
 * @param {import('./index').NextConfigLike} [nextConfig]
 */
function withCanary(nextConfig) {
  const config = nextConfig || {}
  const base = process.env.KKANARI_BASE
  const release = process.env.KKANARI_RELEASE || 'local'
  const env = Object.assign({}, config.env, { NEXT_PUBLIC_KKANARI_RELEASE: release })

  if (!base) return Object.assign({}, config, { env })

  if (config.output !== 'export') {
    throw new Error(
      "[kkanari] next.config의 output이 'export'가 아니다. kkanari는 static export만 지원한다. " +
        '서버 렌더링·Server Actions·ISR이 필요하면 Vercel Rolling Releases나 피처 플래그를 쓴다',
    )
  }
  if (config.assetPrefix && config.assetPrefix !== base.replace(/\/$/, '')) {
    throw new Error(
      `[kkanari] next.config의 assetPrefix('${config.assetPrefix}')가 이미 있다. ` +
        '카나리 배포에서는 릴리스 폴더가 assetPrefix가 되어야 하므로 지운다',
    )
  }
  if (config.basePath) {
    throw new Error('[kkanari] basePath와 함께 쓰는 구성은 아직 지원하지 않는다')
  }
  return Object.assign({}, config, { env, assetPrefix: base.replace(/\/$/, '') })
}

module.exports = { withCanary }
