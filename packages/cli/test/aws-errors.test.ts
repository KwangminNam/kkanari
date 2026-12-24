import { describe, expect, it } from 'vitest'
import { awsExplained, awsHelp, describeS3, explainAwsError } from '../src/aws/errors.js'
import { A, cli, live, makeCtx, makeDist, runOf } from './helpers.js'

const err = (name: string, message: string, status?: number) => Object.assign(new Error(message), { name, ...(status ? { $metadata: { httpStatusCode: status } } : {}) })
const noLogin = () => explainAwsError(err('CredentialsProviderError', 'Could not load credentials from any providers')) as Error
const expired = () => explainAwsError(err('ExpiredTokenException', 'The security token included in the request is expired', 403)) as Error
const ssoExpired = () => explainAwsError(err('CredentialsProviderError', 'The SSO session associated with this profile has expired. To refresh this SSO session run aws sso login with the corresponding profile.')) as Error
const WHO = 'arn:aws:iam::111122223333:user/dev'
const kvsDenied = (action = 'cloudfront-keyvaluestore:GetKey') =>
  explainAwsError(err('AccessDeniedException', `User: ${WHO} is not authorized to perform: ${action} on resource: arn:aws:cloudfront::111122223333:key-value-store/abcd because no identity-based policy allows the ${action} action`, 403)) as Error
const s3Denied = (doing: string, s3Read = false) => explainAwsError(err('AccessDenied', 'Access Denied', 403), { doing, s3Read }) as Error

const started = () => {
  const ch = live(A, 10)
  return makeCtx({ channel: ch, run: runOf(ch) })
}
const STILL = `방문자: 아직 10%가 카나리 ${A}, 나머지는 사내 배포를 본다. 이 명령으로 바뀐 것은 없다`

/** 계획 11번: 로그인이나 권한이 없을 때, 다음에 할 일을 화면만 보고 안다 */
describe('AWS 오류를 우리말로 (errors.ts)', () => {
  it('AE-01 로그인 정보가 없다, 만료됐다, 틀렸다, 권한이 없다를 나눈다', () => {
    expect(awsExplained(noLogin())?.problem).toBe('no-login')
    expect(awsExplained(expired())?.problem).toBe('expired')
    expect(awsExplained(ssoExpired())?.problem).toBe('expired')
    expect(awsExplained(explainAwsError(err('ExpiredToken', 'The provided token has expired.', 400)))?.problem).toBe('expired')
    expect(awsExplained(explainAwsError(err('InvalidClientTokenId', 'The security token included in the request is invalid.', 403)))?.problem).toBe('bad-login')
    expect(awsExplained(explainAwsError(err('SignatureDoesNotMatch', 'The request signature we calculated does not match', 403)))?.problem).toBe('bad-login')
    expect(awsExplained(kvsDenied())?.problem).toBe('denied')
    // S3의 HeadObject는 본문이 없다
    expect(awsExplained(explainAwsError(err('403', 'UnknownError', 403)))?.problem).toBe('denied')
  })

  it('AE-02 모르는 오류는 손대지 않는다', () => {
    for (const e of [err('TimeoutError', 'socket hang up'), err('NoSuchKey', 'The specified key does not exist.', 404), err('ThrottlingException', 'Rate exceeded', 400), err('InternalError', 'We encountered an internal error', 500)]) {
      const before = e.message
      expect(explainAwsError(e)).toBe(e)
      expect(e.message).toBe(before)
      expect(awsExplained(e)).toBeNull()
      expect(awsHelp(e, 'status')).toEqual([])
    }
  })

  it('AE-03 원문과 이름을 버리지 않는다. 두 번 바꾸지 않는다', () => {
    const e = kvsDenied()
    expect(e.name).toBe('AccessDeniedException')
    expect(e.message).toContain('원문: User: ')
    const once = e.message
    explainAwsError(e)
    expect(e.message).toBe(once)
  })

  it('AE-04 역할과 빠진 권한은 AWS가 알려 준 만큼만 적는다', () => {
    const help = awsHelp(kvsDenied('cloudfront-keyvaluestore:UpdateKeys'), 'set')
    expect(help).toContain(`지금 역할: ${WHO}`)
    expect(help).toContain('빠진 권한: cloudfront-keyvaluestore:UpdateKeys')
    // S3는 Access Denied만 준다. 역할도 권한도 지어내지 않는다
    const s3 = awsHelp(s3Denied('버킷 shop-site에 _kk/a/index.html을 올리다가'), 'canary')
    expect(s3.some((l) => l.startsWith('지금 역할') || l.startsWith('빠진 권한'))).toBe(false)
    expect(s3).toContain('하던 일: 버킷 shop-site에 _kk/a/index.html을 올리다가')
  })

  it('AE-05 붙일 정책은 명령에 따라 다르다. 넓은 권한을 권하지 않는다', () => {
    const line = (command: string) => awsHelp(kvsDenied(), command).join('\n')
    expect(line('canary')).toContain('deploy_policy_json')
    for (const c of ['set', 'rollback', 'finish', 'approve']) expect(line(c)).toContain('control_policy_json을')
    expect(line('prune')).toContain('prune_policy_json')
    for (const c of ['canary', 'set', 'prune', 'status', 'doctor']) expect(line(c)).not.toMatch(/s3:\*|AdministratorAccess|관리자 권한/)
  })

  it('AE-06 S3에서 읽다가 거절되면 "권한이 없거나 파일이 없다"고 한다 (목록 권한이 없으면 없는 파일도 403이다)', () => {
    const at = describeS3({ constructor: { name: 'HeadObjectCommand' }, input: { Bucket: 'shop-site', Key: 'v1/payment.js' } })
    expect(at).toEqual({ doing: '버킷 shop-site에서 v1/payment.js을 읽다가', s3Read: true })
    const e = explainAwsError(err('403', 'UnknownError', 403), at) as Error
    expect(e.message).toContain('버킷 shop-site에서 v1/payment.js을 읽다가 거절됐다. 권한이 없거나 파일이 없다')
  })

  it('AE-08 S3가 따옴표로 감싸 준 대상에서 따옴표를 뗀다 (실제 AWS의 문구)', () => {
    const e = explainAwsError(err('AccessDenied', `User: arn:aws:sts::111122223333:assumed-role/shop-control/ci is not authorized to perform: s3:PutObject on resource: "arn:aws:s3:::shop-site/_kk/a/main.css" because no identity-based policy allows the s3:PutObject action`, 403))
    expect(awsHelp(e, 'canary')).toContain('대상: arn:aws:s3:::shop-site/_kk/a/main.css')
    expect(awsHelp(e, 'canary')).toContain('지금 역할: arn:aws:sts::111122223333:assumed-role/shop-control/ci')
  })

  it('AE-07 명시적 거절(Deny)이면 정책을 붙여도 안 될 수 있다고 적는다', () => {
    const e = explainAwsError(err('AccessDeniedException', `User: ${WHO} is not authorized to perform: cloudfront-keyvaluestore:UpdateKeys on resource: arn:x with an explicit deny in a service control policy`, 403))
    expect(awsHelp(e, 'set').join('\n')).toContain('명시적 거절(Deny)')
  })
})

