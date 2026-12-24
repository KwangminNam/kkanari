import type { Status } from './commands/context.js'
import type { Keep, PruneItem, ReleaseRow } from './commands/releases.js'
import { DEFAULT_PLAN, canaryCommand } from './core/actions.js'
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
  // 카나리와 상관없이 다른 릴리스를 보는 사람. 빼면 롤백 뒤 "모두 사내 배포를 본다"가 거짓이 된다
  const others: string[] = []
  const fixed = Object.entries(s.fixed)
  if (fixed.length) others.push(`고정된 대상 ${fixed.map(([name, id]) => `${name} → ${id}`).join(', ')}`)
  if (s.previews.length) others.push(`미리 보기 링크 ${s.previews.join(', ')}`)
  const except = s.kvs === 'ok' && others.length ? `. 예외: ${others.join(' / ')}` : ''
  const app = ` (앱 ${s.app})`
  if (s.unverified) return `방문자: 확인하지 못했다. ${s.unverified}${app}`
  if (s.kvs === 'missing') return `방문자: 확인하지 못했다. KVS에 값이 없다${except}${app}`
  if (s.kvs === 'broken') return `방문자: 모두 사내 배포를 본다. KVS 값을 읽을 수 없어 엣지가 카나리를 내보내지 않는다${except}${app}`
  // 방금 바꾼 것이 엣지에 퍼지는 중이면, 지금 이 순간 방문자 일부는 바꾸기 전의 것을 본다.
  // 엣지 서버마다 도착하는 때가 달라서, 물어봐서 못 봤어도 방금 바꿨으면 그렇게 적는다
  const sameCanary = s.spreading && s.spreading.fixed !== undefined && s.spreading.canary === (s.live ? s.canary : null) && (!s.spreading.canary || s.spreading.weight === s.weight)
  // 빠른 롤백: 엣지가 아직 옛 값이어도 그 릴리스의 첫 화면은 이미 사내 배포의 것이다
  if (s.restored && !s.canary) {
    return `방문자: 모두 사내 배포를 본다${except}. 카나리 ${s.restored}의 첫 화면을 사내 배포의 것으로 덮었다. 엣지에 퍼지는 1~2분 동안에도 새로 여는 화면은 사내 배포다${app}`
  }
  const edge = s.spreading
    ? `. 퍼지는 중(1~2분): 엣지 일부는 아직 ${[
        sameCanary ? '' : s.spreading.canary ? `카나리 ${s.spreading.canary} ${s.spreading.weight}%` : '카나리 없음',
        s.spreading.fixed !== undefined ? `고정된 대상 ${s.spreading.fixed}` : '',
      ]
        .filter(Boolean)
        .join(', ')}`
    : s.justChanged
      ? '. 엣지 전체에 퍼지는 데 1~2분 걸린다'
      : ''
  const tail = `${except}${edge}${app}`
  const all = s.spreading || s.justChanged ? '모두 사내 배포를 보게 된다' : '모두 사내 배포를 본다'
  if (!s.canary) return `방문자: ${all}${tail}`
  if (!s.live) return `방문자: ${all}. 카나리 ${s.canary}는 유효 시간이 지나 꺼졌다${tail}`
  const who = s.otherApp ? ` (앱 ${s.otherApp}의 카나리)` : ''
  if (s.weight >= 100) return `방문자: 모두 카나리 ${s.canary}를 본다${who}${tail}`
  const targets = s.segments.length ? ` + 대상 ${s.segments.join(', ')}` : ''
  return `방문자: ${s.weight}%${targets}가 카나리 ${s.canary}, 나머지는 사내 배포를 본다${who}${tail}`
}

