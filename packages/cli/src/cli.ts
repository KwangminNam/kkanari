import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { createAwsContext, siteFetch } from './aws/context.js'
import { edgeLine, waitEdge } from './commands/run.js'
import { approve, finish, fix, history, pause, previewAdd, previewRemove, resume, rollback, segment, set, status, unfix } from './commands/basic.js'
import { doctor, formatFindings } from './commands/doctor.js'
import { startUi } from './ui/server.js'
import { canary } from './commands/canary.js'
import type { CommandResult, Ctx, Status } from './commands/context.js'
import { KVS_API_USD_PER_CALL, describeEvent, newTickCache, planDurationSec, tick, watch, watchCostPerDay, type WatchResult } from './commands/tick.js'
import { planOf, unknownPlan } from './core/actions.js'
import { parseDuration, type ResolvedConfig } from './core/config.js'
import { BOOLEAN_FLAGS, checkFlags } from './flags.js'
import { bytes, formatHistory, formatPrunePlan, formatReleases, formatStatus, nextCommands, stillLine, visitorsLine, withConfig } from './format.js'

export { withConfig }
import { list, prune, prunePlan } from './commands/releases.js'
import { ConfigLoadError, findConfigPath, loadConfig } from './load-config.js'
import { awsExplained, awsHelp, awsHelpIn, explainAwsError, forgetAwsError } from './aws/errors.js'

export const HELP = `kkanari — 위험한 기능만 일부 방문자에게 먼저 내보낸다 (정적 프론트엔드, S3 + CloudFront)

평소 배포는 지금 쓰는 방식 그대로 버킷 루트에 한다. kkanari는 버킷 루트에 쓰지 않는다.

사용법: kkanari <명령> [옵션]

  canary [--plan <이름> | --weight <n>] [--id <새 이름>] [--release <올라간 ID>] [--skip-build] [--replace] [--watch] [--reason <사유>]
                      빌드 → 올리기 → 일부 방문자에게 내보내기
                      --release는 이미 올라간 릴리스로 다시 시작한다 (빌드하지 않는다)
  canary --preview [--id <새 이름> | --release <올라간 ID>]
                      올리기만 하고 링크(?__canary=<id>)를 연 사람에게만 보여 준다
  preview rm <id>     미리 보기를 끈다
  segment on|off <대상> [id]
                      설정의 segments에 적은 대상을 켜거나 끈다. 켜면 그 대상은 비율과 상관없이 카나리를 본다
  fix <대상> <릴리스> / unfix <대상>
                      대상을 릴리스에 고정한다 / 푼다. 카나리가 없어도, 유효 시간이 지나도 남는다
  status              지금 방문자가 무엇을 보는지
  set <비율> [id] [--reason <사유>]  카나리 비율을 바꾼다. 유효 시간도 다시 늘어난다
                      ID 없이 올리면 무엇을 얼마로 올리는지 보여 주고 묻는다 (--yes로 답한다). 내릴 때는 묻지 않는다
  approve [id] --to <비율>
                      승인이 필요한 다음 단계로 올린다
  pause [id] / resume [id]
                      자동으로 올리는 것을 멈춘다 / 다시 시작한다
  rollback [id] [--reason <사유>] [--force]
                      카나리를 끈다. 모두 사내 배포로 돌아간다
  finish [id] [--force]
                      사내 배포가 이 기능을 내보낸 뒤 카나리를 끝낸다
  list                올라가 있는 릴리스와 어디에 쓰이는지
  prune               쓰이지 않는 옛 릴리스를 지운다. 지울 것을 보여 주고 물은 뒤 지운다 (--yes로 답한다)
  history [--limit <n>]
                      언제 누가 무엇을 했는지
  watch [id] [--interval 1m] [--timeout 1h]
                      카나리를 지켜보며 자동 진행을 돌린다: 단계 올리기, 지표가 나쁘면 롤백,
                      유효 시간 연장. canary --watch는 시작하고 바로 지켜본다
  tick                자동 진행을 한 번만 돌린다 (직접 만든 스케줄러에서 부를 때)
  ui [--port <n>] [--no-open]
                      같은 일을 브라우저 화면에서 한다 (이 컴퓨터에서만 열린다)
  doctor [--preflight] [--fix] [--distribution <배포 ID>]
                      설정·KVS·버킷·배포·사이트가 서로 맞는지 점검한다. 바꾸지 않는다
                      --preflight는 함수를 붙이기 전이나 뗀 뒤에 쓴다
                      --fix는 KVS에 첫 값이 없을 때 넣는 것만 한다

바꾸는 명령(canary, set, approve, pause, resume, rollback, finish, segment, fix, unfix, preview)에 붙이는 옵션
  --wait              바꾼 것이 엣지에 퍼질 때까지 기다리고 몇 초 걸렸는지 적는다 (최대 3분).
                      사이트의 상태 주소만 읽어 KVS API 요금이 들지 않는다.
                      다 퍼진 것을 확인하지 못하면 종료 코드 8로 끝난다 (바꾼 것은 그대로다)

공통 옵션
  --config <path>     설정 파일 (기본 ./kkanari.config.ts)
  --json              결과를 JSON 한 줄로
  --yes               확인 질문에 예라고 답한다
  --dry-run           바꾸지 않고 될 상태만 보여 준다

id를 주면 그 카나리일 때만 한다. CI에서는 set·approve·pause·resume·finish·segment에 id가 필요하다.
--weight 없이 시작하면 설정의 rollout.steps를 따른다. --plan <이름>은 rollout.plans의 일정을 따른다. 스스로 올라가려면 watch나 tick이 돌아야 한다.

종료 코드  0 성공 · 1 오류(확인하지 못함 포함) · 2 입력 오류 · 3 지금 상태에서 할 수 없음 · 4 동시 수정 충돌
           5 지표가 나빠 자동으로 롤백됐다(또는 멈췄다) · 6 했지만 이력을 남기지 못했다 (CI에서만)
           7 지켜보던 카나리가 다른 사람의 롤백·교체나 만료로 끝났다
           8 바꿨지만 --wait가 엣지에 다 퍼진 것을 확인하지 못했다
`

/** 옛 구조의 명령. 무엇을 대신 쓰는지 알려 준다 */
const RENAMED: Record<string, string> = {
  deploy: '카나리는 `kkanari canary`로 시작한다. 평소 배포는 kkanari가 하지 않는다(지금 쓰는 배포 방식 그대로 버킷 루트에 올린다)',
  promote: '전체 전환은 사내 배포가 한다. 사내 배포가 이 기능을 내보낸 뒤 `kkanari finish`로 카나리를 끝낸다',
  revert: '평소 배포의 되돌리기는 사내 배포 방식으로 한다. 카나리를 끄는 것은 `kkanari rollback`이다',
}
/** 새 구조로 아직 옮기지 않은 명령 */
const NOT_YET = ['init', 'link', 'attach', 'detach', 'notify', 'simulate']

