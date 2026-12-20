import { createHash } from 'node:crypto'
import { route, type RouteResult } from '@kkanari/edge'
import { toEdgeOptions } from '../core/config.js'
import type { CliEnv, ExtraCommand } from './extra.js'

/**
 * 주소 하나가 어디로 가는지 엣지 함수와 **같은 코드**로 계산해 보여 준다.
 * AWS의 현재 KVS 값을 읽어 쓰고, 아무것도 바꾸지 않는다.
 *
 *   kkanari simulate /products/12 [--cookie <방문자 ID>] [--pin <릴리스>] [--ip <주소>] [--ua <User-Agent>]
 *
 * 쿠키 없는 방문자의 결과는 함수에 박힌 비밀값에 따라 달라지므로 실제와 다를 수 있다(--secret으로 맞출 수 있다).
 */
export const simulate: ExtraCommand = async (env: CliEnv) => {
  const target = env.positionals[0]
  if (!target) {
    env.out('사용법: kkanari simulate <경로> [--cookie <방문자 ID>] [--pin <릴리스>] [--ip <주소>] [--ua <User-Agent>]')
    return 2
  }
  const config = await env.loadConfig()
  const ctx = await env.createCtx()
  const { state } = await ctx.store.read()

  const url = new URL(target, 'https://example.invalid')
  const flag = (name: string) => (typeof env.flags[name] === 'string' ? (env.flags[name] as string) : undefined)
  const cookies: Record<string, string> = {}
  const cookie = flag('cookie')
  const pin = flag('pin')
  if (cookie) cookies[config.sticky.cookie] = cookie
  if (pin) cookies[`${config.sticky.cookie}_pin`] = pin

  const result: RouteResult = route(
    {
      uri: url.pathname,
      pinQuery: url.searchParams.get('__canary') ?? undefined,
      cookies,
      ip: flag('ip') ?? '203.0.113.1',
      userAgent: flag('ua') ?? 'Mozilla/5.0 (simulate)',
      acceptLanguage: 'ko-KR',
    },
    state,
    toEdgeOptions(config, flag('secret') ?? 'simulate'),
    { sha256: (s) => createHash('sha256').update(s).digest('hex') },
  )

  if (env.json) {
    env.result({ ok: true, state, result })
    return 0
  }
  env.out(`KVS     ${state ? `stable=${state.stable} canary=${state.canary ?? '없음'} weight=${state.weight}%` : '읽지 못함 → stable 미러로 간다'}`)
  switch (result.kind) {
    case 'rewrite':
      env.out(`결과    ${result.uri}`)
      env.out(`릴리스  ${result.release} (${result.channel}${result.pinned ? ', 강제 지정' : ''})`)
      if (result.bucket !== null && state) {
        env.out(`버킷    ${result.bucket} / 10000  (canary 기준 ${Math.round(state.weight * 100)} 미만)`)
      }
      break
    case 'pass':
      env.out(`결과    그대로 통과 (${result.uri})`)
      break
    case 'deny':
      env.out(`결과    ${result.status} 응답`)
      break
    case 'redirect':
      env.out(`결과    302. 강제 지정 쿠키를 ${result.pin === 'clear' ? '지우고' : `${result.pin}로 심고`} 같은 주소로 돌려보낸다`)
      break
  }
  return 0
}
