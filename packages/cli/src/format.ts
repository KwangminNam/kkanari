import type { Status } from './commands/context.js'
import type { ReleaseRow } from './commands/releases.js'
import { pct, type Verdict } from './core/guard.js'

function time(iso: string | null): string {
  if (!iso) return '-'
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function formatGuard(v: Verdict): string {
  switch (v.status) {
    case 'disabled':
      return '사용 안 함'
    case 'skipped':
      return '켜짐 (지표는 kkanari status에서 본다)'
    case 'unavailable':
      return `지표를 읽지 못함 (${v.error})`
    case 'insufficient':
      return `판단 보류  표본 ${v.samples}/${v.need}`
    case 'pass':
      return `정상  오류율 ${pct(v.canary.errored / v.canary.samples)} (stable ${v.stable.samples ? pct(v.stable.errored / v.stable.samples) : '-'}), 표본 ${v.canary.samples.toLocaleString()}`
    case 'fail':
      return `위반  ${v.detail}`
  }
}

export function formatStatus(s: Status): string {
  const lines: string[] = [`app      ${s.app}`]
  if (!s.stable) {
    lines.push(
      s.mirror
        ? `stable   읽을 수 없음. KVS에 상태가 없거나 손상됐다. 방문자는 stable 미러(${s.mirror})를 받는다\n복구     kkanari promote ${s.mirror}`
        : 'stable   없음. 첫 배포를 한다: kkanari deploy',
    )
    return lines.join('\n')
  }
  lines.push(`stable   ${s.stable}${s.previousStable ? `   (직전 ${s.previousStable})` : ''}`)
  if (s.canary) {
    const step =
      s.step === null ? '수동' : s.step < 0 ? `시작 전/${s.totalSteps}` : `단계 ${s.step + 1}/${s.totalSteps}`
    lines.push(
      `canary   ${s.canary}   ${s.weight}%${s.segments.length ? ` + 대상 ${s.segments.join(', ')}` : ''}   ${step}   시작 ${time(s.startedAt)}, 이 단계 ${time(s.stepStartedAt)}부터`,
    )
    const next =
      s.phase === 'paused'
        ? '멈춤 (kkanari resume)'
        : s.phase === 'awaiting-approval'
          ? `${s.nextWeight ?? '?'}%${plusSegments(s.nextSegments)}   승인 대기 (kkanari approve)`
          : s.nextWeight !== null
            ? `${s.nextWeight}%${plusSegments(s.nextSegments)}`
            : s.step === null
              ? '수동 조작 중 (set / promote / rollback)'
              : '마지막 단계 (promote / rollback)'
    lines.push(`next     ${next}`)
    lines.push(`guard    ${formatGuard(s.guard)}`)
  } else {
    lines.push('canary   없음')
  }
  if (s.previews.length) lines.push(`preview  ${s.previews.join(', ')}   (?__canary=<id>)`)
  const fixed = Object.entries(s.fixed)
  if (fixed.length) lines.push(`fixed    ${fixed.map(([seg, rel]) => `${seg} → ${rel}`).join(', ')}   (kkanari unfix <대상>)`)
  return lines.join('\n')
}

function plusSegments(names: string[]): string {
  return names.length ? ` + 대상 ${names.join(', ')}` : ''
}

export function formatList(rows: ReleaseRow[]): string {
  if (!rows.length) return '보관 중인 릴리스가 없다'
  return rows
    .map((r) => {
      const role = r.role.length ? r.role.join(',') : r.complete ? '' : '미완성'
      const size = r.meta ? `${r.meta.files}개 ${(r.meta.bytes / 1024 / 1024).toFixed(1)}MB` : ''
      const commit = r.meta?.branch ? `${r.meta.branch}` : ''
      return [r.id.padEnd(14), role.padEnd(16), time(r.createdAt).padEnd(12), size.padEnd(16), commit].join(' ').trimEnd()
    })
    .join('\n')
}