export function parseFlags(argv: string[]): { flags: Record<string, string | boolean | undefined>; positionals: string[] } {
  const flags: Record<string, string | boolean | undefined> = {}
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg === '-y') flags.yes = true
    else if (arg === '-h') flags.help = true
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq)
      const next = argv[i + 1]
      if (eq >= 0) flags[name] = arg.slice(eq + 1)
      else if (BOOLEAN_FLAGS.has(name) || next === undefined || next.startsWith('--')) flags[name] = true
      else {
        flags[name] = next
        i++
      }
    } else positionals.push(arg)
  }
  return { flags, positionals }
}

export interface CliIo {
  stdout(text: string): void
  stderr(text: string): void
  cwd: string
  env: Record<string, string | undefined>
  /** 사람이 터미널에서 치고 있는지 */
  interactive: boolean
  /** 예/아니오를 묻는다. 없으면 터미널에서 직접 묻는다 */
  confirm?: (question: string) => Promise<boolean>
}

export interface CliDeps {
  /** 테스트에서 가짜 AWS를 넣는다 */
  createCtx?: (opts: { dryRun: boolean; log: Ctx['log'] }) => Promise<Ctx>
}

async function terminalConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = (await rl.question(`${question} (y/N) `)).trim().toLowerCase()
    return answer === 'y' || answer === 'yes'
  } finally {
    rl.close()
  }
}

/** --wait가 기다리는 가장 긴 시간 */
const WAIT_TIMEOUT_MS = 180_000
/** 아무것도 읽지 못한 채 끝날 때의 마지막 줄. runCli가 엣지에 물어 더 나은 줄로 바꾼다 */
const GENERIC_VISITORS = '방문자: 이 명령으로 바뀐 것이 없다'
/** KVS를 읽지 못해 방문자가 보는 것을 말하지 못할 때의 마지막 줄. runCli가 엣지에 물어 더 나은 줄로 바꾼다 */
const UNKNOWN_VISITORS = '방문자: 확인하지 못했다. kkanari status로 다시 본다'
/** 로그인이나 권한 때문에 막혔을 때의 마지막 줄. status도 같은 이유로 막히므로 status를 치라고 하지 않는다. runCli가 엣지에 물어 더 나은 줄로 바꾼다 */
const BLOCKED_VISITORS = '방문자: 확인하지 못했다. 위의 문제를 고친 뒤 다시 친다'
/** 방문자와 상관없는 명령. 이것들 말고는(모르는 명령 포함) 실패로 끝날 때 마지막 줄이 방문자가 보는 것이어야 한다 */
const OTHER_COMMANDS = new Set(['doctor', 'list', 'history', 'prune', 'ui', 'help'])
/** 방문자가 보는 것을 바꾸는(또는 보여 주는) 명령. 이 명령이 실패로 끝나면 마지막 줄은 방문자가 보는 것이어야 한다 (R3) */
const VISITOR_COMMANDS = new Set(['canary', 'set', 'approve', 'pause', 'resume', 'rollback', 'finish', 'segment', 'fix', 'unfix', 'preview', 'status', 'tick', 'watch'])

/**
 * 명령 하나를 실행하고 종료 코드를 돌려준다. 프로세스를 끝내지 않는다(테스트가 그대로 부른다).
 *
 * 실패로 끝났는데 마지막 줄에 방문자가 보는 것이 없으면(옵션 오타, 틀린 사용법, 읽기 전에 난 오류),
 * 사이트의 엣지에 물어 그 줄을 붙인다. 요금이 드는 KVS API는 부르지 않는다.
 */
export async function runCli(argv: string[], rawIo: CliIo, deps: CliDeps = {}): Promise<number> {
  const { flags, positionals } = parseFlags(argv)
  if (flags.json === true) {
    // --json도 마지막 줄과 같은 문장을 준다. KVS를 읽지 못해 방문자를 말하지 못한 출력은 붙잡아 엣지에 물은 값으로 바꾼다
    let heldJson: { body: Record<string, unknown>; did: 'nothing' | 'unknown' } | null = null
    const out = (text: string): void => {
      const line = text.trim()
      if (line.startsWith('{') && !line.includes('\n')) {
        try {
          const body = JSON.parse(line) as Record<string, unknown>
          const v = typeof body.visitors === 'string' ? body.visitors : ''
          if (v.startsWith(UNKNOWN_VISITORS) || v.startsWith(BLOCKED_VISITORS)) {
            heldJson = { body, did: v.startsWith(UNKNOWN_VISITORS) ? 'unknown' : 'nothing' }
            return
          }
        } catch {
          // JSON이 아니면 그대로 낸다
        }
      }
      rawIo.stdout(text)
    }
    const code = await runCommand(argv, { ...rawIo, stdout: out }, deps)
    const hj = heldJson as { body: Record<string, unknown>; did: 'nothing' | 'unknown' } | null
    if (hj) {
      let line: string | null = null
      try {
        const quiet = { info: () => undefined, warn: () => undefined }
        const configFlag = typeof flags.config === 'string' ? flags.config : undefined
        const at = deps.createCtx
          ? await deps.createCtx({ dryRun: flags['dry-run'] === true, log: quiet })
          : { config: await loadConfig(findConfigPath(rawIo.cwd, configFlag), { essentialsOnly: () => undefined }), fetch: siteFetch, clock: { now: () => new Date(), sleep: async () => undefined } }
        line = await edgeLine(at, positionals[0] === 'status' ? 'read' : hj.did)
      } catch {
        // 설정을 읽지 못했다. 붙잡아 둔 문장을 그대로 낸다
      }
      rawIo.stdout(JSON.stringify(line ? { ...hj.body, visitors: line, visitorsFrom: 'edge' } : hj.body) + '\n')
    }
    return code
  }
  let said = false
  /** 붙잡아 둔 마지막 줄. 엣지에 물어 더 나은 줄이 나오면 그것으로 바꾼다 */
  let held: { line: string; did: 'nothing' | 'unknown'; to: 'stdout' | 'stderr' } | null = null
  const sift = (to: 'stdout' | 'stderr') => (text: string) => {
    const kept: string[] = []
    for (const line of text.split('\n')) {
      if (line.startsWith(GENERIC_VISITORS)) held = { line, did: 'nothing', to }
      else if (line.startsWith(UNKNOWN_VISITORS)) held = { line, did: 'unknown', to }
      else if (line.startsWith(BLOCKED_VISITORS)) held = { line, did: 'nothing', to }
      else {
        if (line.startsWith('방문자:')) said = true
        kept.push(line)
      }
    }
    const out = kept.join('\n')
    if (out) rawIo[to](out)
  }
  const io: CliIo = { ...rawIo, stderr: sift('stderr'), stdout: sift('stdout') }
  const code = await runCommand(argv, io, deps)
  const command = positionals[0]
  const h = held as { line: string; did: 'nothing' | 'unknown'; to: 'stdout' | 'stderr' } | null
  if (h === null && (code === 0 || said || !command || OTHER_COMMANDS.has(command))) return code
  const configFlag = typeof flags.config === 'string' ? flags.config : undefined
  let line: string | null = null
  let noConfig = false
  try {
    const quiet = { info: () => undefined, warn: () => undefined }
    const at = deps.createCtx
      ? await deps.createCtx({ dryRun: flags['dry-run'] === true, log: quiet })
      : { config: await loadConfig(findConfigPath(rawIo.cwd, configFlag), { essentialsOnly: () => undefined }), fetch: siteFetch, clock: { now: () => new Date(), sleep: async () => undefined } }
    line = await edgeLine(at, h && command === 'status' ? 'read' : h ? h.did : 'nothing')
  } catch {
    // 설정을 읽지 못했다. 아래의 일반 문구로 간다
    noConfig = true
  }
  const fallback = h && (h.did === 'unknown' || h.line.startsWith(BLOCKED_VISITORS)) ? h.line : `${h ? h.line : GENERIC_VISITORS}. 지금 방문자가 보는 것은 kkanari status로 본다`
  // 설정 파일을 읽지 못했으면 status도 같은 오류로 끝난다. 치라고 안내하지 않는다
  const blind = '방문자: 확인하지 못했다. 설정 파일을 읽지 못해 사이트에 물어볼 수 없었다. 이 명령으로 바뀐 것은 없다. 설정 파일을 고치거나 --config로 맞는 파일을 준다'
  const last = line ?? (noConfig ? blind : fallback)
  rawIo[h ? h.to : 'stderr']((configFlag && !noConfig ? withConfig(last, configFlag) : last) + '\n')
  return code
}

