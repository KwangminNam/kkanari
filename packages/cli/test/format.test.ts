import { describe, expect, it } from 'vitest'
import { span } from '../src/format.js'

describe('span: 남은 시간', () => {
  // 실측에서 나온 것: 24시간에서 몇 초 지났을 때 '23시간 60분'이라고 했다
  it.each([
    [30, '1분 안'],
    [60, '1분'],
    [3570, '1시간'],
    [3600, '1시간'],
    [5400, '1시간 30분'],
    [86400 - 5, '1일'],
    [86400 - 40, '23시간 59분'],
    [86400, '1일'],
    [86400 + 5400, '1일 2시간'],
    [86400 * 2 - 60, '2일'],
  ])('%i초 → %s', (sec, text) => {
    expect(span(sec)).toBe(text)
  })

  it('어떤 값에서도 60분이나 24시간이 나오지 않는다', () => {
    for (let sec = 0; sec < 86400 * 3; sec += 7) {
      expect(span(sec)).not.toMatch(/(^| )60분|(^| )24시간/)
    }
  })
})
