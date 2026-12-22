import { execFileSync } from 'node:child_process'
import { mkdtempSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Lambda에 올라가는 묶인 파일을 **레포 밖의 빈 폴더에서** 불러 본다.
 * 실제 AWS에서 나온 것: 설정 검사가 엣지 함수의 틀 파일을 디스크에서 읽으려다 실패했다.
 * 레포 안에서 돌리면 그 파일이 있어서 가짜 AWS 테스트로는 보이지 않았다.
 */
describe('묶인 스케줄러 (infra/terraform/scheduler/index.mjs)', () => {
  const bundle = fileURLToPath(new URL('../../../infra/terraform/scheduler/index.mjs', import.meta.url))
  const run = (env: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'kk-lambda-'))
    copyFileSync(bundle, join(dir, 'index.mjs'))
    const script = "import('./index.mjs').then(async (m) => { try { console.log(JSON.stringify(await m.handler())) } catch (e) { console.log('THROWN ' + e.message) } })"
    return execFileSync(process.execPath, ['--no-warnings', '-e', script], { cwd: dir, env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8', timeout: 60_000 })
  }
  const base = {
    KKANARI_APP: 'shop',
    KKANARI_BUCKET: 'shop-site',
    KKANARI_KVS_ARN: 'arn:aws:cloudfront::123456789012:key-value-store/abcd',
    AWS_REGION: 'ap-northeast-2',
    // 자격 증명이 없어 AWS 호출은 실패한다. 여기서는 설정을 읽고 거기까지 가는지만 본다
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    AWS_EC2_METADATA_DISABLED: 'true',
  }
  it('B-01 빈 폴더에서도 설정을 읽고 KVS를 읽는 데까지 간다 (디스크의 다른 파일에 기대지 않는다)', () => {
    const out = run(base)
    expect(out).not.toContain('환경변수가 틀렸다')
    expect(out).not.toContain('ENOENT')
    expect(out).toContain('THROWN KVS를 읽지 못했다')
  }, 90_000)
  it('B-02 필요한 환경변수가 없으면 이름을 말하며 던진다', () => {
    const { KKANARI_KVS_ARN: _drop, ...rest } = base
    expect(run(rest)).toContain('THROWN 환경변수 KKANARI_KVS_ARN')
  }, 90_000)
})
