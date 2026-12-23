import { describe, expect, it } from 'vitest'
import { buildEnv } from '../src/commands/canary.js'
import { validateConfig } from '../src/core/config.js'
import { A, cli, live, makeCtx } from './helpers.js'

const base = {
  app: 'shop',
  provider: { type: 'aws' as const, region: 'ap-northeast-2', bucket: 'b', kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/abcd' },
  build: { command: 'true', outDir: 'dist' },
}

describe('빌드 명령에 AWS 자격 증명을 넘기지 않는다', () => {
  const env = {
    PATH: '/usr/bin',
    AWS_ACCESS_KEY_ID: 'AKIA',
    AWS_SECRET_ACCESS_KEY: 's',
    AWS_SESSION_TOKEN: 't',
    AWS_WEB_IDENTITY_TOKEN_FILE: '/tmp/t',
    AWS_ROLE_ARN: 'arn',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'x',
    AWS_REGION: 'ap-northeast-2',
    NODE_ENV: 'production',
  }
  it('S-01 비밀값은 빼고 나머지와 KKANARI_*는 넘긴다', () => {
    const out = buildEnv(env, { KKANARI_BASE: '/_kk/a/' }, false)
    expect(Object.keys(out).sort()).toEqual(['AWS_REGION', 'KKANARI_BASE', 'NODE_ENV', 'PATH'])
  })
  it('S-02 build.passAwsCredentials를 켜면 그대로 넘긴다', () => {
    expect(buildEnv(env, {}, true)).toMatchObject({ AWS_SECRET_ACCESS_KEY: 's' })
    const r = validateConfig({ ...base, build: { ...base.build, passAwsCredentials: true } })
    expect(r.ok && r.config.build.passAwsCredentials).toBe(true)
    const d = validateConfig(base)
    expect(d.ok && d.config.build.passAwsCredentials).toBe(false)
  })
})

describe("폴더 이름에 '/'를 쓸 수 없다", () => {
  it.each(['_kk/a', '/_kk', '_kk/', 'a/b/c'])('S-10 %s는 거절한다', (prefix) => {
    const r = validateConfig({ ...base, provider: { ...base.provider, prefix } })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).toContain('provider.prefix')
  })
  it.each(['_kk', '_kk-admin', 'canary_2'])('S-11 %s는 받는다', (prefix) => {
    expect(validateConfig({ ...base, provider: { ...base.provider, prefix } }).ok).toBe(true)
  })
})

describe('A14 빈 인자와 이상한 숫자', () => {
  it.each([['rollback', ''], ['finish', '', '--yes'], ['pause', ''], ['approve', '', '--to', '25'], ['segment', 'on', 'qa', ''], ['set', '25', '']])('S-20 %s "": 2로 거절하고 카나리는 그대로다', async (...argv) => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const r = await cli(ctx, argv as string[])
    expect(r.code).toBe(2)
    expect(r.err).toContain('빈 인자')
    expect(ctx.store.channel).toMatchObject({ canary: A, weight: 5 })
  })
  it.each(['0x10', '1e1', ' ', '5%', '-5'])('S-21 set %s: 2로 거절한다', async (value) => {
    const ctx = makeCtx({ channel: live(A, 5) })
    const r = await cli(ctx, ['set', value, A])
    expect(r.code).toBe(2)
    expect(ctx.store.channel!.weight).toBe(5)
  })
  it('S-22 소수는 받는다', async () => {
    const ctx = makeCtx({ channel: live(A, 5) })
    expect((await cli(ctx, `set 12.5 ${A}`)).code).toBe(0)
    expect(ctx.store.channel!.weight).toBe(12.5)
  })
})
