/**
 * doctor가 읽는 인프라 설정. 읽기만 한다.
 * 타입은 읽는 칸만 적은 느슨한 모양이다 (AWS SDK의 응답을 그대로 넣을 수 있다).
 */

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
  FunctionAssociations?: { Items?: FunctionAssociationLike[] | undefined } | undefined
  LambdaFunctionAssociations?: { Items?: LambdaAssociationLike[] | undefined } | undefined
  ForwardedValues?:
    | { Cookies?: { Forward?: string | undefined; WhitelistedNames?: { Items?: string[] | undefined } | undefined } | undefined }
    | undefined
}

export interface DistributionConfigLike {
  DefaultCacheBehavior?: BehaviorLike | undefined
  CacheBehaviors?: { Items?: BehaviorLike[] | undefined } | undefined
  CustomErrorResponses?: { Items?: { ErrorCode?: number | undefined; ResponsePagePath?: string | undefined }[] | undefined } | undefined
  Origins?: { Items?: { Id?: string | undefined; DomainName?: string | undefined; OriginPath?: string | undefined }[] | undefined } | undefined
}

/** GetCachePolicy의 CachePolicy.CachePolicyConfig */
export interface CachePolicyLike {
  Name?: string | undefined
  /** 최소 캐시 시간(초). 0보다 크면 오리진이 no-cache라고 해도 그 시간만큼 캐시한다 */
  MinTTL?: number | undefined
  ParametersInCacheKeyAndForwardedToOrigin?:
    | { CookiesConfig?: { CookieBehavior?: string | undefined; Cookies?: { Items?: string[] | undefined } | undefined } | undefined }
    | undefined
}

export interface DeployedFunction {
  code: string
  /** 함수에 묶인 KVS의 ARN. 없으면 null */
  kvsArn: string | null
}

/** 권한이 없거나 응답이 없으면 던진다. doctor는 그것을 "확인하지 못했다"로 적는다 */
export interface Infra {
  distribution(id: string): Promise<DistributionConfigLike>
  cachePolicy(id: string): Promise<CachePolicyLike | null>
  /** 방문자에게 나가는(LIVE) 함수. 없으면 null */
  liveFunction(arn: string): Promise<DeployedFunction | null>
  /** 버킷 정책 JSON. 정책이 없으면 null */
  bucketPolicy(bucket: string): Promise<string | null>
}
