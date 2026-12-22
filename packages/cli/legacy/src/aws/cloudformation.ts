import { STABLE_MIRROR, buildFunctionCode } from '@kkanari/edge'
import { toEdgeOptions, type ResolvedConfig } from '../core/config.js'

/** AWS 관리형 캐시 정책 CachingOptimized. 쿠키·쿼리를 캐시 키에 넣지 않는다 */
const CACHING_OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6'
const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com'

export interface TemplateOptions {
  /** 방문자 ID에 섞는 설치별 비밀값 */
  secret: string
  /** 버킷·OAC·배포까지 만든다. 이미 배포가 있으면 false로 두고 함수만 연결한다 */
  withDistribution: boolean
  /** 'org/repo'. 주면 GitHub Actions OIDC로 받는 배포·제어 역할을 만든다 */
  githubRepository?: string
}

type Json = Record<string, unknown>

/** CloudFront 함수·KVS·IAM 역할 이름에 쓸 수 있는 글자만 남긴다 */
export function resourceName(app: string): string {
  const name = app.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return name || 'app'
}

/**
 * 새 프로젝트용 CloudFormation 템플릿.
 * KVS의 값과 `<prefix>/*` 객체는 CLI가 쓴다. 템플릿은 그릇(KVS·함수·버킷·배포·역할)만 만든다.
 */
