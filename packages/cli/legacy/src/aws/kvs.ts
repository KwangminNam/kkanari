// KVS 데이터 API는 SigV4A 서명을 쓴다. 이 패키지를 불러 두어야 SDK가 서명할 수 있다.
import '@aws-sdk/signature-v4a'
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  PutKeyCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore'
import { parseState, serializeState, type ChannelState } from '@kkanari/edge'
import { ConflictError, type ChannelStore } from '../ports/index.js'

function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? ''
}
function httpStatus(e: unknown): number | undefined {
  return (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
}

/**
 * CloudFront KeyValueStore. 키 하나에 상태 전체를 JSON으로 둔다.
 * 엣지 함수는 요청마다 이 키 하나만 읽으므로 값들이 서로 어긋난 순간을 볼 수 없다.
 * ETag는 저장소 전체에 하나라서, 그새 다른 변경이 있었으면 쓰기가 거절된다.
 */
export class KvsChannelStore implements ChannelStore {
  private readonly client: CloudFrontKeyValueStoreClient

  constructor(
    private readonly kvsArn: string,
    private readonly key: string,
    client?: CloudFrontKeyValueStoreClient,
  ) {
    // 전역 서비스다. 리전 값은 서명에 쓰이지 않지만 SDK가 요구한다
    this.client = client ?? new CloudFrontKeyValueStoreClient({ region: 'us-east-1' })
  }

  async read(): Promise<{ state: ChannelState | null; version: string; corrupt?: boolean }> {
    const described = await this.client.send(new DescribeKeyValueStoreCommand({ KvsARN: this.kvsArn }))
    const version = described.ETag ?? ''
    try {
      const res = await this.client.send(new GetKeyCommand({ KvsARN: this.kvsArn, Key: this.key }))
      const state = parseState(res.Value)
      return state ? { state, version } : { state, version, corrupt: true }
    } catch (e) {
      if (errorName(e) === 'ResourceNotFoundException' || httpStatus(e) === 404) return { state: null, version }
      throw e
    }
  }

  async write(state: ChannelState, expectedVersion: string): Promise<{ version: string }> {
    try {
      const res = await this.client.send(
        new PutKeyCommand({ KvsARN: this.kvsArn, Key: this.key, Value: serializeState(state), IfMatch: expectedVersion }),
      )
      return { version: res.ETag ?? '' }
    } catch (e) {
      const status = httpStatus(e)
      const message = (e as Error)?.message ?? ''
      if (
        errorName(e) === 'ConflictException' ||
        status === 409 ||
        status === 412 ||
        /pre-?condition|if-?match|etag/i.test(message)
      ) {
        throw new ConflictError()
      }
      throw e
    }
  }
}
