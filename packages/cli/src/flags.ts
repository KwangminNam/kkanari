/**
 * 명령마다 받는 옵션. 여기 없는 옵션은 아무것도 하지 않고 끝낸다(종료 코드 2).
 * 예전에는 이름을 검사하지 않아 `promote --dryrun`이 실제로 전환하고 `prune --dryrun`이 실제로 지웠다.
 */
export interface FlagSpec {
  /** 값을 받지 않는 옵션 */
  bool: readonly string[]
  /** 값을 받는 옵션 */
  value: readonly string[]
}

const COMMON: FlagSpec = { bool: ['json', 'yes', 'dry-run', 'help'], value: ['config'] }
const WATCH: FlagSpec = { bool: ['through-approval'], value: ['interval', 'timeout'] }
const NONE: FlagSpec = { bool: [], value: [] }

export const COMMAND_FLAGS: Record<string, FlagSpec> = {
  deploy: {
    bool: ['skip-build', 'replace', 'first', 'preview', 'watch', ...WATCH.bool],
    value: ['weight', 'release', 'if-busy', ...WATCH.value],
  },
  status: NONE,
  set: NONE,
  approve: NONE,
  promote: NONE,
  rollback: { bool: [], value: ['reason'] },
  revert: { bool: [], value: ['reason'] },
  pause: { bool: [], value: ['reason'] },
  resume: NONE,
  segment: NONE,
  fix: NONE,
  unfix: NONE,
  preview: NONE,
  tick: NONE,
  watch: WATCH,
  list: NONE,
  prune: NONE,
  ui: { bool: [], value: ['port'] },
  notify: { bool: ['test'], value: [] },
  init: {
    bool: ['with-distribution', 'force', 'print'],
    value: ['app', 'region', 'bucket', 'framework', 'github', 'metrics', 'sentry-org', 'sentry-project', 'datadog-app-id', 'datadog-site', 'cw-namespace', 'metrics-url'],
  },
  link: { bool: [], value: ['stack', 'from-terraform', 'distribution', 'bucket', 'region'] },
  attach: { bool: ['prepare', 'no-wait'], value: ['distribution', 'function', 'restore'] },
  detach: { bool: ['prepare', 'no-wait'], value: ['distribution', 'function', 'restore'] },
  doctor: { bool: ['preflight', 'fix'], value: ['distribution', 'live', 'samples'] },
  simulate: { bool: [], value: ['cookie', 'pin', 'ip', 'ua', 'secret'] },
}

/** 값을 받지 않는 옵션 전체. 인자를 나눌 때 뒤의 값을 가져가지 않게 하는 데 쓴다 */
export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  ...COMMON.bool,
  ...Object.values(COMMAND_FLAGS).flatMap((s) => s.bool),
])

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j] as number
      row[j] = Math.min(keep + 1, (row[j - 1] as number) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = keep
    }
  }
  return row[b.length] as number
}

/** 가장 비슷한 이름. 너무 다르면 null. `-`를 빼고도 비교한다 (dryrun ↔ dry-run) */
export function nearest(name: string, candidates: readonly string[]): string | null {
  const strip = (s: string) => s.replace(/-/g, '').toLowerCase()
  let best: string | null = null
  let bestScore = Infinity
  for (const c of candidates) {
    const d = Math.min(distance(name.toLowerCase(), c), distance(strip(name), strip(c)))
    if (d < bestScore) {
      best = c
      bestScore = d
    }
  }
  return best !== null && bestScore <= Math.max(1, Math.floor(best.length / 3)) ? best : null
}

/**
 * 옵션이 이 명령이 받는 것인지 본다. 문제가 있으면 메시지를, 없으면 null을 돌려준다.
 * 모르는 명령은 여기서 판단하지 않는다(명령 이름 오류가 먼저 나가야 한다)
 */
export function checkFlags(command: string, flags: Record<string, string | boolean | undefined>): string | null {
  const spec = COMMAND_FLAGS[command]
  if (!spec) return null
  const bool = [...COMMON.bool, ...spec.bool]
  const value = [...COMMON.value, ...spec.value]
  const all = [...bool, ...value]
  for (const name of Object.keys(flags)) {
    const v = flags[name]
    if (!all.includes(name)) {
      const hint = nearest(name, all)
      const elsewhere = hint ? null : Object.keys(COMMAND_FLAGS).filter((c) => [...COMMAND_FLAGS[c]!.bool, ...COMMAND_FLAGS[c]!.value].includes(name))
      return (
        `${command}에 없는 옵션이다: --${name}. 아무것도 바꾸지 않았다` +
        (hint ? `\n비슷한 옵션: --${hint}` : elsewhere && elsewhere.length ? `\n--${name}는 ${elsewhere.join(', ')}의 옵션이다` : '') +
        `\n쓸 수 있는 옵션: ${all.filter((n) => n !== 'help').map((n) => `--${n}`).join(' ')}`
      )
    }
    if (value.includes(name) && (typeof v !== 'string' || v.trim() === '')) {
      return `--${name}에는 값이 필요하다 (--${name} <값>). 아무것도 바꾸지 않았다`
    }
    if (bool.includes(name) && v !== true) {
      return `--${name}는 값을 받지 않는다. 아무것도 바꾸지 않았다`
    }
  }
  return null
}