/** 거절한 뒤의 마지막 줄. 카나리가 나가고 있으면 "아직"을 붙여, 바뀌지 않았음을 한눈에 알게 한다 */
export function stillLine(s: Status): string {
  const line = visitorsLine(s)
  return s.kvs === 'ok' && s.live && !s.unverified ? line.replace('방문자: ', '방문자: 아직 ') : line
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
    // 일정으로 시작했으면 같은 일정으로, 비율을 직접 줬으면 그 비율로. 진행 상태를 못 읽었으면 지금 비율로
    const planned = s.plan !== null
    const command = canaryCommand({ release: s.canary, plan: s.planName, weight: planned ? null : (s.initialWeight ?? s.weight) })
    return [
      { command, why: planned ? '같은 릴리스를 같은 일정으로 처음부터 다시 시작한다' : '같은 릴리스를 처음 비율로 다시 시작한다' },
      { command: `kkanari rollback ${s.canary}`, why: '꺼진 카나리의 값을 정리한다' },
    ]
  }
  const flow: NextCommand[] = []
  const following = s.plan && s.step !== null ? s.plan[s.step + 1] : undefined
  if (s.phase === 'awaiting-approval' && following) flow.push({ command: `kkanari approve ${s.canary} --to ${following.weight}`, why: `${following.weight}%로 올린다` })
  else if (s.phase === 'paused') flow.push({ command: `kkanari resume ${s.canary}`, why: '자동 진행을 다시 시작한다' })
  else if (s.plan && s.step !== null && following) flow.push({ command: `kkanari pause ${s.canary}`, why: '자동으로 올리는 것을 멈춘다' })
  return [
    ...flow,
    { command: `kkanari set <비율> ${s.canary}`, why: s.plan && s.step !== null ? '비율을 직접 정한다. 일정은 더 따르지 않는다' : '비율을 바꾼다' },
    { command: `kkanari rollback ${s.canary}`, why: '문제가 있으면 끈다. 모두 사내 배포로 돌아간다' },
    { command: `kkanari finish ${s.canary}`, why: '사내 배포가 이 기능을 내보낸 뒤 카나리를 끝낸다' },
  ]
}

