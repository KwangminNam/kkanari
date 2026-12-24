/**
 * AWS 오류를 우리말로 바꾼다. 로그인 정보 없음, 만료, 틀림, 권한 없음만 나눈다.
 * 모르는 오류는 추측하지 않고 그대로 둔다. 원문은 버리지 않고 함께 적는다.
 * 역할 이름과 빠진 권한은 AWS가 알려 준 만큼만 적는다.
 */
export type AwsProblem = 'no-login' | 'expired' | 'bad-login' | 'denied'

export interface AwsExplained {
  problem: AwsProblem
  /** AWS나 SDK가 준 원문 */
  original: string
  /** 거절된 역할이나 사용자의 ARN. AWS가 알려 줬을 때만 */
  who?: string
  /** 빠진 권한. AWS가 알려 줬을 때만 */
  action?: string
  resource?: string
  /** 명시적 거절(Deny)이 있다고 AWS가 말했다 */
  explicitDeny?: boolean
  /** 무엇을 하다가 거절됐는지 (예: "버킷 shop-site에서 v1/payment.js를 읽다가") */
  doing?: string
  /** S3 읽기다. 목록 권한이 없으면 없는 파일에도 403을 준다 */
  maybeMissing?: boolean
}

const KEY = '__kkanariAws'

/** 가장 최근에 바꾼 오류. 명령이 오류를 잡아 문장 안에 넣어 돌려줄 때도 할 일을 붙이려고 둔다 */
let last: Error | null = null

/** 명령 하나를 시작할 때 비운다 */
export function forgetAwsError(): void {
  last = null
}

/** 이 문구가 방금 바꾼 AWS 오류를 담고 있으면 할 일을 돌려준다. 이미 붙어 있으면 빈 목록 */
export function awsHelpIn(message: string, command?: string): string[] {
  const x = last ? awsExplained(last) : null
  if (!x || !message.includes(`원문: ${x.original}`)) return []
  const help = awsHelp(last, command)
  return help.length && !message.includes(help[0]!) ? help : []
}