async function runCommand(argv: string[], rawIo: CliIo, deps: CliDeps = {}): Promise<number> {
  const { flags, positionals } = parseFlags(argv)
  const configFlag = typeof flags.config === 'string' ? flags.config : undefined
  const io: CliIo = configFlag ? { ...rawIo, stdout: (t) => rawIo.stdout(withConfig(t, configFlag)), stderr: (t) => rawIo.stderr(withConfig(t, configFlag)) } : rawIo
  const [command, ...rest] = positionals
  const json = flags.json === true
  const ci = !!io.env.CI
  forgetAwsError()

  if (!command || flags.help || command === 'help') {
    io.stdout(HELP)
    return command || flags.help ? 0 : 2
  }

  const fail = (exitCode: number, message: string, visitors?: string, extra: Record<string, unknown> = {}): number => {
    if (json) io.stdout(JSON.stringify({ ok: false, exitCode, message, ...extra, ...(visitors ? { visitors } : {}) }) + '\n')
    else {
      // 명령이 오류를 잡아 문장 안에 넣어 돌려준 경우에도 할 일을 붙인다
      const help = awsHelpIn(message, command).map((l) => `\n  ${l}`).join('')
      io.stderr(`오류: ${message}${help}\n${visitors ? visitors + '\n' : ''}`)
    }
    return exitCode
  }
  /** 친 명령에서 ID만 바꾼 것. 옵션(--config 포함)은 그대로 둔다 */
  const sameCommandFor = (given: string, actual: string): string => {
    // --config는 출력할 때 한꺼번에 붙인다(withConfig). 여기서 또 넣으면 두 번 들어간다
    const kept = argv.filter((a, i) => !(a === '--config' || a.startsWith('--config=') || argv[i - 1] === '--config'))
    const at = kept.lastIndexOf(given)
    return `kkanari ${kept.map((a, i) => (i === at ? actual : a)).join(' ')}`
  }

  // 빈 인자는 "ID 없음"이 아니다. CI에서 변수가 비었을 때 `rollback ""`이 지금 나가는 카나리를 끄면 안 된다
  if (positionals.some((p) => p.trim() === '')) return fail(2, '빈 인자가 있다(""). ID나 값이 들어갈 자리의 변수가 비어 있는지 본다. 아무것도 바꾸지 않았다')

  if (RENAMED[command]) return fail(2, `'${command}' 명령은 없어졌다. ${RENAMED[command]}`)
  if (NOT_YET.includes(command)) return fail(2, `'${command}' 명령은 새 구조로 아직 옮기지 않았다. \`kkanari --help\`로 지금 되는 명령을 본다`)

  // 옵션 오타는 실행하기 전에 막는다. `--dryrun`을 무시하고 실제로 바꾸면 안 된다
  const flagProblem = checkFlags(command, flags)
  if (flagProblem) return fail(2, flagProblem)

  const log = {
    info: (m: string) => io.stderr(m + '\n'),
    warn: (m: string) => io.stderr(`경고: ${m}\n`),
  }
  const dryRun = flags['dry-run'] === true
  let config: ResolvedConfig | undefined
  const createCtx = async (): Promise<Ctx> => {
    if (deps.createCtx) return Object.assign(await deps.createCtx({ dryRun, log }), configFlag ? { configFlag } : {})
    const configPath = findConfigPath(io.cwd, typeof flags.config === 'string' ? flags.config : undefined)
    // 롤백은 설정의 app과 provider만 본다. 다른 부분이 틀려도 끌 수 있어야 한다
    config = await loadConfig(configPath, command === 'rollback' ? { essentialsOnly: (m) => log.warn(m) } : {})
    return Object.assign(await createAwsContext(config, { log, dryRun, configPath }), configFlag ? { configFlag } : {})
  }
  const number = (value: unknown, name: string): number | null => {
    // 십진수 모양만 받는다. Number('0x10')은 16이라서 그대로 두면 `set 0x10`이 16%가 된다
    const n = typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : NaN
    if (Number.isFinite(n)) return n
    fail(2, `${name}에는 숫자가 필요하다 (예: 5, 12.5). 아무것도 바꾸지 않았다`)
    return null
  }

  /** 바꾸는 명령의 결과를 출력한다. 마지막 줄은 항상 방문자가 무엇을 보는지다 */
  const finishMutation = async <T extends { status: Status }>(ctx: Ctx, r: CommandResult<T>, head: (data: T) => string | null, changed: (data: T) => boolean): Promise<number> => {
    if (!r.ok) {
      // 읽은 상태가 있으면 "바뀐 것이 없다"가 아니라 지금 방문자가 보는 것을 말한다
      const visitors = r.status ? stillLine(r.status) : `방문자: 이 명령으로 바뀐 것이 없다 (앱 ${ctx.config.app})`
      const given = positionals.slice(1).find((a) => r.actual !== undefined && a !== r.actual && argv.includes(a) && r.message.includes(`${a}가 아니다`))
      const retry = r.actual !== undefined && given !== undefined ? sameCommandFor(given, r.actual) : null
      const message = retry ? `${r.message}\n${command === 'rollback' ? '이 카나리를 끄려면' : '이 카나리에 하려면'}: ${retry}` : r.message
      return fail(r.exitCode, message, visitors, { ...(r.status ?? {}), ...(retry ? { retry } : {}) })
    }
    const would = (r.data as { would?: Status }).would
    // 방금 바꿨으면 마지막 줄에 퍼지는 중이라고 적는다. 엣지 서버마다 도착하는 때가 달라, 물어봐서는 놓칠 때가 있다
    let s: Status = changed(r.data) && !would && !r.data.status.unverified ? { ...r.data.status, justChanged: true } : r.data.status
    // --wait: 바꾼 값이 엣지에 퍼질 때까지 기다린다. 상태 주소만 읽으므로 KVS API 요금이 들지 않는다
    let waited: Awaited<ReturnType<typeof waitEdge>> = null
    if (flags.wait === true && s.justChanged && s.rev !== null) {
      if (!json) io.stderr('엣지에 퍼지기를 기다린다 (최대 3분. Ctrl+C로 그만둬도 바꾼 것은 그대로다)\n')
      let told = -10
      waited = await waitEdge(ctx, s.rev, WAIT_TIMEOUT_MS, (w) => {
        if (json || w.seconds - told < 10) return
        told = w.seconds
        io.stderr(`  ${w.seconds}초: 엣지 응답 ${w.asked}개 중 ${w.behind}개가 아직 옛 값\n`)
      })
      // 다 퍼졌으면 "퍼지는 중"을 뗀다. 방문자가 지금 보는 것을 그대로 말할 수 있다
      if (waited?.done) {
        s = { ...s, justChanged: false, spreading: null }
        delete s.restored
      }
    }
    // 카나리가 없다고 말할 수 없으면 성공이 아니다. 스크립트가 0으로 읽고 넘어가지 않게 한다
    // --wait를 붙였는데 다 퍼진 것을 확인하지 못했다(3분이 지났거나 엣지에 물어볼 수 없다). 바꾼 것은 성공이라 실패(1)와 구분한다.
    // 0으로 끝내면 스크립트가 다 퍼진 줄 알고 다음 단계로 간다
    const unconfirmed = flags.wait === true && s.rev !== null && changed(r.data) && !would && !(waited && waited.done)
    const code = s.unverified ? 1 : unconfirmed ? 8 : r.recordFailed && ci ? 6 : 0
    if (json) {
      io.stdout(
        JSON.stringify({
          ok: code !== 1,
          ...s,
          next: nextCommands(s).map((n) => n.command),
          notes: r.notes,
          ...(r.recordFailed ? { recordFailed: r.recordFailed } : {}),
          ...(would ? { wouldBe: { ...would, visitors: visitorsLine(would) } } : {}),
          ...(waited ? { edge: waited } : unconfirmed ? { edge: null } : {}),
          visitors: visitorsLine(s),
        }) + '\n',
      )
      return code
    }
    const lines: string[] = []
    const h = head(r.data)
    if (h) lines.push(h)
    for (const note of r.notes) lines.push(`참고: ${note}`)
    if (would) lines.push(`실행하면: ${visitorsLine(would)}`)
    if (r.recordFailed) lines.push(`경고: ${r.recordFailed}. 방문자에게는 반영됐다`)
    if (flags.wait === true && s.rev !== null && changed(r.data) && !would) {
      lines.push(
        waited === null
          ? '참고: 엣지에 물어볼 수 없어 기다리지 않았다 (설정의 provider.siteUrl과 publicStatus를 본다)'
          : waited.done
            ? `엣지에 퍼졌다: ${waited.seconds}초. 엣지에 연달아 물은 답이 모두 새 값이다 (방문자 전체를 센 것은 아니다. 엣지 서버 일부는 1분쯤 더 옛 값을 줄 수 있다. 열어 둔 화면은 새로고침해야 바뀐다)`
            : `${waited.seconds}초를 기다렸지만 엣지 일부가 아직 옛 값이다 (응답 ${waited.asked}개 중 ${waited.behind}개). kkanari status로 다시 본다`,
      )
    }
    lines.push(formatStatus(s, Math.floor(ctx.clock.now().getTime() / 1000)))
    io.stdout(lines.join('\n') + '\n')
    return code
  }

  /** 미리 보기를 여는 법과 빠져나오는 법 */
  const previewHint = (c: Ctx, release: string): string => {
    const site = c.config.provider.siteUrl
    if (c.config.routing.mode === 'files') {
      // 고정 주소 파일: 링크와 쿠키를 쓰지 않는다. 시험 페이지의 주소에 쿼리를 붙인 그 요청만 이 버전을 받는다
      const urls = c.config.routing.files.map((f) => `${site ?? '<사이트 주소>'}${f}?__canary=${release}`)
      return `미리 보기 주소: ${urls.join(', ')}\n시험 페이지에서 파일 주소를 위처럼 바꿔 부른 요청만 ${release}를 받는다. 다른 방문자는 그대로다\n엣지에 퍼지는 1~2분 동안은 이 주소가 404일 수 있다. 끝난 버전과 틀린 ID도 404다`
    }
    const open = site ? `${site}/?__canary=${release}` : `<사이트 주소>/?__canary=${release}`
    const leave = site ? `${site}/?__canary=stable` : `<사이트 주소>/?__canary=stable`
    return `미리 보기 링크: ${open}\n원래 화면으로 돌아가는 링크: ${leave}\n이 링크를 연 사람만 ${release}를 본다. 다른 방문자는 그대로다`
  }

  const duration = (value: unknown, name: string, fallbackMs: number): number | null => {
    if (value === undefined) return fallbackMs
    const ms = typeof value === 'string' ? parseDuration(value) : null
    if (ms !== null && ms > 0) return ms
    fail(2, `${name}에는 '30s', '5m', '2h' 같은 시간이 필요하다`)
    return null
  }
  /** 지켜보기를 돌리고 결과를 출력한다. 마지막 줄은 방문자가 무엇을 보는지다 */
  const runWatch = async (c: Ctx, release: string, salt: string | undefined, intervalMs: number, timeoutMs: number): Promise<number> => {
    if (!json) {
      const cost = watchCostPerDay(c.config, intervalMs)
      io.stderr(`카나리 ${release}를 지켜본다 (${Math.round(intervalMs / 1000)}초마다, 최대 ${Math.round(timeoutMs / 60_000)}분). Ctrl+C로 그만둬도 카나리는 그대로 나간다\n`)
      io.stderr(`지켜보는 동안의 KVS API 요금: 하루 약 ${cost.usd.toFixed(2)}달러${cost.why ? ` (${cost.why})` : ''}\n`)
    }
    const callsBefore = c.store.calls
    // Ctrl+C로 끊어도 마지막 줄은 방문자가 보는 것이어야 한다. 로그 줄("25%로 올렸다")로 끝나면 그것만 읽게 된다
    const interrupted = (): void => {
      void edgeLine(c, 'stopped')
        .catch(() => null)
        .then((line) => {
          io.stdout(`\n${line ?? `방문자: 확인하지 못했다. 지켜보기만 그만뒀다. 카나리는 그대로 나간다. kkanari status로 본다 (앱 ${c.config.app})`}\n`)
          process.exit(130)
        })
    }
    process.once('SIGINT', interrupted)
    process.once('SIGTERM', interrupted)
    /** 지켜보는 동안 마지막으로 비율을 바꾼 시각. 직후에 끝나면 엣지에 퍼지는 중이다 */
    let wroteAt = 0
    let r: WatchResult = await watch(c, {
      release,
      ...(salt !== undefined ? { salt } : {}),
      intervalMs,
      timeoutMs,
      onTick: (t) => {
        if (t.did === 'advance' || t.did === 'rollback') wroteAt = c.clock.now().getTime()
        if (json) return
        for (const e of t.events) io.stderr(`${clockNow(c)}  ${describeEvent(e)}\n`)
        if (t.error) io.stderr(`${clockNow(c)}  경고: ${t.error}\n`)
        if (t.recordFailed) io.stderr(`${clockNow(c)}  경고: ${t.recordFailed}\n`)
      },
    })
    process.removeListener('SIGINT', interrupted)
    process.removeListener('SIGTERM', interrupted)
    // 지켜보는 동안에는 요금 때문에 엣지의 값을 믿는다. 엣지는 1~2분 늦다.
    // 시간이 다 돼 끝날 때는 KVS를 한 번 직접 읽어, 그새 남이 끈 카나리를 "그대로 나간다"고 하지 않는다
    if (r.outcome === 'timeout') {
      try {
        const read = await status(c)
        const fresh = read.ok ? read.data : null
        if (fresh) {
          const mine = fresh.kvs === 'ok' && fresh.live && fresh.canary === release
          r = mine ? { ...r, status: fresh } : { outcome: 'ended', exitCode: 7, status: fresh, detail: `지켜보는 시간이 다 됐다. 지켜보던 카나리 ${release}는 그새 꺼졌거나 바뀌었다` }
        }
      } catch {
        // 읽지 못하면 지켜보며 알던 값으로 끝낸다
      }
    }
    // 방금 올렸거나 롤백했으면 엣지 일부는 아직 그 전의 것을 내보낸다
    const justWrote = r.outcome === 'rolled-back' || (wroteAt > 0 && c.clock.now().getTime() - wroteAt < 120_000)
    const visitors = r.status ? visitorsLine(justWrote ? { ...r.status, justChanged: true } : r.status) : `${UNKNOWN_VISITORS} (앱 ${c.config.app})`
    if (json) io.stdout(JSON.stringify({ ok: r.exitCode === 0, outcome: r.outcome, exitCode: r.exitCode, detail: r.detail, kvsApiCalls: c.store.calls - callsBefore, ...(r.status ?? {}), visitors: r.status ? visitors : null }) + '\n')
    else {
      io.stderr(`지켜보는 동안 KVS API를 ${c.store.calls - callsBefore}번 불렀다 (약 ${((c.store.calls - callsBefore) * KVS_API_USD_PER_CALL).toFixed(3)}달러)\n`)
      io.stdout(`${r.detail}\n${visitors}\n`)
    }
    return r.exitCode
  }
  // status의 시각과 같게 이 컴퓨터의 시간대로 적는다
  const clockNow = (c: Ctx): string => {
    const d = c.clock.now()
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
  }

  let ctx: Ctx | undefined
  try {
    switch (command) {
      case 'status': {
        if (rest.length) return fail(2, '사용법: kkanari status')
        ctx = await createCtx()
        const r = await status(ctx)
        if (!r.ok) return fail(r.exitCode, r.message)
        if (json) io.stdout(JSON.stringify({ ok: true, ...r.data, next: nextCommands(r.data).map((n) => n.command), visitors: visitorsLine(r.data) }) + '\n')
        else io.stdout(formatStatus(r.data, Math.floor(ctx.clock.now().getTime() / 1000)) + '\n')
        // R2: 값이 없으면 "카나리 없음"이 아니라 "확인하지 못함"이다. 스크립트가 0으로 읽고 넘어가지 않게 한다
        return r.data.kvs === 'missing' || r.data.unverified ? 1 : 0
      }
      case 'doctor': {
        if (rest.length) return fail(2, '사용법: kkanari doctor [--preflight] [--fix] [--distribution <배포 ID>]')
        if (flags.distribution === true) return fail(2, '--distribution에는 배포 ID가 필요하다')
        ctx = await createCtx()
        const r = await doctor(ctx, {
          preflight: flags.preflight === true,
          fix: flags.fix === true,
          ...(typeof flags.distribution === 'string' ? { distribution: flags.distribution } : {}),
          cwd: io.cwd,
        })
        if (json) io.stdout(JSON.stringify(r) + '\n')
        else io.stdout(formatFindings(r.findings) + '\n')
        return r.ok && !r.blind ? 0 : 1
      }
      case 'ui': {
        if (rest.length) return fail(2, '사용법: kkanari ui [--port <n>] [--no-open]')
        let port = 0
        if (flags.port !== undefined) {
          const n = number(flags.port, '--port')
          if (n === null) return 2
          if (!Number.isInteger(n) || n < 1 || n > 65535) return fail(2, '--port는 1~65535 사이의 정수여야 한다')
          port = n
        }
        ctx = await createCtx()
        const ui = await startUi(ctx, { port })
        io.stderr(`화면: ${ui.url}\n이 컴퓨터에서만 열린다. 주소에 토큰이 들어 있으니 남에게 보내지 않는다. Ctrl+C로 끈다\n`)
        if (flags['no-open'] !== true && io.interactive) {
          const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
          const args = process.platform === 'win32' ? ['/c', 'start', '', ui.url] : [ui.url]
          try {
            spawn(opener, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref()
          } catch {
            // 브라우저를 못 열어도 주소는 위에 있다
          }
        }
        await new Promise<void>((done) => {
          process.once('SIGINT', done)
          process.once('SIGTERM', done)
        })
        await ui.close()
        return 0
      }
      case 'history': {
        if (rest.length) return fail(2, '사용법: kkanari history [--limit <n>]')
        let limit = 30
        if (flags.limit !== undefined) {
          const n = number(flags.limit, '--limit')
          if (n === null) return 2
          if (!Number.isInteger(n) || n < 1 || n > 500) return fail(2, '--limit는 1~500 사이의 정수여야 한다')
          limit = n
        }
        ctx = await createCtx()
        const r = await history(ctx, limit)
        if (!r.ok) return fail(r.exitCode, r.message)
        if (json) io.stdout(JSON.stringify({ ok: true, history: r.data }) + '\n')
        else io.stdout(formatHistory(r.data) + '\n')
        return 0
      }
      case 'canary': {
        if (rest.length) return fail(2, `canary는 위치 인자를 받지 않는다: ${rest.join(' ')}\n이미 올라간 릴리스로 시작하려면 --release <id>를 쓴다`)
        let weight: number | undefined
        if (flags.weight !== undefined) {
          const n = number(flags.weight, '--weight')
          if (n === null) return 2
          weight = n
        }
        const plan = typeof flags.plan === 'string' ? flags.plan : undefined
        if (plan !== undefined && weight !== undefined) return fail(2, '--plan과 --weight는 함께 쓸 수 없다. --weight는 일정 없이 비율을 직접 정하는 것이다. 아무것도 바꾸지 않았다')
        const preview = flags.preview === true
        if (preview && (weight !== undefined || plan !== undefined || flags.replace === true || flags.watch === true)) {
          return fail(2, '--preview는 --weight, --plan, --replace, --watch와 함께 쓸 수 없다. 미리 보기에는 비율이 없고, 나가고 있는 카나리를 바꾸지 않는다. 아무것도 바꾸지 않았다')
        }
        const watching = flags.watch === true
        const intervalMs = duration(flags.interval, '--interval', 60_000)
        const timeoutMs = duration(flags.timeout, '--timeout', 3_600_000)
        if (intervalMs === null || timeoutMs === null) return 2
        if (!watching && (flags.interval !== undefined || flags.timeout !== undefined)) return fail(2, '--interval과 --timeout은 --watch와 함께 쓴다')
        ctx = await createCtx()
        if (plan !== undefined) {
          const bad = unknownPlan(ctx.config, plan)
          if (bad) return fail(2, `${bad}. 아무것도 바꾸지 않았다`)
        }
        if (watching && weight === undefined) {
          // 지켜보는 시간보다 긴 일정은 끝까지 가지 못한다. 시작하기 전에 알린다
          const needMs = planDurationSec(planOf(ctx.config, plan)) * 1000
          if (needMs > timeoutMs) {
            return fail(2, `일정의 대기 시간을 모두 더하면 ${Math.ceil(needMs / 60_000)}분인데 지켜보는 시간은 ${Math.round(timeoutMs / 60_000)}분이다. 아무것도 시작하지 않았다.\n--timeout을 늘리거나, 긴 일정은 스케줄러에 맡긴다`)
          }
        }
        const r = await canary(ctx, {
          cwd: io.cwd,
          ...(weight !== undefined ? { weight } : {}),
          ...(plan !== undefined ? { plan } : {}),
          ...(preview ? { preview } : {}),
          ...(typeof flags.release === 'string' ? { release: flags.release } : {}),
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          skipBuild: flags['skip-build'] === true,
          replace: flags.replace === true,
          ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
        })
        const code = await finishMutation(
          ctx,
          r,
          (d) => `릴리스 ${d.release}  올림 ${d.uploaded} / 건너뜀 ${d.skipped}${preview ? `\n${previewHint(ctx as Ctx, d.release)}` : ''}`,
          () => !dryRun,
        )
        if (!watching || !r.ok || dryRun || (code !== 0 && code !== 6)) return code
        const watched = await runWatch(ctx, r.data.release, r.data.status.salt ?? undefined, intervalMs, timeoutMs)
        return watched !== 0 ? watched : code
      }
      case 'approve':
      case 'pause':
      case 'resume': {
        if (rest.length > 1) return fail(2, `사용법: kkanari ${command} [id]${command === 'approve' ? ' --to <비율>' : ''}`)
        if (ci && !rest[0]) return fail(2, `CI에서는 어느 카나리인지 적어야 한다: kkanari ${command} <id>`)
        let to: number | undefined
        if (command === 'approve' && flags.to !== undefined) {
          const n = number(flags.to, '--to')
          if (n === null) return 2
          to = n
        }
        if (flags.reason === true) return fail(2, '--reason에는 사유가 필요하다')
        const opts = { ...(rest[0] ? { id: rest[0] } : {}), ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}) }
        ctx = await createCtx()
        const r = command === 'approve' ? await approve(ctx, { ...opts, ...(to !== undefined ? { to } : {}) }) : command === 'pause' ? await pause(ctx, opts) : await resume(ctx, opts)
        return finishMutation(ctx, r, () => null, (d) => !d.noop && command === 'approve')
      }
      case 'tick': {
        if (rest.length) return fail(2, '사용법: kkanari tick')
        ctx = await createCtx()
        // 카나리가 없으면 엣지의 답만 보고 끝낸다. KVS API를 부르지 않는다
        const t = await tick(ctx, { cache: newTickCache(), trustEmpty: true })
        // 방금 올리거나 롤백했으면 퍼지는 데 1~2분 걸린다. 손으로 한 명령과 같게 적는다
        const wrote = !dryRun && (t.did === 'rollback' || t.did === 'advance')
        const visitors = t.status ? visitorsLine(wrote ? { ...t.status, justChanged: true } : t.status) : `${UNKNOWN_VISITORS} (앱 ${ctx.config.app})`
        const failed = t.did === 'unknown' || t.did === 'rollback-failed'
        if (json) {
          io.stdout(JSON.stringify({ ok: !failed, did: t.did, source: t.source, events: t.events, ...(t.error ? { error: t.error } : {}), ...(t.status ?? {}), visitors: t.status ? visitors : null }) + '\n')
        } else {
          const lines = t.events.map(describeEvent)
          if (t.error) lines.push(`오류: ${t.error}`)
          if (t.recordFailed) lines.push(`경고: ${t.recordFailed}. 방문자에게는 반영됐다`)
          if (t.did === 'changed') lines.push('쓰려는 사이에 상태가 바뀌어 이번에는 하지 않았다. 다음에 다시 본다')
          if (dryRun && t.did !== 'nothing' && !failed) lines.push('--dry-run: 아무것도 바꾸지 않았다')
          if (!lines.length) lines.push('할 일이 없다')
          io.stdout([...lines, visitors].join('\n') + '\n')
        }
        return failed ? 1 : 0
      }
      case 'watch': {
        if (rest.length > 1) return fail(2, '사용법: kkanari watch [id] [--interval 1m] [--timeout 1h]')
        const intervalMs = duration(flags.interval, '--interval', 60_000)
        const timeoutMs = duration(flags.timeout, '--timeout', 3_600_000)
        if (intervalMs === null || timeoutMs === null) return 2
        ctx = await createCtx()
        const now = await status(ctx)
        if (!now.ok) return fail(now.exitCode, now.message)
        const s = now.data
        if (s.kvs !== 'ok') return fail(1, 'KVS 값을 확인하지 못해 지켜볼 카나리를 정하지 못했다', visitorsLine(s))
        if (!s.canary || !s.live) return fail(3, '지켜볼 카나리가 없다. 먼저 시작한다: kkanari canary --watch', visitorsLine(s))
        if (rest[0] && rest[0] !== s.canary) return fail(3, `지금 나가는 것은 카나리 ${s.canary}다. ${rest[0]}가 아니다`, visitorsLine(s))
        return runWatch(ctx, s.canary, s.salt ?? undefined, intervalMs, timeoutMs)
      }
      case 'set': {
        if (rest.length < 1 || rest.length > 2) return fail(2, '사용법: kkanari set <비율> [id]')
        const n = number(rest[0], '비율')
        if (n === null) return 2
        if (ci && !rest[1]) return fail(2, 'CI에서는 어느 카나리인지 적어야 한다: kkanari set <비율> <id>')
        ctx = await createCtx()
        if (flags.reason === true) return fail(2, '--reason에는 사유가 필요하다')
        const reason = typeof flags.reason === 'string' ? flags.reason : undefined
        // ID 없이 비율을 올리면, 그새 다른 카나리로 바뀌었어도 그것이 올라간다. 무엇을 얼마에서 얼마로 올리는지 보여 주고 확인받는다.
        // 내리는 것과 ID를 붙인 것은 묻지 않는다. 급할 때 치는 명령이고, 내리는 쪽은 어느 카나리든 안전하다
        if (!rest[1] && flags.yes !== true && !dryRun) {
          const read = await status(ctx)
          const seen = read.ok ? read.data : null
          if (seen && seen.kvs === 'ok' && seen.live && seen.canary !== null && n > seen.weight) {
            const what = `카나리 ${seen.canary}를 ${seen.weight}% → ${n}%로 올린다`
            const withId = `kkanari set ${rest[0]} ${seen.canary}${reason ? ` --reason ${JSON.stringify(reason)}` : ''}`
            if (!io.interactive) return fail(2, `${what}. 어느 카나리인지 적어야 올린다: ${withId}`, stillLine(seen))
            const yes = await (io.confirm ?? terminalConfirm)(`${what}. 맞는가?`)
            if (!yes) return fail(3, '올리지 않았다', stillLine(seen))
            // 묻는 사이에 카나리나 비율이 바뀌었으면 하지 않는다
            return finishMutation(ctx, await set(ctx, n, seen.canary, seen.weight, reason, seen.salt ?? undefined), () => null, (d) => !d.noop)
          }
        }
        const r = await set(ctx, n, rest[1], undefined, reason)
        return finishMutation(ctx, r, () => null, (d) => !d.noop)
      }
      case 'list': {
        if (rest.length) return fail(2, '사용법: kkanari list')
        ctx = await createCtx()
        const r = await list(ctx)
        if (!r.ok) return fail(r.exitCode, r.message)
        if (json) io.stdout(JSON.stringify({ ok: true, releases: r.data.rows, bytes: r.data.bytes, notes: r.notes }) + '\n')
        else io.stdout([...r.notes.map((n) => `참고: ${n}`), formatReleases(r.data.rows, r.data.bytes)].join('\n') + '\n')
        return 0
      }
      case 'prune': {
        if (rest.length) return fail(2, '사용법: kkanari prune [--yes] [--dry-run]')
        ctx = await createCtx()
        const unchanged = `방문자: 이 명령으로 바뀌지 않는다 (앱 ${ctx.config.app})`
        const plan = await prunePlan(ctx)
        if (!plan.ok) return fail(plan.exitCode, plan.message, unchanged)
        const drop = plan.data.filter((i) => i.keep === null)
        const shown = formatPrunePlan(plan.data, ctx.config.retention)
        if (drop.length && !dryRun && flags.yes !== true) {
          if (!io.interactive) return fail(2, `${shown}\n지우면 되돌릴 수 없다. 확인했으면 --yes를 붙인다: kkanari prune --yes`, unchanged)
          io.stderr(shown + '\n')
          const yes = await (io.confirm ?? terminalConfirm)(`이 ${drop.length}개를 지운다. 되돌릴 수 없다.`)
          if (!yes) return fail(3, '지우지 않았다', unchanged)
        }
        const r = await prune(ctx, plan.data)
        if (!r.ok) return fail(r.exitCode, r.message, unchanged)
        const d = r.data
        const failed = d.failed.length > 0
        if (json) {
          io.stdout(JSON.stringify({ ok: !failed, dryRun, deleted: d.deleted, wouldDelete: dryRun ? drop.map((i) => i.id) : [], files: d.files, bytes: d.bytes, failed: d.failed, items: d.items.map((i) => ({ id: i.id, keep: i.keep })), notes: r.notes }) + '\n')
          return failed ? 1 : 0
        }
        const lines = [shown, ...r.notes.map((n) => `참고: ${n}`)]
        if (dryRun && drop.length) lines.push('--dry-run: 지우지 않았다')
        if (d.deleted.length) lines.push(`지웠다: 릴리스 ${d.deleted.length}개, 파일 ${d.files}개, ${bytes(d.bytes)}`)
        for (const f of d.failed) lines.push(`지우지 못했다: ${f.id} (${f.error}). 다시 실행하면 이어서 지운다`)
        // 지우는 권한은 따로 있다. 배포 역할과 조작 역할에는 없다
        if (d.failed.some((f) => /AccessDenied|not authorized/i.test(f.error))) lines.push('지우는 권한이 없다. Terraform 모듈의 출력 prune_policy_json을 control_policy_json과 함께 이 역할에 붙인다 (지우기만 따로 허용하는 정책이다)')
        lines.push(unchanged)
        io.stdout(lines.join('\n') + '\n')
        return failed ? 1 : 0
      }
      case 'segment': {
        const usage = '사용법: kkanari segment on|off <대상> [id]'
        if (rest.length < 2 || rest.length > 3 || (rest[0] !== 'on' && rest[0] !== 'off')) return fail(2, usage)
        if (ci && !rest[2]) return fail(2, `CI에서는 어느 카나리인지 적어야 한다: kkanari segment ${rest[0]} ${rest[1]} <id>`)
        if (flags.reason === true) return fail(2, '--reason에는 사유가 필요하다')
        ctx = await createCtx()
        const r = await segment(ctx, rest[1] as string, rest[0] === 'on', { ...(rest[2] ? { id: rest[2] } : {}), ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}) })
        return finishMutation(ctx, r, () => null, (d) => !d.noop)
      }
      case 'fix':
      case 'unfix': {
        const fixing = command === 'fix'
        if (rest.length !== (fixing ? 2 : 1)) return fail(2, fixing ? '사용법: kkanari fix <대상> <릴리스>' : '사용법: kkanari unfix <대상>')
        const opts = typeof flags.reason === 'string' ? { reason: flags.reason } : {}
        ctx = await createCtx()
        const r = fixing ? await fix(ctx, rest[0] as string, rest[1] as string, opts) : await unfix(ctx, rest[0] as string, opts)
        return finishMutation(ctx, r, () => null, (d) => !d.noop)
      }
      case 'preview': {
        const usage = '사용법: kkanari preview add <올라간 릴리스> | kkanari preview rm <릴리스>\n새로 빌드해 미리 보기로 올리려면: kkanari canary --preview'
        if (rest.length !== 2 || (rest[0] !== 'add' && rest[0] !== 'rm')) return fail(2, usage)
        const opts = typeof flags.reason === 'string' ? { reason: flags.reason } : {}
        const id = rest[1] as string
        ctx = await createCtx()
        const r = rest[0] === 'add' ? await previewAdd(ctx, id, opts) : await previewRemove(ctx, id, opts)
        const c = ctx
        return finishMutation(ctx, r, (d) => (rest[0] === 'add' && !d.noop ? previewHint(c, id) : null), (d) => !d.noop)
      }
      case 'rollback': {
        if (rest.length > 1) return fail(2, '사용법: kkanari rollback [id] [--reason <사유>]')
        ctx = await createCtx()
        const r = await rollback(ctx, {
          ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
          ...(rest[0] ? { id: rest[0] } : {}),
          force: flags.force === true,
        })
        return finishMutation(ctx, r, () => null, (d) => !d.noop)
      }
      case 'finish': {
        if (rest.length > 1) return fail(2, '사용법: kkanari finish [id] [--force]')
        if (ci && !rest[0]) return fail(2, 'CI에서는 어느 카나리인지 적어야 한다: kkanari finish <id>')
        ctx = await createCtx()
        // 끝내면 이 기능은 사내 배포에 들어 있는 만큼만 방문자에게 남는다. 사람이 확인해야 하는 것은 그것 하나다
        // 질문에 적은 카나리와 비율. 답하는 사이에 달라졌으면 끝내지 않는다
        let sawFinish: { id?: string; from?: number; salt?: string } = {}
        if (flags.force !== true && flags.yes !== true && !dryRun) {
          // 어차피 거절될 것(사내 배포가 없었다, 카나리가 없다, 다른 카나리다)이면 묻기 전에 그 이유를 말한다.
          // 먼저 물으면 "--yes를 붙인다"는 안내대로 쳤을 때 또 거절된다
          const pre = await finish({ ...ctx, dryRun: true }, { ...(rest[0] ? { id: rest[0] } : {}), ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}) })
          // 끝낼 카나리가 없으면 물을 것도 없다
          if (!pre.ok || !pre.data.would) return finishMutation(ctx, pre, () => null, () => false)
          const seen = pre.data.status
          sawFinish = { id: seen.canary ?? undefined, from: seen.weight, ...(seen.salt ? { salt: seen.salt } : {}) }
          const question = `카나리 ${seen.canary}(${seen.weight}%)를 끝낸다. 방금 사내 배포에 이 카나리의 기능이 들어 있는가? 들어 있지 않으면 끝낸 순간 방문자에게서 사라진다.`
          if (!io.interactive) {
            return fail(2, `${question}\n확인했으면 --yes를 붙인다: kkanari finish${rest[0] ? ` ${rest[0]}` : ''} --yes`, `방문자: 이 명령으로 바뀐 것이 없다 (앱 ${ctx.config.app})`)
          }
          const yes = await (io.confirm ?? terminalConfirm)(question)
          if (!yes) return fail(3, '끝내지 않았다', `방문자: 이 명령으로 바뀐 것이 없다 (앱 ${ctx.config.app})`)
        }
        const r = await finish(ctx, {
          ...(rest[0] ? { id: rest[0] } : {}),
          ...sawFinish,
          force: flags.force === true,
          ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
        })
        return finishMutation(ctx, r, () => null, (d) => !d.noop)
      }
      default:
        return fail(2, `모르는 명령이다: ${command}\n\`kkanari --help\`로 목록을 본다`)
    }
  } catch (e) {
    if (e instanceof ConfigLoadError) return fail(2, e.message)
    const app = ctx ? ctx.config.app : config ? config.app : null
    // status도 마지막 줄을 낸다. 급할 때 읽는 줄이 실패했을 때만 없으면 안 된다
    const mutating = command !== 'history' && command !== 'doctor' && command !== 'ui' && command !== 'list'
    // 로그인이 없다, 만료됐다, 권한이 없다. 할 일을 함께 적는다
    const aws = awsExplained(explainAwsError(e))
    const lines = [`${(e as Error).message || String(e)}`, ...awsHelp(e, command).map((l) => `  ${l}`)]
    // KVS에 쓰기를 보낸 적이 없으면 바뀐 것이 없는 것이 분명하다
    const untouched = aws !== null && (ctx?.store.writes ?? 0) === 0
    if (aws && untouched) {
      // 급한 사람이 껐다고 착각하면 안 된다
      if (command === 'rollback') lines.push('롤백하지 못했다. 카나리가 아직 나가고 있을 수 있다. 아래 "방문자" 줄이 지금 상태다')
      else if (command === 'canary') lines.push('카나리를 시작하지 못했다. 방문자에게 나간 것은 없다. 올린 파일이 있으면 그대로 두고, 위의 문제를 고친 뒤 같은 명령을 다시 친다')
      else if (mutating && command !== 'status' && command !== 'watch') lines.push('아무것도 바꾸지 않았다')
    }
    // 도중에 실패했다. 썼는지 알 수 없으면 "바뀌지 않았다"고 말하지 않는다
    const last = untouched ? BLOCKED_VISITORS : UNKNOWN_VISITORS
    return fail(1, lines.join('\n'), mutating ? `${last}${app ? ` (앱 ${app})` : ''}` : undefined, aws ? { aws: { problem: aws.problem, ...(aws.who ? { who: aws.who } : {}), ...(aws.action ? { action: aws.action } : {}), original: aws.original } } : {})
  }
}