/** 일정의 어디에 있는지 한 줄. 진행 상태를 읽지 못했으면 null */
export function progressLine(s: Status, nowSec: number): string | null {
  if (s.phase === null) return null
  if (!s.plan) return s.phase === 'paused' ? '멈춤 (일정 없음)' : '일정 없음. 비율은 직접 바꾼다'
  const steps = `${s.planName && s.planName !== DEFAULT_PLAN ? `${s.planName}: ` : ''}${s.plan.map((p) => `${p.weight}%`).join(' → ')}`
  if (s.step === null) return `${s.phase === 'paused' ? '멈춤. ' : ''}비율을 직접 정해 일정(${steps})을 따르지 않는다. 다시 따르려면 pause 뒤 resume`
  const following = s.plan[s.step + 1]
  const at = `${s.step + 1}/${s.plan.length}단계 (${steps})`
  if (s.phase === 'paused') return `멈춤. ${at}`
  if (s.phase === 'awaiting-approval') return `${at}. ${following ? `${following.weight}%로 올리기 전에 승인을 기다린다` : '승인을 기다린다'}`
  if (!following) return `${at}. 마지막 단계다`
  const current = s.step >= 0 ? s.plan[s.step] : undefined
  const left = (current ? current.pauseSec : 0) - (nowSec - (s.stepAt ?? nowSec))
  const when = left >= 60 ? `${span(left)} 뒤` : left > 0 ? '1분 안에' : '다음 자동 진행 때'
  return `${at}. ${when} ${following.weight}%${following.approval ? ' (승인 필요)' : ''}`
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
    const progress = progressLine(s, nowSec)
    if (progress) lines.push(`진행     ${progress}`)
    if (s.startedAt !== null) lines.push(`기준     ${s.guarded ? '지표가 나쁘면 자동으로 롤백한다 (자동 진행이 돌고 있을 때만)' : '롤백 기준 없음. 지표가 나빠져도 저절로 롤백되지 않는다'}`)
    if (s.expires === null) lines.push('유효     끝없음 (rollout.lease: false). 저절로 꺼지지 않는다')
    else if (s.live) lines.push(`유효     ${clock(s.expires)}까지 (${span(s.expires - nowSec)} 남음). 지나면 저절로 꺼진다. 스케줄러나 kkanari watch가 돌고 있으면 계속 늘어난다`)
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

const ACTION_LABEL: Record<string, string> = {
  canary: '시작',
  set: '비율',
  rollback: '롤백',
  segment: '대상',
  fix: '고정',
  unfix: '고정 풂',
  preview: '미리 보기',
  'preview-rm': '미리 보기 끔',
  finish: '끝냄',
  approve: '승인',
  pause: '멈춤',
  resume: '재개',
  advance: '자동 올림',
  'await-approval': '승인 대기',
  'auto-rollback': '자동 롤백',
  'auto-pause': '자동 멈춤',
  expire: '만료',
  replaced: '교체됨',
}

export function formatHistory(rows: HistoryEntry[]): string {
  if (rows.length === 0) return '이력이 없다'
  return rows
    .map((r) => {
      const at = clock(Math.floor(new Date(r.at).getTime() / 1000))
      const label = ACTION_LABEL[r.action] ?? r.action
      const what = label + ' '.repeat(Math.max(0, 5 - label.length) * 2)
      // 바뀌기 전의 비율이 있으면 `5% → 25%`로 적는다
      const change = r.from !== undefined && r.from !== r.weight ? `${r.from}% → ${r.weight}%` : `${r.weight}%`
      return `${at}  ${what}  ${r.release.padEnd(14)}  ${change.padStart(11)}  ${r.actor}${r.reason ? `  (${r.reason})` : ''}`
    })
    .join('\n')
}

export function bytes(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)}GB`
}

const USE_LABEL: Record<string, string> = { canary: '카나리', 'expired-canary': '꺼진 카나리', preview: '미리 보기', fixed: '대상 고정' }

export function formatReleases(rows: ReleaseRow[], total: number): string {
  const known = rows.filter((r) => r.meta)
  const unknown = rows.filter((r) => !r.meta)
  if (!rows.length) return '올라가 있는 릴리스가 없다'
  const width = Math.max(6, ...known.map((r) => r.id.length))
  const lines = known.map((r) => {
    const m = r.meta as NonNullable<ReleaseRow['meta']>
    const at = Number.isFinite(Date.parse(m.createdAt)) ? clock(Math.floor(Date.parse(m.createdAt) / 1000)) : '(알 수 없음)'
    const use = r.use === null ? '?' : r.use.map((u) => USE_LABEL[u]).join(', ') || '-'
    return `${r.id.padEnd(width)}  ${at}  ${bytes(m.bytes).padStart(8)}  ${String(m.files).padStart(4)}개  ${use.padEnd(12)}  ${m.actor}`
  })
  if (known.length) lines.push(`릴리스 ${known.length}개, ${bytes(total)}`)
  if (unknown.length) lines.push(`릴리스 정보가 없는 폴더(올리다 만 것이거나 이 도구가 만든 것이 아니다): ${unknown.map((r) => r.id).join(', ')}`)
  return lines.join('\n')
}

const KEEP_LABEL: Record<Keep, string> = {
  'in-use': '지금 쓰이고 있다',
  recent: '최근에 올린 것',
  young: '올리거나 쓴 지 얼마 안 됐다',
  'other-app': '다른 앱이 올렸다',
  unknown: '릴리스 정보가 없는 폴더',
}

/** 정리 계획. 지울 것을 먼저, 남기는 것은 이유별로 */
export function formatPrunePlan(items: PruneItem[], retention: { keep: number; minAgeDays: number }): string {
  const drop = items.filter((i) => i.keep === null)
  const lines: string[] = []
  if (!drop.length) lines.push('지울 릴리스가 없다')
  else {
    lines.push(`지울 릴리스 ${drop.length}개 (${bytes(drop.reduce((s, i) => s + (i.meta ? i.meta.bytes : 0), 0))})`)
    for (const i of drop) lines.push(`  ${i.id}  ${i.meta ? i.meta.createdAt.slice(0, 10) : ''}  ${i.meta ? bytes(i.meta.bytes) : ''}`)
  }
  for (const keep of Object.keys(KEEP_LABEL) as Keep[]) {
    const kept = items.filter((i) => i.keep === keep)
    if (kept.length) lines.push(`남김: ${KEEP_LABEL[keep]} ${kept.length}개 (${kept.map((i) => i.id).join(', ')})`)
  }
  lines.push(`기준: 최근 ${retention.keep}개와, 올리거나 쓴 지 ${retention.minAgeDays}일이 안 된 것은 남긴다 (설정의 retention)`)
  return lines.join('\n')
}

const COMMAND_WORDS = 'canary|set|rollback|finish|approve|pause|resume|status|watch|segment|fix|unfix|preview|doctor|prune|list|history|tick|ui'

/**
 * 안내하는 명령에 `--config`를 붙인다. 출력에 나오는 `kkanari <명령>`을 모두 `kkanari --config <경로> <명령>`으로 바꾼다.
 * 설정 파일을 지정해 시작한 사람이 안내된 명령을 그대로 치면, 기본 설정 파일의 다른 앱에 적용된다.
 * 안내 문구가 여러 곳에 흩어져 있어 출력하는 곳 한 군데에서 한다.
 */
export function withConfig(text: string, configFlag: string | undefined): string {
  if (!configFlag) return text
  const path = /^[\w./@:+-]+$/.test(configFlag) ? configFlag : `'${configFlag.replace(/'/g, `'\\''`)}'`
  return text.replace(new RegExp(`kkanari (?=(?:${COMMAND_WORDS})(?![\\w-]))`, 'g'), () => `kkanari --config ${path} `)
}

