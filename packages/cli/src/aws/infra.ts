import { CloudFrontClient, DescribeFunctionCommand, GetCachePolicyCommand, GetDistributionConfigCommand, GetFunctionCommand } from '@aws-sdk/client-cloudfront'
import { limits } from './limits.js'
import { describeS3, explaining } from './errors.js'
import { GetBucketPolicyCommand, S3Client } from '@aws-sdk/client-s3'
import type { CachePolicyLike, DeployedFunction, DistributionConfigLike, Infra } from '../ports/infra.js'

const LIMITS = limits(8_000, 3_000)

function isNotFound(e: unknown): boolean {
  const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
  const name = (e as { name?: string })?.name ?? ''
  return status === 404 || ['NoSuchFunctionExists', 'EntityNotFound', 'NoSuchResource', 'NoSuchBucketPolicy', 'NoSuchCachePolicy'].includes(name)
}

export class AwsInfra implements Infra {
  // CloudFront는 전역 서비스다. 제어 API는 us-east-1로 간다
  private readonly cf = explaining(new CloudFrontClient({ region: 'us-east-1', requestHandler: LIMITS }))
  private readonly s3: S3Client

  constructor(region: string) {
    this.s3 = explaining(new S3Client({ region, requestHandler: LIMITS }), describeS3)
  }

  async distribution(id: string): Promise<DistributionConfigLike> {
    return ((await this.cf.send(new GetDistributionConfigCommand({ Id: id }))).DistributionConfig ?? {}) as DistributionConfigLike
  }

  async cachePolicy(id: string): Promise<CachePolicyLike | null> {
    try {
      return ((await this.cf.send(new GetCachePolicyCommand({ Id: id }))).CachePolicy?.CachePolicyConfig ?? null) as CachePolicyLike | null
    } catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }

  async liveFunction(arn: string): Promise<DeployedFunction | null> {
    const name = /:function\/([^/]+)$/.exec(arn)?.[1]
    if (!name) return null
    try {
      const described = await this.cf.send(new DescribeFunctionCommand({ Name: name, Stage: 'LIVE' }))
      const got = await this.cf.send(new GetFunctionCommand({ Name: name, Stage: 'LIVE' }))
      const bytes = got.FunctionCode as Uint8Array | string | undefined
      return {
        code: typeof bytes === 'string' ? bytes : bytes ? Buffer.from(bytes).toString('utf8') : '',
        kvsArn: described.FunctionSummary?.FunctionConfig?.KeyValueStoreAssociations?.Items?.[0]?.KeyValueStoreARN ?? null,
      }
    } catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }

  async bucketPolicy(bucket: string): Promise<string | null> {
    try {
      return (await this.s3.send(new GetBucketPolicyCommand({ Bucket: bucket }))).Policy ?? null
    } catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }
}
