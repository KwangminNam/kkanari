// KVS 데이터 API는 SigV4A 서명을 쓴다. 이 패키지를 불러 두어야 SDK가 서명할 수 있다.
import '@aws-sdk/signature-v4a'
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  UpdateKeysCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore'
import { parseState, serializeState, type ChannelState } from '@kkanari/edge'
import { parseRun, serializeRun, type RunRead, type RunState } from '../core/run.js'
import { ConflictError, type ChannelStore, type KvsView } from '../ports/index.js'

function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? ''
}
function httpStatus(e: unknown): number | undefined {
  return (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
}

/**
 * CloudFront KeyValueStore. 키 두 개를 쓴다: `<key>`(엣지가 읽는 값)와 `<key>.run`(진행 상태).
 * 두 키는 UpdateKeys 한 번으로 함께 쓴다(전부 되거나 전부 안 된다).
 * ETag는 키가 아니라 저장소 전체에 하나라서, 그새 다른 변경이 있었으면 쓰기가 거절된다.
 *
 * 이 API는 1,000번에 $1다. 읽기만 할 때는 ETag를 얻는 Describe를 부르지 않는다.
 */
export class KvsChannelStore implements ChannelStore {
  private readonly client: CloudFrontKeyValueStoreClient

  constructor(
    private readonly kvsArn: string,
    private readonly key: string,
    client?: CloudFrontKeyValueStoreClient,
  ) {
    // 전역 서비스다. 리전 값은 서명에 쓰이지 않지만 SDK가 요구한다.
    // 응답이 없으면 8초에 끊는다. 급할 때 롤백이 한없이 기다리면 안 된다
    this.client =
      client ?? new CloudFrontKeyValueStoreClient({ region: 'us-east-1', maxAttempts: 2, requestHandler: { requestTimeout: 8_000, connectionTimeout: 4_000 } })
  }

  /** 값. 키가 없으면 undefined */
  private async get(key: string): Promise<string | undefined> {
    try {
      const res = await this.counted().send(new GetKeyCommand({ KvsARN: this.kvsArn, Key: key }))
      return res.Value ?? ''
    } catch (e) {
      if (errorName(e) === 'ResourceNotFoundException' || httpStatus(e) === 404) return undefined
      throw e
    }
  }

  private async etag(): Promise<string> {
    const described = await this.counted().send(new DescribeKeyValueStoreCommand({ KvsARN: this.kvsArn }))
    return described.ETag ?? ''
  }

  private async channel(): Promise<Omit<KvsView, 'run'>> {
    const raw = await this.get(this.key)
    if (raw === undefined) return { channel: null, channelState: 'missing' }
    const channel = parseState(raw)
    return { channel, channelState: channel ? 'ok' : 'broken' }
  }

  private async run(): Promise<RunRead> {
    return parseRun((await this.get(`${this.key}.run`)) ?? null)
  }

  /** KVS API를 부른 횟수. 1,000번에 1달러라서 지켜보기가 끝날 때 알려 준다 */
  calls = 0

  private counted() {
    this.calls++
    return this.client
  }

  async read(): Promise<KvsView> {
    const [channel, run] = await Promise.all([this.channel(), this.run()])
    return { ...channel, run }
  }

  async open(): Promise<{ etag: string; view: KvsView }> {
    // ETag를 먼저 얻는다. 그 뒤에 누가 쓰면 내 쓰기가 거절된다
    const etag = await this.etag()
    return { etag, view: await this.read() }
  }

  async openChannel(): Promise<{ etag: string; view: Omit<KvsView, 'run'> }> {
    const etag = await this.etag()
    return { etag, view: await this.channel() }
  }

  async write(channel: ChannelState, run: RunState | null, etag: string): Promise<void> {
    try {
      await this.counted().send(
        new UpdateKeysCommand({
          KvsARN: this.kvsArn,
          IfMatch: etag,
          Puts: [
            { Key: this.key, Value: serializeState(channel) },
            { Key: `${this.key}.run`, Value: serializeRun(run, channel.rev) },
          ],
        }),
      )
    } catch (e) {
      const status = httpStatus(e)
      const message = (e as Error)?.message ?? ''
      if (errorName(e) === 'ConflictException' || status === 409 || status === 412 || /pre-?condition|if-?match|etag/i.test(message)) {
        throw new ConflictError()
      }
      throw e
    }
  }
}