describe('명령이 로그인이나 권한 때문에 막혔을 때', () => {
  for (const [name, make, first] of [
    ['로그인 정보가 없다', noLogin, 'aws sso login을 하거나'],
    ['로그인이 만료됐다', expired, 'aws sso login을 다시 한다'],
    ['KVS 권한이 없다', kvsDenied, '빠진 권한: cloudfront-keyvaluestore:GetKey'],
  ] as const) {
    it(`AE-10 ${name}: status는 할 일을 적고, status를 치라고 하지 않는다`, async () => {
      const ctx = started()
      ctx.store.down = make()
      const r = await cli(ctx, 'status')
      expect(r.code).toBe(1)
      expect(r.err).toContain(first)
      expect(r.err).not.toContain('kkanari status로')
      // 엣지는 로그인 없이도 물어볼 수 있다
      expect(r.last).toContain(`방문자: 엣지에 물어보니 10%가 카나리 ${A}, 나머지는 사내 배포를 본다. KVS는 확인하지 못했다`)
    })

    it(`AE-11 ${name}: rollback은 카나리가 아직 나간다고 분명히 적는다`, async () => {
      const ctx = started()
      ctx.store.down = make()
      const r = await cli(ctx, 'rollback')
      expect(r.code).toBe(1)
      expect(r.err).toContain(first)
      expect(r.err).toContain('롤백하지 못했다. 카나리가 아직 나가고 있을 수 있다')
      expect(r.last).toContain(STILL)
      expect(ctx.store.channel?.canary).toBe(A)
    })

    it(`AE-12 ${name}: set은 바꾸지 않았다고 적는다`, async () => {
      const ctx = started()
      ctx.store.down = make()
      const r = await cli(ctx, 'set 50')
      expect(r.code).toBe(1)
      expect(r.err).toContain('아무것도 바꾸지 않았다')
      expect(r.last).toContain(STILL)
    })
  }

  it('AE-13 엣지에도 물어볼 수 없으면 "고친 뒤 다시 친다"로 끝난다', async () => {
    const ctx = started()
    ctx.store.down = noLogin()
    ctx.site.down = new Error('ECONNREFUSED')
    const r = await cli(ctx, 'status')
    expect(r.last).toBe('방문자: 확인하지 못했다. 위의 문제를 고친 뒤 다시 친다 (앱 shop)')
  })

  it('AE-14 쓰기 권한만 없다: set은 읽고 나서 거절된다. 바뀐 것이 없다고 말한다', async () => {
    const ctx = started()
    ctx.store.beforeWrite = () => {
      throw kvsDenied('cloudfront-keyvaluestore:UpdateKeys')
    }
    const r = await cli(ctx, `set 50 ${A}`)
    expect(r.code).toBe(1)
    expect(r.err).toContain('빠진 권한: cloudfront-keyvaluestore:UpdateKeys')
    expect(r.err).toContain('control_policy_json')
    expect(r.last).toContain(STILL)
    expect(ctx.store.channel?.weight).toBe(10)
  })

  it('AE-15 --json에도 무엇이 문제인지 들어간다', async () => {
    const ctx = started()
    ctx.store.down = kvsDenied()
    const r = await cli(ctx, 'rollback --json')
    const body = JSON.parse(r.out)
    expect(body.ok).toBe(false)
    expect(body.aws).toMatchObject({ problem: 'denied', who: WHO, action: 'cloudfront-keyvaluestore:GetKey' })
  })

  it('AE-17 --json도 마지막 줄과 같은 문장을 준다: KVS를 읽지 못하면 엣지에 물어본 값이다 (마지막 심사에서 찾은 것)', async () => {
    const ctx = started()
    ctx.store.down = new Error('KVS가 제한 시간 안에 답하지 않았다')
    const r = await cli(ctx, 'rollback --json')
    expect(r.code).toBe(1)
    const body = JSON.parse(r.out)
    expect(body.visitors).toContain(`엣지에 물어보니 10%가 카나리 ${A}`)
    expect(body.visitors).toContain('이 명령이 반영됐는지는 확인하지 못했다')
    expect(body.visitorsFrom).toBe('edge')
    // 엣지에도 물을 수 없으면 전처럼 "확인하지 못했다"
    ctx.site.down = new Error('ECONNREFUSED')
    expect(JSON.parse((await cli(ctx, 'rollback --json')).out).visitors).toContain('확인하지 못했다')
  })

  it('AE-16 로그인 문제가 아닌 오류는 전처럼 나온다', async () => {
    const ctx = started()
    ctx.store.down = new Error('socket hang up')
    const r = await cli(ctx, 'rollback')
    expect(r.err).toContain('오류: socket hang up')
    expect(r.err).not.toContain('aws sso login')
    // 썼는지 알 수 없다. "바뀐 것이 없다"고 하지 않는다
    expect(r.last).toContain('이 명령이 반영됐는지는 확인하지 못했다')
  })
})

