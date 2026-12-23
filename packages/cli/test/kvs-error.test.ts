import type { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore'
import { describe, expect, it } from 'vitest'
import { KvsChannelStore, explainKvsError } from '../src/aws/kvs.js'

const ARN = 'arn:aws:cloudfront::123456789012:key-value-store/abcd'

function failing(error: Error): CloudFrontKeyValueStoreClient {
  return { send: async () => Promise.reject(error) } as unknown as CloudFrontKeyValueStoreClient
}
const named = (name: string, message: string) => Object.assign(new Error(message), { name })

describe('KVS 오류에 원인을 붙인다', () => {
  it('K-01 "Authentication failed"는 지역 STS 주소와 볼 권한을 알려 준다 (실측: 전역 STS의 임시 자격은 거절된다)', async () => {
    const store = new KvsChannelStore(ARN, 'canary', failing(named('AccessDeniedException', 'Authentication failed')))
    const err = await store.read().then(() => null, (e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err!.message).toContain('지역 STS 주소')
    expect(err!.message).toContain('AWS_STS_REGIONAL_ENDPOINTS=regional')
    expect(err!.message).toContain('UpdateKeys')
    // 이름은 그대로다. 호출 횟수도 센다
    expect(err!.name).toBe('AccessDeniedException')
    expect(store.calls).toBeGreaterThan(0)
  })
  it('K-04 응답이 없어 끊긴 것은 KVS가 답하지 않았다고 말한다', () => {
    const e = explainKvsError(named('TimeoutError', '@smithy/node-http-handler - [ERROR] a request has exceeded the configured 8000 ms requestTimeout.')) as Error
    expect(e.message).toContain('KVS가 제한 시간 안에 답하지 않았다')
    expect(e.message).toContain('8000 ms')
    expect(e.message).not.toContain('@smithy')
    expect(e.name).toBe('TimeoutError')
  })
  it('K-02 다른 오류의 문구는 건드리지 않는다', () => {
    const throttled = named('ThrottlingException', 'Rate exceeded')
    expect((explainKvsError(throttled) as Error).message).toBe('Rate exceeded')
    const denied = named('AccessDeniedException', 'User is not authorized to perform cloudfront-keyvaluestore:GetKey')
    expect((explainKvsError(denied) as Error).message).toBe('User is not authorized to perform cloudfront-keyvaluestore:GetKey')
    expect(explainKvsError('문자열')).toBe('문자열')
  })
  it('K-03 키가 없다는 응답은 여전히 "없음"으로 읽는다', async () => {
    const store = new KvsChannelStore(ARN, 'canary', failing(named('ResourceNotFoundException', 'Key not found')))
    expect((await store.read()).channelState).toBe('missing')
  })
})
