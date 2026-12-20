export interface NextConfigLike {
  output?: string
  assetPrefix?: string
  basePath?: string
  env?: Record<string, string | undefined>
  [key: string]: unknown
}

/** `kkanari deploy`의 환경변수를 Next.js 설정에 반영한다. static export 전용 */
export function withCanary<T extends NextConfigLike>(nextConfig?: T): T & { env: Record<string, string | undefined>; assetPrefix?: string }
export default withCanary
