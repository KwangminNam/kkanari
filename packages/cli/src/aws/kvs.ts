// KVS 데이터 API는 SigV4A 서명을 쓴다. 이 패키지를 불러 두어야 SDK가 서명할 수 있다.
import { limits } from './limits.js'
import { awsExplained, explainAwsError } from './errors.js'
import '@aws-sdk/signature-v4a'
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  UpdateKeysCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore'
import { parseState, serializeState, type ChannelState } from '@kkanari/edge'
import { parseRun, serializeRun, type RunRead, type RunState } from '../core/run.js'
import { ConflictError, noCanary, type ChannelStore, type KvsView } from '../ports/index.js'

function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? ''
}
/**
 * KVS가 주는 "Authentication failed"는 권한 부족이 아닐 때가 많다.
 * 실측: 정책이 허용해도, **전역 STS 주소(sts.amazonaws.com)에서 받은 임시 자격**이면 이 오류가 난다. 지역 주소에서 받으면 된다.
 */

export function explainKvsError(e: unknown): unknown {
  if (e instanceof Error && /^Authentication failed\.?$/i.test(e.message.trim())) {
    e.message =
      'KVS가 이 자격을 받아 주지 않았다 (Authentication failed). 임시 자격(역할)이라면 지역 STS 주소에서 받아야 한다: ' +
      'AWS_REGION을 정하거나 AWS_STS_REGIONAL_ENDPOINTS=regional을 준다. GitHub Actions의 configure-aws-credentials는 aws-region을 주면 된다. ' +
      '그래도 같으면 역할의 정책에 cloudfront-keyvaluestore:DescribeKeyValueStore, GetKey, UpdateKeys가 이 KVS에 허용돼 있는지 본다'
  }
  // SDK의 문구는 영어이고 무엇이 답하지 않았는지 없다
  if (e instanceof Error && e.name === 'TimeoutError') e.message = `KVS가 제한 시간 안에 답하지 않았다 (${e.message.replace(/^@smithy\/node-http-handler - \[ERROR\] /, '')})`
  return e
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
      client ?? new CloudFrontKeyValueStoreClient({ region: 'us-east-1', maxAttempts: 2, requestHandler: limits(8_000, 4_000) })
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
  writes = 0

  private counted() {
    this.calls++
    const client = this.client
    // 오류에 원인을 붙여 다시 던진다. 이름과 상태 코드는 그대로 둔다(충돌 판단에 쓴다)
    return { send: ((command: never) => (client.send(command) as Promise<unknown>).catch((e) => { throw explainAwsError(explainKvsError(e), { doing: 'KVS를 읽거나 쓰다가' }) })) as typeof client.send }
  }

  async read(opts: { idleOnce?: boolean } = {}): Promise<KvsView> {
    if (opts.idleOnce) {
      const channel = await this.channel()
      if (noCanary(channel)) return { ...channel, run: { kind: 'empty', rev: channel.channel.rev } }
      return { ...channel, run: await this.run() }
    }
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
    this.writes++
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
        this.writes--
        throw new ConflictError()
      }
      // 로그인이나 권한 때문에 거절됐으면 쓰이지 않은 것이 분명하다
      if (awsExplained(e)) this.writes--
      throw e
    }
  }
}
