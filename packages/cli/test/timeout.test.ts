import { readFileSync, readdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore'
import { S3Client } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { KvsChannelStore } from '../src/aws/kvs.js'
import { S3ReleaseStorage } from '../src/aws/s3.js'
import { HISTORY_WRITE_MS, limits } from '../src/aws/limits.js'

/**
 * A1. AWS가 응답하지 않으면 명령이 끝나야 한다.
 * SDK의 requestTimeout은 그것만으로는 경고만 하고 계속 기다린다. 가짜가 아니라 실제 SDK를,
 * 연결은 받고 답은 하지 않는 서버에 붙여 본다.
 */
let server: Server
let endpoint = ''
const sockets = new Set<import('node:net').Socket>()

beforeAll(async () => {
  server = createServer(() => {
    /* 답하지 않는다 */
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  for (const s of sockets) s.destroy()
  await new Promise((done) => server.close(done))
})

const credentials = { accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake' }
const within = async (ms: number, work: Promise<unknown>): Promise<{ took: number; error: unknown }> => {
  const t = Date.now()
  let error: unknown = null
  const hung = Symbol('hung')
  const r = await Promise.race([work.catch((e) => void (error = e)), new Promise((done) => setTimeout(() => done(hung), ms))])
  if (r === hung) throw new Error(`${ms}ms 안에 끝나지 않았다`)
  return { took: Date.now() - t, error }
}

describe('A1 응답이 없으면 끊는다', () => {
  it('X-01 KVS가 답하지 않으면 읽기가 제한 시간 안에 오류로 끝난다', async () => {
    // KVS는 주소 앞에 계정 번호를 붙인다. IP에는 붙일 수 없어 localhost로 준다
    const client = new CloudFrontKeyValueStoreClient({ region: 'us-east-1', endpoint: endpoint.replace('127.0.0.1', 'localhost'), credentials, maxAttempts: 1, requestHandler: limits(300, 300) })
    const store = new KvsChannelStore('arn:aws:cloudfront::123456789012:key-value-store/abcd', 'state', client)
    const r = await within(3000, store.read())
    expect((r.error as Error).name).toBe('TimeoutError')
    expect((r.error as Error).name).toBe('TimeoutError')
  })
  it('X-02 S3가 답하지 않으면 이력 쓰기가 제한 시간 안에 오류로 끝난다', async () => {
    const client = new S3Client({ region: 'ap-northeast-2', endpoint, forcePathStyle: true, credentials, maxAttempts: 1, requestHandler: limits(300, 300) })
    const storage = new S3ReleaseStorage('bucket', '_kk', 'ap-northeast-2', client)
    // 이력에는 클라이언트의 것보다 짧은 제한(3초)이 따로 있다
    const r = await within(HISTORY_WRITE_MS + 1500, storage.appendHistory({ at: new Date().toISOString(), action: 'rollback', release: 'a', weight: 0, actor: 't' }))
    expect((r.error as Error).name).toBe('TimeoutError')
    expect(r.took).toBeGreaterThanOrEqual(HISTORY_WRITE_MS - 200)
  })
  it('X-03 AWS 클라이언트는 모두 limits()로 제한을 건다 (requestTimeout만 적으면 끊기지 않는다)', () => {
    const roots = [join(__dirname, '../src'), join(__dirname, '../../scheduler/src')]
    const files = roots.flatMap((root) => (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => join(root, f)))
    const bare: string[] = []
    const unlimited: string[] = []
    for (const file of files) {
      if (file.endsWith('aws/limits.ts')) continue
      const text = readFileSync(file, 'utf8')
      if (/requestHandler\s*:\s*\{/.test(text)) bare.push(file)
      for (const m of text.matchAll(/new \w+Client\(([^)]*)\)/g)) if (!m[1]!.includes('limits(') && !m[1]!.includes('LIMITS')) unlimited.push(`${file}: ${m[0]}`)
    }
    expect(bare).toEqual([])
    expect(unlimited).toEqual([])
  })
})