const NO_LOGIN = /could not load credentials|credential.*(is )?missing|unable to locate credentials|no credentials|could not resolve credentials|profile .* could not be found|could not be found in shared credentials/i
const EXPIRED_TEXT = /token.*(is |has )?expired|session.*(is |has )?expired|expired.*token|sso session.*expired|refresh.*sso|aws sso login/i
const EXPIRED_NAMES = new Set(['ExpiredToken', 'ExpiredTokenException', 'RequestExpired', 'TokenRefreshRequired', 'ExpiredTokenError'])
const BAD_NAMES = new Set(['InvalidClientTokenId', 'UnrecognizedClientException', 'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'InvalidSignatureException', 'InvalidToken', 'IncompleteSignature'])
const DENIED_NAMES = new Set(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation', 'AuthorizationError', 'Forbidden', 'AllAccessDisabled'])

function statusOf(e: unknown): number | undefined {
  return (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
}

function classify(e: Error): AwsProblem | null {
  const name = e.name
  const text = e.message ?? ''
  if (EXPIRED_NAMES.has(name)) return 'expired'
  if (name === 'CredentialsProviderError' || name === 'TokenProviderError') return EXPIRED_TEXT.test(text) ? 'expired' : 'no-login'
  if (NO_LOGIN.test(text)) return 'no-login'
  if (BAD_NAMES.has(name)) return 'bad-login'
  if (DENIED_NAMES.has(name) || /is not authorized to perform|^access denied\.?$/i.test(text.trim())) return 'denied'
  // S3의 HeadObject는 본문이 없어 이름 없이 403만 온다
  if (statusOf(e) === 403 && (name === 'UnknownError' || name === '403' || name === 'Error' || !text.trim() || text.trim() === 'UnknownError')) return 'denied'
  return null
}

const HEAD: Record<AwsProblem, string> = {
  'no-login': 'AWS 로그인 정보가 없다',
  expired: 'AWS 로그인이 만료됐다',
  'bad-login': 'AWS 로그인 정보가 틀렸다 (없는 키이거나 서명이 맞지 않는다)',
  denied: '지금 역할에 필요한 권한이 없다',
}

export function awsExplained(e: unknown): AwsExplained | null {
  return (e as Record<string, unknown> | null)?.[KEY] ? ((e as Record<string, unknown>)[KEY] as AwsExplained) : null
}

/** 첫 줄. 다른 문장 안에 넣어도 되게 한 줄이다 */
function headline(x: AwsExplained): string {
  if (x.problem !== 'denied') return HEAD[x.problem]
  if (x.maybeMissing && !x.action) return `${x.doing ?? 'S3에서 읽다가'} 거절됐다. 권한이 없거나 파일이 없다`
  return `${HEAD.denied}${x.action ? ` (${x.action})` : x.doing ? ` (${x.doing} 거절됐다)` : ''}`
}

/**
 * 아는 오류면 메시지를 우리말 한 줄로 바꾸고 표시를 남긴다. 이름(name)은 그대로 둔다.
 * 모르는 오류는 손대지 않는다.
 */
export function explainAwsError(e: unknown, context: { doing?: string; s3Read?: boolean } = {}): unknown {
  if (!(e instanceof Error) || awsExplained(e)) return e
  // 전역 STS 주소에서 받은 임시 자격. 이미 원인과 고치는 법을 적었다(explainKvsError). 권한 문제라고 덮어쓰지 않는다
  if (e.message.startsWith('KVS가 이 자격을 받아 주지 않았다')) return e
  const problem = classify(e)
  if (!problem) return e
  const original = (e.message ?? '').trim() || `${e.name}${statusOf(e) ? ` (HTTP ${statusOf(e)})` : ''}`
  const x: AwsExplained = { problem, original }
  if (problem === 'denied') {
    const m = /User:\s*(\S+)\s+is not authorized to perform:\s*([\w:*-]+)(?:\s+on resource:\s*(\S+))?/i.exec(original)
    if (m) {
      x.who = m[1]!
      x.action = m[2]!
      // S3는 대상을 따옴표로 감싸 준다
      if (m[3]) x.resource = m[3].replace(/[,.]$/, '').replace(/^"|"$/g, '')
    }
    if (/explicit deny/i.test(original)) x.explicitDeny = true
    if (context.doing) x.doing = context.doing
    if (context.s3Read) x.maybeMissing = true
  }
  Object.defineProperty(e, KEY, { value: x, enumerable: false })
  last = e
  e.message = `${headline(x)}. 원문: ${original}`
  return e
}

/** 명령에 따라 붙일 정책이 다르다 */
function policyFor(command: string | undefined): string {
  if (command === 'canary') return 'Terraform 모듈의 출력 deploy_policy_json을 이 역할에 붙인다'
  if (command === 'prune') return 'Terraform 모듈의 출력 control_policy_json(읽기)과 prune_policy_json(지우기)을 이 역할에 붙인다'
  if (command === 'doctor') return 'doctor는 배포 설정, 함수 코드, 버킷 정책도 읽는다. 모듈의 정책보다 넓은 읽기 권한이 있는 자기 자격으로 돌린다'
  if (command === 'status' || command === 'list' || command === 'history' || command === 'watch' || command === 'ui') {
    return 'Terraform 모듈의 출력 control_policy_json(canary를 돌리는 역할이면 deploy_policy_json)을 이 역할에 붙인다'
  }
  return 'Terraform 모듈의 출력 control_policy_json을 이 역할에 붙인다'
}

/** 다음에 할 일. 오류 첫 줄 아래에 들여 써서 붙인다 */
export function awsHelp(e: unknown, command?: string): string[] {
  const x = awsExplained(e)
  if (!x) return []
  if (x.problem === 'no-login') {
    return [
      '내 컴퓨터: aws sso login을 하거나, 쓸 프로필을 AWS_PROFILE로 정한다',
      'GitHub Actions: 이 단계 앞에 aws-actions/configure-aws-credentials를 넣는다',
      '자세히: docs/adoption.md의 "권한"',
    ]
  }
  if (x.problem === 'expired') {
    return [
      '내 컴퓨터: aws sso login을 다시 한다 (프로필을 쓰면 aws sso login --profile <이름>)',
      'GitHub Actions: 임시 자격의 시간이 끝났다. 이 단계 바로 앞에서 configure-aws-credentials로 다시 받는다',
    ]
  }
  if (x.problem === 'bad-login') {
    return [
      '내 컴퓨터: 쓰는 프로필이 맞는지 본다 (AWS_PROFILE, aws sts get-caller-identity). 환경변수 AWS_ACCESS_KEY_ID가 옛 값으로 남아 있으면 지운다',
      'GitHub Actions: configure-aws-credentials에 준 역할과 리전을 확인한다',
    ]
  }
  const lines: string[] = []
  if (x.who) lines.push(`지금 역할: ${x.who}`)
  if (x.action) lines.push(`빠진 권한: ${x.action}`)
  if (x.resource) lines.push(`대상: ${x.resource}`)
  if (x.doing) lines.push(`하던 일: ${x.doing}`)
  if (x.explicitDeny) lines.push('명시적 거절(Deny)이 걸려 있다. 정책을 붙여도 같으면 조직 정책(SCP)이나 권한 경계를 인프라 담당자에게 묻는다')
  lines.push(`${policyFor(command)}. 직접 못 하면 이 내용을 인프라 담당자에게 전달한다`)
  lines.push('자세히: docs/adoption.md의 "권한"')
  return lines
}

/** `client.send`를 감싸 아는 오류를 우리말로 바꾼다 */
export function explaining<C extends { send: (...args: never[]) => Promise<unknown> }>(client: C, describe?: (command: unknown) => { doing?: string; s3Read?: boolean }): C {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop !== 'send') return Reflect.get(target, prop, receiver)
      return (command: unknown, ...more: unknown[]) =>
        (target.send as (...a: unknown[]) => Promise<unknown>)(command, ...more).catch((err: unknown) => {
          throw explainAwsError(err, describe ? describe(command) : {})
        })
    },
  })
}

/** S3 명령이 무엇을 하던 것인지 */
export function describeS3(command: unknown): { doing?: string; s3Read?: boolean } {
  const name = (command as { constructor?: { name?: string } })?.constructor?.name ?? ''
  const input = ((command as { input?: Record<string, unknown> })?.input ?? {}) as { Bucket?: string; Key?: string; Prefix?: string }
  const bucket = input.Bucket ? `버킷 ${input.Bucket}` : '버킷'
  if (name === 'GetObjectCommand' || name === 'HeadObjectCommand') return { doing: `${bucket}에서 ${input.Key ?? '파일'}을 읽다가`, s3Read: true }
  if (name === 'ListObjectsV2Command') return { doing: `${bucket}의 ${input.Prefix ?? ''} 목록을 읽다가` }
  if (name === 'PutObjectCommand') return { doing: `${bucket}에 ${input.Key ?? '파일'}을 올리다가` }
  if (name === 'CopyObjectCommand') return { doing: `${bucket}에서 ${input.Key ?? '파일'}로 복사하다가` }
  if (name === 'DeleteObjectsCommand' || name === 'DeleteObjectCommand') return { doing: `${bucket}에서 지우다가` }
  if (name === 'GetBucketPolicyCommand') return { doing: `${bucket}의 정책을 읽다가` }
  return {}
}