describe('canary가 권한 때문에 막혔을 때', () => {
  it('AE-20 버킷 읽기 권한이 없다: 올리기 전에 드러난다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    ctx.storage.down = s3Denied('버킷 shop-site에서 index.html을 읽다가', true)
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(1)
    expect(r.err).toContain('버킷 shop-site에서 index.html을 읽다가 거절됐다. 권한이 없거나 파일이 없다')
    expect(r.err).toContain('deploy_policy_json')
    expect(ctx.storage.releases.size).toBe(0)
    expect(ctx.store.channel?.canary ?? null).toBeNull()
  })

  it('AE-21 버킷 쓰기 권한만 없다: 방문자에게 나간 것이 없다고 적는다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    ctx.storage.upload = async () => {
      throw s3Denied(`버킷 shop-site에 _kk/${A}/index.html을 올리다가`)
    }
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(1)
    expect(r.err).toContain(`하던 일: 버킷 shop-site에 _kk/${A}/index.html을 올리다가`)
    expect(r.err).toContain('deploy_policy_json')
    expect(r.err).toContain('방문자는 바뀌지 않았다')
    expect(r.last).toContain('방문자: 모두 사내 배포를 본다. 이 명령으로 바뀐 것은 없다')
  })

  it('AE-22 파일은 올렸는데 KVS에 쓰지 못했다: 나간 것이 없고, 권한을 붙인 뒤 같은 명령으로 된다', async () => {
    const ctx = makeCtx()
    const { cwd } = makeDist(A)
    ctx.store.beforeWrite = () => {
      throw kvsDenied('cloudfront-keyvaluestore:UpdateKeys')
    }
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(1)
    expect(r.err).toContain('빠진 권한: cloudfront-keyvaluestore:UpdateKeys')
    expect(r.err).toContain('방문자에게 나간 것은 없다. 올린 파일이 있으면 그대로 두고')
    expect(ctx.storage.releases.has(A)).toBe(true)
    expect(ctx.store.channel?.canary ?? null).toBeNull()
    // 권한을 붙인 뒤
    const again = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(again.code).toBe(0)
    expect(ctx.store.channel?.canary).toBe(A)
  })

  it('AE-23 files 방식에서 나누는 파일을 읽지 못한다 (모듈 역할이 index.html만 읽을 수 있던 문제)', async () => {
    const ctx = makeCtx({ config: { routing: { mode: 'files', files: ['/v1/payment.js'] } } })
    const cwd = makeDist(A, { 'v1/payment.js': 'sdk' }).cwd
    ctx.storage.getRoot = async () => {
      throw s3Denied('버킷 shop-site에서 v1/payment.js을 읽다가', true)
    }
    const r = await cli(ctx, `canary --id ${A} --skip-build`, { cwd })
    expect(r.code).toBe(1)
    expect(r.err).toContain('버킷 shop-site에서 v1/payment.js을 읽다가 거절됐다. 권한이 없거나 파일이 없다')
    expect(ctx.store.channel?.canary ?? null).toBeNull()
  })
})

