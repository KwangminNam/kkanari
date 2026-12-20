import { CloudFrontClient, DescribeFunctionCommand, GetFunctionCommand } from '@aws-sdk/client-cloudfront'

/**
 * CloudFront 제어 API를 부르는 최소한의 모양. 테스트에서는 가짜를 넣는다.
 * 명령 종류는 `command.constructor.name`으로 구분할 수 있다.
 */
export interface CfSend {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  send(command: any): Promise<any>
}

/** CloudFront는 전역 서비스다. 제어 API는 us-east-1로 간다 */
export function createCloudFront(): CfSend {
  return new CloudFrontClient({ region: 'us-east-1' })
}

// ───────────────────────── 읽는 필드만 적은 느슨한 타입 ─────────────────────────

export interface FunctionAssociationLike {
  FunctionARN?: string | undefined
  EventType?: string | undefined
}

export interface LambdaAssociationLike {
  LambdaFunctionARN?: string | undefined
  EventType?: string | undefined
}

export interface BehaviorLike {
  PathPattern?: string | undefined
  TargetOriginId?: string | undefined
  CachePolicyId?: string | undefined
  FunctionAssociations?: { Quantity?: number | undefined; Items?: FunctionAssociationLike[] | undefined } | undefined
  LambdaFunctionAssociations?: { Quantity?: number | undefined; Items?: LambdaAssociationLike[] | undefined } | undefined
  ForwardedValues?:
    | {
        QueryString?: boolean | undefined
        Cookies?: { Forward?: string | undefined; WhitelistedNames?: { Items?: string[] | undefined } | undefined } | undefined
      }
    | undefined
}

export interface DistributionConfigLike {
  DefaultCacheBehavior?: BehaviorLike | undefined
  CacheBehaviors?: { Quantity?: number | undefined; Items?: BehaviorLike[] | undefined } | undefined
  CustomErrorResponses?:
    | { Items?: { ErrorCode?: number | undefined; ResponsePagePath?: string | undefined }[] | undefined }
    | undefined
  Origins?:
    | { Items?: { Id?: string | undefined; DomainName?: string | undefined; OriginPath?: string | undefined }[] | undefined }
    | undefined
  DefaultRootObject?: string | undefined
  Aliases?: { Items?: string[] | undefined } | undefined
}

/** GetCachePolicy의 CachePolicy.CachePolicyConfig */
export interface CachePolicyLike {
  Name?: string | undefined
  ParametersInCacheKeyAndForwardedToOrigin?:
    | {
        CookiesConfig?: { CookieBehavior?: string | undefined; Cookies?: { Items?: string[] | undefined } | undefined } | undefined
        QueryStringsConfig?: { QueryStringBehavior?: string | undefined } | undefined
      }
    | undefined
}

export const VIEWER_EVENTS = ['viewer-request', 'viewer-response'] as const
export type ViewerEvent = (typeof VIEWER_EVENTS)[number]

// ───────────────────────── 이름과 ARN ─────────────────────────

/** attach가 만드는 리소스 이름. 앱 이름에서 허용되지 않는 글자는 -로 바꾼다 */
export function edgeNames(app: string): { kvs: string; request: string; response: string } {
  const base = app.replace(/[^a-zA-Z0-9_-]/g, '-')
  return { kvs: `${base}-canary`, request: `${base}-canary-viewer-request`, response: `${base}-canary-viewer-response` }
}

/** arn:aws:cloudfront::123456789012:function/name → name */
export function functionNameFromArn(arn: string): string | null {
  const m = /:function\/([^/]+)$/.exec(arn)
  return m ? (m[1] as string) : null
}

/** ARN의 계정 ID */
export function accountFromArn(arn: string): string | null {
  const part = arn.split(':')[4]
  return part && /^\d{12}$/.test(part) ? part : null
}

export function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? ''
}

/** 함수·KVS가 없을 때의 오류인지 */
export function isNotFound(e: unknown): boolean {
  const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
  return status === 404 || ['NoSuchFunctionExists', 'EntityNotFound', 'NoSuchResource'].includes(errorName(e))
}

export interface DeployedFunction {
  name: string
  arn: string
  stage: 'LIVE' | 'DEVELOPMENT'
  etag: string
  code: string
  /** 함수에 묶인 KVS ARN. 없으면 null */
  kvsArn: string | null
}

/** 함수의 설정과 코드를 읽는다. 그 단계에 함수가 없으면 null */
export async function readFunction(cf: CfSend, name: string, stage: 'LIVE' | 'DEVELOPMENT'): Promise<DeployedFunction | null> {
  try {
    const described = await cf.send(new DescribeFunctionCommand({ Name: name, Stage: stage }))
    const got = await cf.send(new GetFunctionCommand({ Name: name, Stage: stage }))
    const bytes = got.FunctionCode as Uint8Array | string | undefined
    const summary = described.FunctionSummary
    return {
      name,
      arn: summary?.FunctionMetadata?.FunctionARN ?? '',
      stage,
      etag: described.ETag ?? '',
      code: typeof bytes === 'string' ? bytes : bytes ? Buffer.from(bytes).toString('utf8') : '',
      kvsArn: summary?.FunctionConfig?.KeyValueStoreAssociations?.Items?.[0]?.KeyValueStoreARN ?? null,
    }
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}