export function buildTemplate(config: ResolvedConfig, opts: TemplateOptions): Record<string, unknown> {
  const name = resourceName(config.app)
  const { bucket, prefix } = config.provider
  const edge = toEdgeOptions(config, opts.secret)
  const kvsArn = { 'Fn::GetAtt': ['Kvs', 'Arn'] }
  const bucketArn = { 'Fn::Sub': `arn:\${AWS::Partition}:s3:::${bucket}` }
  const objects = (path: string) => ({ 'Fn::Sub': `arn:\${AWS::Partition}:s3:::${bucket}/${prefix}/${path}` })

  // AWS에 들어가는 Comment·Description은 ASCII로만 적는다 (IAM은 한글을 받지 않는다)
  const resources: Record<string, Json> = {
    Kvs: {
      Type: 'AWS::CloudFront::KeyValueStore',
      Properties: {
        Name: `${name}-canary`,
        Comment: `kkanari channel state (${name}). Values are written by the kkanari CLI`,
      },
    },
    ViewerRequestFunction: {
      Type: 'AWS::CloudFront::Function',
      Properties: {
        Name: `${name}-canary-viewer-request`,
        AutoPublish: true,
        FunctionCode: buildFunctionCode('viewer-request', edge),
        FunctionConfig: {
          Comment: `kkanari: rewrite to release folder (${name})`,
          Runtime: 'cloudfront-js-2.0',
          KeyValueStoreAssociations: [{ KeyValueStoreARN: kvsArn }],
        },
      },
    },
    ViewerResponseFunction: {
      Type: 'AWS::CloudFront::Function',
      Properties: {
        Name: `${name}-canary-viewer-response`,
        AutoPublish: true,
        FunctionCode: buildFunctionCode('viewer-response', edge),
        FunctionConfig: {
          Comment: `kkanari: visitor cookie and cache headers (${name})`,
          Runtime: 'cloudfront-js-2.0',
        },
      },
    },
  }
  const outputs: Record<string, Json> = {
    KvsArn: { Value: kvsArn },
    ViewerRequestFunctionArn: { Value: { 'Fn::GetAtt': ['ViewerRequestFunction', 'FunctionARN'] } },
    ViewerResponseFunctionArn: { Value: { 'Fn::GetAtt': ['ViewerResponseFunction', 'FunctionARN'] } },
  }

  if (opts.withDistribution) {
    const notFound = `/${prefix}/${STABLE_MIRROR}/404.html`
    resources.Bucket = {
      Type: 'AWS::S3::Bucket',
      // 릴리스가 든 버킷은 스택을 지워도 남긴다
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: bucket,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        VersioningConfiguration: { Status: 'Enabled' },
        // 버전 관리는 실수로 지운 릴리스를 되살리는 데 쓴다. 다만 prune·미러 갱신이 남기는 이전 버전이 계속 쌓이므로 정리한다
        LifecycleConfiguration: {
          Rules: [
            {
              Id: 'kkanari-expire-noncurrent',
              Status: 'Enabled',
              NoncurrentVersionExpiration: { NoncurrentDays: 30 },
              ExpiredObjectDeleteMarker: true,
            },
          ],
        },
      },
    }
    resources.OriginAccessControl = {
      Type: 'AWS::CloudFront::OriginAccessControl',
      Properties: {
        OriginAccessControlConfig: {
          Name: `${name}-canary`,
          OriginAccessControlOriginType: 's3',
          SigningBehavior: 'always',
          SigningProtocol: 'sigv4',
        },
      },
    }
    resources.Distribution = {
      Type: 'AWS::CloudFront::Distribution',
      Properties: {
        DistributionConfig: {
          Enabled: true,
          Comment: `${name} (kkanari)`,
          HttpVersion: 'http2and3',
          Origins: [
            {
              Id: 'releases',
              DomainName: { 'Fn::GetAtt': ['Bucket', 'RegionalDomainName'] },
              OriginAccessControlId: { 'Fn::GetAtt': ['OriginAccessControl', 'Id'] },
              S3OriginConfig: { OriginAccessIdentity: '' },
            },
          ],
          DefaultCacheBehavior: {
            TargetOriginId: 'releases',
            ViewerProtocolPolicy: 'redirect-to-https',
            AllowedMethods: ['GET', 'HEAD'],
            CachedMethods: ['GET', 'HEAD'],
            Compress: true,
            CachePolicyId: CACHING_OPTIMIZED,
            FunctionAssociations: [
              { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': ['ViewerRequestFunction', 'FunctionARN'] } },
              { EventType: 'viewer-response', FunctionARN: { 'Fn::GetAtt': ['ViewerResponseFunction', 'FunctionARN'] } },
            ],
          },
          // OAC로 막힌 버킷은 없는 객체에 403을 준다. static 라우팅에서는 둘 다 stable의 404 페이지로 돌린다
          ...(config.routing.mode === 'static'
            ? {
                CustomErrorResponses: [403, 404].map((ErrorCode) => ({
                  ErrorCode,
                  ResponseCode: 404,
                  ResponsePagePath: notFound,
                  ErrorCachingMinTTL: 10,
                })),
              }
            : {}),
        },
      },
    }
    const distributionOnly = {
      StringEquals: {
        'AWS:SourceArn': {
          'Fn::Sub': 'arn:${AWS::Partition}:cloudfront::${AWS::AccountId}:distribution/${Distribution}',
        },
      },
    }
    resources.BucketPolicy = {
      Type: 'AWS::S3::BucketPolicy',
      Properties: {
        Bucket: { Ref: 'Bucket' },
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'CloudFrontReadReleases',
              Effect: 'Allow',
              Principal: { Service: 'cloudfront.amazonaws.com' },
              Action: 's3:GetObject',
              Resource: objects('*'),
              Condition: distributionOnly,
            },
            {
              // 진행 상태와 릴리스 메타데이터에는 배포한 사람·커밋이 들어 있다.
              // 엣지 함수도 막지만, 함수 연결이 빠졌을 때를 대비해 버킷에서도 막는다. CLI는 IAM 권한으로 읽는다
              Sid: 'CloudFrontNeverReadsToolFiles',
              Effect: 'Deny',
              Principal: { Service: 'cloudfront.amazonaws.com' },
              Action: 's3:GetObject',
              Resource: [objects('_canary/*'), objects('*/_release.json')],
              Condition: distributionOnly,
            },
          ],
        },
      },
    }
    outputs.BucketName = { Value: { Ref: 'Bucket' } }
    outputs.DistributionId = { Value: { Ref: 'Distribution' } }
    outputs.DistributionDomainName = { Value: { 'Fn::GetAtt': ['Distribution', 'DomainName'] } }
  }

  if (opts.githubRepository) {
    const repo = opts.githubRepository
    const trust = (subjects: string[]) => ({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: {
            Federated: { 'Fn::Sub': `arn:\${AWS::Partition}:iam::\${AWS::AccountId}:oidc-provider/${GITHUB_OIDC_HOST}` },
          },
          Action: 'sts:AssumeRoleWithWebIdentity',
          Condition: {
            StringEquals: {
              [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com',
              [`${GITHUB_OIDC_HOST}:sub`]: subjects,
            },
          },
        },
      ],
    })
    const list = {
      Sid: 'ListReleases',
      Effect: 'Allow',
      Action: 's3:ListBucket',
      Resource: bucketArn,
      Condition: { StringLike: { 's3:prefix': [`${prefix}/*`] } },
    }
    const kvs = {
      Sid: 'ChannelState',
      Effect: 'Allow',
      Action: [
        'cloudfront-keyvaluestore:DescribeKeyValueStore',
        'cloudfront-keyvaluestore:GetKey',
        'cloudfront-keyvaluestore:PutKey',
      ],
      Resource: kvsArn,
    }
    // guard가 CloudWatch 지표를 쓸 때 tick·watch가 읽는다. GetMetricData는 리소스로 좁힐 수 없는 읽기 전용 권한이다
    const metrics = { Sid: 'ReadGuardMetrics', Effect: 'Allow', Action: 'cloudwatch:GetMetricData', Resource: '*' }
    const mirrorCleanup = {
      Sid: 'MirrorCleanup',
      Effect: 'Allow',
      Action: 's3:DeleteObject',
      Resource: objects(`${STABLE_MIRROR}/*`),
    }
    const role = (suffix: string, description: string, subjects: string[], statements: Json[]): Json => ({
      Type: 'AWS::IAM::Role',
      Properties: {
        RoleName: `${name}-canary-${suffix}`,
        Description: description,
        AssumeRolePolicyDocument: trust(subjects),
        Policies: [{ PolicyName: `canary-${suffix}`, PolicyDocument: { Version: '2012-10-17', Statement: statements } }],
      },
    })

    // kkanari deploy. main에서 돈 워크플로만 받는다
    resources.DeployRole = role('deploy', `kkanari: kkanari deploy (${name})`, [`repo:${repo}:ref:refs/heads/main`], [
      { Sid: 'ReadReleases', Effect: 'Allow', Action: 's3:GetObject', Resource: objects('*') },
      // 릴리스 폴더는 새 파일만 쓴다. If-None-Match 없는 쓰기(덮어쓰기)를 정책으로 막는다. 실측으로 확인했다
      { Sid: 'NewReleaseObjectsOnly', Effect: 'Allow', Action: 's3:PutObject', Resource: objects('*'), Condition: { Null: { 's3:if-none-match': 'false' } } },
      // 진행 상태와 stable 미러는 덮어써야 한다
      { Sid: 'WriteStateAndMirror', Effect: 'Allow', Action: 's3:PutObject', Resource: [objects('_canary/*'), objects(`${STABLE_MIRROR}/*`)] },
      mirrorCleanup,
      list,
      kvs,
      metrics,
    ])
    // set·approve·promote·rollback·tick 등. 릴리스 폴더에는 쓰지 못한다.
    // production 환경(승인자를 거는 수동 실행)과 kkanari-tick 환경(예약 실행)만 받는다.
    // main의 아무 작업이나 받게 하면 다른 워크플로가 승인 없이 promote·rollback을 할 수 있다
    resources.ControlRole = role(
      'control',
      `kkanari: set, approve, promote, rollback, tick (${name})`,
      [`repo:${repo}:environment:production`, `repo:${repo}:environment:kkanari-tick`],
      [
        { Sid: 'ReadReleases', Effect: 'Allow', Action: 's3:GetObject', Resource: objects('*') },
        {
          Sid: 'WriteStateAndMirror',
          Effect: 'Allow',
          Action: 's3:PutObject',
          Resource: [objects('_canary/*'), objects(`${STABLE_MIRROR}/*`)],
        },
        mirrorCleanup,
        list,
        kvs,
        metrics,
      ],
    )
    outputs.DeployRoleArn = { Value: { 'Fn::GetAtt': ['DeployRole', 'Arn'] } }
    outputs.ControlRoleArn = { Value: { 'Fn::GetAtt': ['ControlRole', 'Arn'] } }
  }

  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `kkanari: ${name}`,
    Resources: resources,
    Outputs: outputs,
  }
}
