import type { Status } from './commands/context.js'
import type { HistoryEntry } from './ports/index.js'

const pad = (n: number) => String(n).padStart(2, '0')

/** 초 → 'MM-DD HH:mm' (이 컴퓨터의 시간대) */
export function clock(sec: number): string {
  const d = new Date(sec * 1000)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 남은 시간을 사람이 읽는 말로 */
export function span(sec: number): string {
  if (sec < 60) return '1분 안'
  // 먼저 분으로 맞춘다. 따로 반올림하면 '23시간 60분'이 나온다
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}분`
  if (min < 1440) return `${Math.floor(min / 60)}시간 ${min % 60}분`.replace(' 0분', '')
  const hours = Math.round(min / 60)
  return `${Math.floor(hours / 24)}일 ${hours % 24}시간`.replace(' 0시간', '')
}

/**
 * 방문자가 지금 무엇을 보는지 한 줄. 바꾸는 명령의 **마지막 줄**은 항상 이것이다.
 * 급할 때 마지막 줄만 읽어도 되게 한다. 확인하지 못했으면 그렇게 말한다.
 */
export function visitorsLine(s: Status): string {
  const tail = ` (앱 ${s.app})`
  if (s.kvs === 'missing') return `방문자: 확인하지 못했다. KVS에 값이 없다${tail}`
  if (s.kvs === 'broken') return `방문자: 모두 사내 배포를 본다. KVS 값을 읽을 수 없어 엣지가 카나리를 내보내지 않는다${tail}`
  if (!s.canary) return `방문자: 모두 사내 배포를 본다${tail}`
  if (!s.live) return `방문자: 모두 사내 배포를 본다. 카나리 ${s.canary}는 유효 시간이 지나 꺼졌다${tail}`
  const who = s.otherApp ? ` (앱 ${s.otherApp}의 카나리)` : ''
  if (s.weight >= 100) return `방문자: 모두 카나리 ${s.canary}를 본다${who}${tail}`
  const targets = s.segments.length ? ` + 대상 ${s.segments.join(', ')}` : ''
  return `방문자: ${s.weight}%${targets}가 카나리 ${s.canary}, 나머지는 사내 배포를 본다${who}${tail}`
}

export interface NextCommand {
  command: string
  why: string
}

/**
 * 다음에 칠 수 있는 명령. **적힌 그대로 쳐도 되고 뜻이 같아야 한다.**
 * 그래서 ID와 비율을 여기 한곳에서 채우고, 테스트가 이 명령을 뽑아 실제로 실행한다.
 */
export function nextCommands(s: Status): NextCommand[] {
  if (s.kvs !== 'ok') return []
  if (!s.canary) return [{ command: 'kkanari canary', why: '새 카나리를 시작한다' }]
  if (!s.live) {
    const weight = s.initialWeight ?? s.weight
    return [
      { command: `kkanari canary --release ${s.canary} --weight ${weight}`, why: '같은 릴리스를 처음 비율로 다시 시작한다' },
      { command: `kkanari rollback ${s.canary}`, why: '꺼진 카나리의 값을 정리한다' },
    ]
  }
  return [
    { command: `kkanari set <비율> ${s.canary}`, why: '비율을 바꾼다' },
    { command: `kkanari rollback ${s.canary}`, why: '문제가 있으면 끈다. 모두 사내 배포로 돌아간다' },
    { command: `kkanari finish ${s.canary}`, why: '사내 배포가 이 기능을 내보낸 뒤 카나리를 끝낸다' },
  ]
}

export function formatStatus(s: Status, nowSec: number): string {
  const lines: string[] = [`앱       ${s.app}`]
  if (s.kvs === 'missing') {
    lines.push('카나리   확인하지 못했다. KVS에 이 키의 값이 없다. 설정의 provider.kvsArn과 provider.key를 확인한다')
  } else if (s.kvs === 'broken') {
    lines.push('카나리   KVS 값을 읽을 수 없다(손상됐거나 이 CLI보다 새 형식). 덮어쓰려면 kkanari rollback --force')
  } else if (!s.canary) {
    lines.push('카나리   없음')
  } else {
    const targets = s.segments.length ? ` + 대상 ${s.segments.join(', ')}` : ''
    lines.push(`카나리   ${s.canary}   ${s.weight}%${targets}${s.live ? '' : '   (유효 시간이 지나 꺼짐)'}`)
    if (s.otherApp) lines.push(`주의     이 키는 앱 '${s.otherApp}'의 것이다. 앱마다 provider.key를 다르게 준다`)
    if (s.startedAt !== null) lines.push(`시작     ${clock(s.startedAt)}  ${s.by ?? ''}  처음 ${s.initialWeight}%`)
    else if (s.run === 'newer') lines.push('진행     이 CLI보다 새 형식으로 적혀 있다. CLI를 올린다')
    else lines.push('진행     시작 정보를 읽을 수 없다. 롤백과 비율 변경은 된다')
    if (s.expires === null) lines.push('유효     끝없음 (rollout.lease: false). 저절로 꺼지지 않는다')
    else if (s.live) lines.push(`유효     ${clock(s.expires)}까지 (${span(s.expires - nowSec)} 남음). 지나면 저절로 꺼진다. set을 하면 다시 늘어난다`)
    else lines.push(`유효     ${clock(s.expires)}에 끝났다`)
  }
  const fixed = Object.entries(s.fixed)
  if (fixed.length) lines.push(`고정     ${fixed.map(([name, id]) => `${name} → ${id}`).join(', ')}`)
  if (s.previews.length) lines.push(`미리보기 ${s.previews.join(', ')}`)
  const next = nextCommands(s)
  if (next.length) {
    lines.push('다음')
    const width = Math.max(...next.map((n) => n.command.length))
    for (const n of next) lines.push(`  ${n.command.padEnd(width)}   ${n.why}`)
  }
  lines.push(visitorsLine(s))
  return lines.join('\n')
}

const ACTION_LABEL: Record<string, string> = { canary: '시작', set: '비율', rollback: '롤백', finish: '끝냄' }

export function formatHistory(rows: HistoryEntry[]): string {
  if (rows.length === 0) return '이력이 없다'
  return rows
    .map((r) => {
      const at = clock(Math.floor(new Date(r.at).getTime() / 1000))
      const what = (ACTION_LABEL[r.action] ?? r.action).padEnd(4)
      return `${at}  ${what}  ${r.release.padEnd(14)}  ${String(r.weight).padStart(6)}%  ${r.actor}${r.reason ? `  (${r.reason})` : ''}`
    })
    .join('\n')
}
