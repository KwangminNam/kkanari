import { describe, expect, it } from 'vitest'
import { bucketOf, route } from '../src/route.js'
import { deps, input, options, randomVisitorId, rng, state } from './helpers.js'

/** 버킷 10000칸을 100개 묶음(1%)으로 접어 센다 */
function percentHistogram(ids: string[], salt: string): number[] {
  const hist = new Array<number>(100).fill(0)
  for (const id of ids) hist[Math.floor(bucketOf(id, salt) / 100)]!++
  return hist
}

describe('비율 정확도 (W)', () => {
  const rand = rng(20261220)
  const ids = Array.from({ length: 100_000 }, () => randomVisitorId(rand))

  it('W-01 무작위 방문자 10만: 1% 묶음마다 1% ± 0.2%p', () => {
    for (const count of percentHistogram(ids, 'c3d4e5f')) {
      expect(count / ids.length).toBeGreaterThan(0.008)
      expect(count / ids.length).toBeLessThan(0.012)
    }
  })

  it('W-02 weight별 canary 비율이 목표 ± 0.5%p', () => {
    const opts = options()
    for (const weight of [1, 5, 25, 50, 99]) {
      let canary = 0
      for (const id of ids) {
        const r = route(input('/', { cookies: { __cv: id } }), state({ weight }), opts, deps)
        if (r.kind === 'rewrite' && r.channel === 'canary') canary++
      }
      const pct = (canary / ids.length) * 100
      expect(Math.abs(pct - weight), `weight ${weight} → ${pct}`).toBeLessThan(0.5)
    }
  })

  it('W-03 salt 20개 모두에서 치우치지 않는다', () => {
    const sample = ids.slice(0, 50_000)
    for (let s = 0; s < 20; s++) {
      for (const count of percentHistogram(sample, `salt-${s}`)) {
        expect(count / sample.length).toBeGreaterThan(0.0075)
        expect(count / sample.length).toBeLessThan(0.0125)
      }
    }
  })

  it('W-04 연속된 ID(순번, 연속 IP)도 고르게 퍼진다', () => {
    const sequential = Array.from({ length: 60_000 }, (_, i) => `10.0.${Math.floor(i / 250)}.${i % 250}`)
    for (const count of percentHistogram(sequential, 'c3d4e5f')) {
      expect(count / sequential.length).toBeGreaterThan(0.0075)
      expect(count / sequential.length).toBeLessThan(0.0125)
    }
  })

  it('W-04 쿠키 없는 방문자(IP에서 만든 ID)의 canary 비율', () => {
    const opts = options()
    let canary = 0
    const n = 60_000
    for (let i = 0; i < n; i++) {
      const ip = `10.${Math.floor(i / 62500)}.${Math.floor(i / 250) % 250}.${i % 250}`
      const r = route(input('/', { ip }), state({ weight: 25 }), opts, deps)
      if (r.kind === 'rewrite' && r.channel === 'canary') canary++
    }
    expect(Math.abs((canary / n) * 100 - 25)).toBeLessThan(0.7)
  })

  it('버킷은 0~9999', () => {
    for (const id of ids.slice(0, 5000)) {
      const b = bucketOf(id, 'x')
      expect(Number.isInteger(b) && b >= 0 && b < 10000).toBe(true)
    }
  })
})