describe('doctor', () => {
  it('AE-30 로그인이 없으면 한 번만 적고, 사이트 검사는 계속한다. 종료 코드는 1이다', async () => {
    const ctx = started()
    ctx.store.down = noLogin()
    ctx.storage.down = noLogin()
    const r = await cli(ctx, 'doctor')
    expect(r.code).toBe(1)
    expect(r.out.match(/AWS 로그인 정보가 없다/g)?.length).toBe(1)
    expect(r.out).toContain('aws sso login을 하거나')
    expect(r.out).not.toContain('버킷 shop-site을 읽지 못해')
    expect(r.out).toContain('요청 함수가 https://shop.example.com에서 응답한다')
  })

  it('AE-31 KVS 권한만 없다: 빠진 권한을 적고 종료 코드는 1이다. 버킷은 본다', async () => {
    const ctx = started()
    ctx.store.down = kvsDenied()
    const r = await cli(ctx, 'doctor')
    expect(r.code).toBe(1)
    expect(r.out).toContain('빠진 권한: cloudfront-keyvaluestore:GetKey')
    expect(r.out).toContain('버킷 루트에 index.html이 있다')
    expect(r.out).not.toContain('AWS 자격 증명과 provider.kvsArn')
  })

  it('AE-34 KVS를 읽지 못했으면 "카나리가 없는데 헤더가 붙는다"고 하지 않는다 (엣지는 카나리가 나간다고 한다)', async () => {
    const ch = live(A, 100)
    const ctx = makeCtx({ channel: ch, run: runOf(ch) })
    await cli(ctx, `canary --id ${A} --skip-build --replace`, { cwd: makeDist(A).cwd }).catch(() => undefined)
    ctx.storage.releases.set(A, new Map([['index.html', 'x']]))
    ctx.store.down = noLogin()
    const r = await cli(ctx, 'doctor')
    expect(r.out).toContain(`엣지는 카나리 ${A} 100%를 내보낸다고 한다`)
    expect(r.out).not.toContain('카나리가 없는데')
  })

  it('AE-32 버킷을 읽지 못했다: UnknownError가 아니라 권한 문제라고 적는다. 종료 코드는 1이다', async () => {
    const ctx = makeCtx()
    ctx.storage.down = explainAwsError(err('403', 'UnknownError', 403), { doing: '버킷 shop-site에서 index.html을 읽다가', s3Read: true }) as Error
    const r = await cli(ctx, 'doctor --json')
    expect(r.code).toBe(1)
    const body = JSON.parse(r.out)
    expect(body.blind).toBe(true)
    const f = body.findings.find((x: { id: string }) => x.id === 'bucket.read')
    expect(f.message).toContain('권한이 없거나 파일이 없다')
  })

  it('AE-33 배포 설정이나 버킷 정책만 못 읽은 것은 전처럼 0이다 (권한이 좁은 역할)', async () => {
    const ctx = makeCtx()
    ctx.infra.policy = explainAwsError(err('AccessDenied', 'Access Denied', 403)) as Error
    const r = await cli(ctx, 'doctor --json')
    const body = JSON.parse(r.out)
    expect(body.blind).toBe(false)
    expect(body.findings.find((x: { id: string }) => x.id === 'bucket.policy').level).toBe('unknown')
    expect(r.code).toBe(body.ok ? 0 : 1)
  })
})
