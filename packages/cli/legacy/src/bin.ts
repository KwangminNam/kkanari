#!/usr/bin/env node
import { BOOLEAN_FLAGS, checkFlags } from './flags.js'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { createAwsContext, notifyChannels } from './aws/context.js'
import { startUi } from './ui/server.js'
import { notifyProblems, reportNotifyProblem } from './providers/notify.js'
import { attach, detach } from './commands/attach.js'
import type { CommandResult, Ctx } from './commands/context.js'
import { IF_BUSY, deploy, type IfBusy } from './commands/deploy.js'
import { doctor } from './commands/doctor.js'
import type { CliEnv, ExtraCommand, Prompt } from './commands/extra.js'
import { init } from './commands/init.js'
import { link } from './commands/link.js'
import { list, prune } from './commands/releases.js'
import { runAction } from './commands/run.js'
import { simulate } from './commands/simulate.js'
import { status, tick, watch } from './commands/tick.js'
import { parseDuration, type ResolvedConfig } from './core/config.js'
import type { Action } from './core/state.js'
import { formatList, formatStatus } from './format.js'
import { ConfigLoadError, findConfigPath, loadConfig } from './load-config.js'

const HELP = `kkanari — 정적 프론트엔드 카나리 배포

사용법: kkanari <명령> [옵션]

배포
  deploy [--weight <n>] [--release <id>] [--skip-build] [--replace] [--preview] [--watch] [--first]
         [--if-busy skip|preview|replace|fail]   다른 canary가 진행 중일 때 (기본 fail)
                      빌드 → 업로드 → 카나리 시작
  status              현재 상태
  set <percent>       비율 직접 지정 (자동 진행은 멈춘다)
  approve             승인 대기 중인 단계 진행
  promote [id]        canary(또는 지정한 릴리스)를 stable로
  rollback [--reason <사유>]   canary 중단, 모두 stable로
  revert [--reason <사유>]     stable을 직전 stable로 되돌린다 (promote 뒤에 문제를 발견했을 때)
  pause / resume      자동 진행 멈춤 / 재개
  segment on|off <대상>        진행 중인 canary에 대상(설정의 segments)을 켜거나 끈다
  fix <대상> <릴리스> / unfix <대상>   대상을 특정 릴리스에 고정 / 해제 (카나리와 상관없이 유지)

자동 진행
  tick                스케줄러용. 지표를 보고 한 단계 진행하거나 롤백
  watch [--interval 1m] [--timeout 5h] [--through-approval]
                      카나리가 끝날 때까지 tick을 반복

릴리스
  list                보관 중인 릴리스
  prune               오래된 릴리스 폴더 삭제
  preview rm <id>     미리 보기 허용 해제

인프라
  init                새 프로젝트용 설정 파일·워크플로·CloudFormation 템플릿 생성
  link                기존 리소스를 찾아 설정 파일의 provider를 채운다
  attach / detach     IaC 없는 기존 배포에 엣지 함수를 연결 / 해제
  doctor              설정·권한·인프라 점검 (--preflight, --live <url>, --fix)
  notify --test       설정된 알림 채널마다 시험 메시지를 보낸다 (AWS 불필요)
  ui [--port <n>]     상태를 보고 조작하는 화면을 이 컴퓨터(127.0.0.1)에서만 연다
  simulate <경로>     주소 하나가 어느 릴리스로 가는지 계산

공통 옵션
  --config <path>     설정 파일 (기본 ./kkanari.config.ts)
  --json              결과를 JSON 한 줄로
  --yes               확인 질문 생략
  --dry-run           바꾸지 않고 할 일만 출력

종료 코드  0 성공 · 1 오류 · 2 설정·입력 오류 · 3 상태 충돌 · 4 동시 수정 충돌 · 5 guard 실패로 롤백됨
           6 완료했지만 알림을 보내지 못했다 (CI에서만. 로컬에서는 경고만 한다)
`

const EXTRA: Record<string, ExtraCommand> = { init, link, attach, detach, doctor, simulate }
/** 지표 공급자가 필요한 명령 */
const NEEDS_METRICS = new Set(['status', 'tick', 'watch', 'ui'])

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

async function main(argv: string[]): Promise<number> {
  const { flags, positionals } = parseFlags(argv)
  const [command, ...rest] = positionals
  const json = flags.json === true
  const cwd = process.cwd()

  if (!command || flags.help || command === 'help') {
    process.stdout.write(HELP)
    return command || flags.help ? 0 : 2
  }

  // 옵션 오타는 실행하기 전에 막는다. `--dryrun`을 무시하고 실제로 바꾸면 안 된다
  const flagProblem = checkFlags(command, flags)
  if (flagProblem) {
    if (json) process.stdout.write(JSON.stringify({ ok: false, exitCode: 2, message: flagProblem }) + '\n')
    else process.stderr.write(`오류: ${flagProblem}\n`)
    return 2
  }

  const out = (text: string) => {
    if (!json) process.stdout.write(text + '\n')
  }
  const result = (data: unknown) => {
    if (json) process.stdout.write(JSON.stringify(data) + '\n')
  }
  const log = {
    info: (m: string) => process.stderr.write(m + '\n'),
    warn: (m: string) => process.stderr.write(`경고: ${m}\n`),
  }
  const fail = (exitCode: number, message: string): number => {
    if (json) result({ ok: false, exitCode, message })
    else process.stderr.write(`오류: ${message}\n`)
    return exitCode
  }

  let cachedPath: string | undefined
  let cachedConfig: ResolvedConfig | undefined
  const configPath = () => (cachedPath ??= findConfigPath(cwd, typeof flags.config === 'string' ? flags.config : undefined))
  const getConfig = async () => (cachedConfig ??= await loadConfig(configPath()))
  const createCtx = async (): Promise<Ctx> =>
    createAwsContext(await getConfig(), {
      configPath: configPath(),
      log,
      dryRun: flags['dry-run'] === true,
      // deploy --watch도 이어서 tick을 돌린다
      needMetrics: NEEDS_METRICS.has(command) || flags.watch === true,
    })

  /** 결과를 출력하고 종료 코드를 돌려준다 */
  const finish = <T>(r: CommandResult<T>, render: (data: T) => string, toJson: (data: T) => unknown = (d) => d): number => {
    if (!r.ok) return fail(r.exitCode, r.message)
    const notifyFailed = [...notifyProblems()]
    if (json) result({ ok: true, ...(toJson(r.data) as object), notes: r.notes, ...(notifyFailed.length ? { notifyFailed } : {}) })
    else {
      out(render(r.data))
      for (const note of r.notes) out(`참고: ${note}`)
    }
    return 0
  }

  const number = (value: unknown, name: string): number | null => {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
    if (!Number.isFinite(n)) {
      fail(2, `${name}은 숫자여야 한다`)
      return null
    }
    return n
  }
  const duration = (value: unknown, fallback: number, name: string): number | null => {
    if (value === undefined) return fallback
    const ms = parseDuration(value)
    if (ms === null) fail(2, `${name}은 '30s', '5m', '2h' 같은 형식이어야 한다`)
    return ms
  }

  try {
    const extra = EXTRA[command]
    if (extra) {
      const env: CliEnv = {
        cwd,
        positionals: rest,
        flags,
        json,
        yes: flags.yes === true,
        dryRun: flags['dry-run'] === true,
        configPath,
        loadConfig: getConfig,
        createCtx,
        out,
        result,
        confirm: async (question) => {
          if (flags.yes === true) return true
          if (!process.stdin.isTTY) return false
          const rl = createInterface({ input: process.stdin, output: process.stderr })
          try {
            return /^(y|yes|예|네)$/i.test((await rl.question(`${question} [y/N] `)).trim())
          } finally {
            rl.close()
          }
        },
      }
      const terminal = process.stdin.isTTY && process.stderr.isTTY && flags.yes !== true && !json ? terminalPrompt() : null
      if (terminal) env.prompt = terminal.prompt
      try {
        return await extra(env)
      } finally {
        terminal?.close()
      }
    }

    const action = (a: Action) => async () => finish(await runAction(await createCtx(), a), (d) => formatStatus(d.status), (d) => d.status)

    const commands: Record<string, () => Promise<number>> = {
      deploy: async () => {
        let weight: number | undefined
        if (flags.weight !== undefined) {
          const n = number(flags.weight, '--weight')
          if (n === null) return 2
          weight = n
        }
        const ifBusy = flags['if-busy']
        if (ifBusy !== undefined && !(IF_BUSY as unknown[]).includes(ifBusy)) return fail(2, `--if-busy는 ${IF_BUSY.join(', ')} 중 하나여야 한다`)
        const ctx = await createCtx()
        const r = await deploy(ctx, {
          ...(ifBusy !== undefined ? { ifBusy: ifBusy as IfBusy } : {}),
          cwd: dirname(configPath()),
          ...(weight !== undefined ? { weight } : {}),
          ...(typeof flags.release === 'string' ? { release: flags.release } : {}),
          skipBuild: flags['skip-build'] === true,
          replace: flags.replace === true,
          first: flags.first === true,
          preview: flags.preview === true,
        })
        const code = finish(
          r,
          (d) => (d.busySkipped ? `건너뜀: canary ${d.busySkipped}가 진행 중이다\n` : `릴리스 ${d.release}  올림 ${d.uploaded} / 건너뜀 ${d.skipped}\n`) + formatStatus(d.status),
          (d) => ({ release: d.release, uploaded: d.uploaded, skipped: d.skipped, ...(d.busySkipped ? { busySkipped: d.busySkipped } : {}), ...d.status }),
        )
        if (code !== 0 || flags.watch !== true || !r.ok || r.data.busySkipped || !r.data.status.canary) return code
        return commands.watch!()
      },
      status: async () => finish(await status(await createCtx()), formatStatus),
      set: async () => {
        const n = number(rest[0], '비율')
        if (n === null) return 2
        return action({ type: 'set', weight: n })()
      },
      approve: action({ type: 'approve' }),
      promote: async () =>
        finish(
          await runAction(await createCtx(), { type: 'promote', ...(rest[0] ? { release: rest[0] } : {}) }),
          (d) => formatStatus(d.status),
          (d) => d.status,
        ),
      rollback: action({ type: 'rollback', reason: typeof flags.reason === 'string' ? flags.reason : '수동 롤백' }),
      revert: action({ type: 'revert', ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}) }),
      pause: action({ type: 'pause', ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}) }),
      resume: action({ type: 'resume' }),
      segment: async () => {
        const on = rest[0] === 'on' ? true : rest[0] === 'off' ? false : null
        if (on === null || !rest[1]) return fail(2, '사용법: kkanari segment on|off <대상>')
        return action({ type: 'segment', name: rest[1], on })()
      },
      fix: async () => {
        if (!rest[0] || !rest[1]) return fail(2, '사용법: kkanari fix <대상> <릴리스>')
        return action({ type: 'fix', segment: rest[0], release: rest[1] })()
      },
      unfix: async () => {
        if (!rest[0]) return fail(2, '사용법: kkanari unfix <대상>')
        return action({ type: 'unfix', segment: rest[0] })()
      },
      preview: async () => {
        if (rest[0] !== 'rm' || !rest[1]) return fail(2, '사용법: kkanari preview rm <id>  (추가는 kkanari deploy --preview)')
        return action({ type: 'preview-remove', release: rest[1] })()
      },
      tick: async () => {
        const ctx = await createCtx()
        const r = await tick(ctx)
        // --if-busy=skip으로 건너뛴 머지가 있었다면, 롤아웃이 끝난 지금 최신 커밋이 아직 안 나갔을 수 있다
        if (r.ok && r.data.did === 'promoted' && r.data.status.stable) {
          const head = await gitShortHead(dirname(configPath()))
          if (head && head !== r.data.status.stable && !(await ctx.storage.getMeta(head))) {
            r.notes.push(`최신 커밋 ${head}는 아직 배포되지 않았다. kkanari deploy로 내보낸다`)
            try {
              await ctx.notifier.send({ type: 'undeployed-commit', commit: head, stable: r.data.status.stable }, { app: ctx.config.app, actor: ctx.actor })
            } catch (e) {
              reportNotifyProblem(`undeployed-commit 알림을 보내지 못했다: ${(e as Error).message}`)
            }
          }
        }
        return finish(
          r,
          (d) => `${d.did === 'none' ? '변화 없음' : d.did}: ${d.reason}\n${formatStatus(d.status)}`,
          (d) => ({ did: d.did, reason: d.reason, ...d.status }),
        )
      },
      ui: async () => {
        // 기본은 비어 있는 임의 포트. 3000 같은 흔한 포트는 다른 개발 서버와 부딪힌다
        const port = flags.port === undefined ? 0 : Number(flags.port)
        if (!Number.isInteger(port) || port < 0 || port > 65535) return fail(2, '--port는 0~65535 사이의 정수여야 한다')
        const ui = await startUi(await createCtx(), { port })
        out(`kkanari ui  ${ui.url}`)
        out('이 주소에만 토큰이 들어 있다. 다른 사람에게 보내지 않는다. 끄려면 Ctrl+C')
        await new Promise<void>((done) => {
          const stop = () => void ui.close().then(done)
          process.once('SIGINT', stop)
          process.once('SIGTERM', stop)
        })
        return 0
      },
      notify: async () => {
        if (flags.test !== true) return fail(2, '사용법: kkanari notify --test')
        const channels = notifyChannels(await getConfig())
        if (!channels.length) return fail(2, '설정 파일에 notify가 없다. notify.slack이나 notify.webhook을 넣은 뒤 다시 실행한다')
        const app = (await getConfig()).app
        const results: { channel: string; ok: boolean; message: string }[] = []
        for (const ch of channels) {
          if (!ch.notifier) {
            results.push({ channel: ch.name, ok: false, message: `환경변수 ${ch.envName}가 없다` })
            continue
          }
          try {
            await ch.notifier.send({ type: 'test' }, { app, actor: 'kkanari notify --test' })
            results.push({ channel: ch.name, ok: true, message: '보냈다. 채널에 도착했는지 확인한다' })
          } catch (e) {
            results.push({ channel: ch.name, ok: false, message: (e as Error).message })
          }
        }
        const allOk = results.every((x) => x.ok)
        if (json) result({ ok: allOk, results })
        else for (const x of results) out(`${x.ok ? '✓' : '✗'} ${x.channel}  ${x.message}`)
        return allOk ? 0 : 1
      },
      watch: async () => {
        const intervalMs = duration(flags.interval, 60_000, '--interval')
        const timeoutMs = duration(flags.timeout, 5 * 3_600_000, '--timeout')
        if (intervalMs === null || timeoutMs === null) return 2
        return finish(
          await watch(await createCtx(), { intervalMs, timeoutMs, throughApproval: flags['through-approval'] === true }),
          (d) => formatStatus(d.status),
          (d) => ({ did: d.did, reason: d.reason, ...d.status }),
        )
      },
      list: async () => finish(await list(await createCtx()), formatList, (rows) => ({ releases: rows })),
      prune: async () =>
        finish(
          await prune(await createCtx()),
          (d) => (d.removed.length ? `삭제 ${d.removed.length}개: ${d.removed.join(', ')}` : '지울 릴리스가 없다') + `\n남김 ${d.kept.length}개`,
        ),
    }

    const run = commands[command]
    if (!run) return fail(2, `모르는 명령이다: ${command}\n\`kkanari --help\`로 목록을 본다`)
    return await run()
  } catch (e) {
    if (e instanceof ConfigLoadError) return fail(2, e.message)
    return fail(1, explain(e))
  }
}

/**
 * 터미널에서 묻는다. 출력은 stderr로 보내 stdout(결과)을 더럽히지 않는다.
 * 입력 리더는 하나만 만들어 끝까지 쓴다. 질문마다 새로 만들면 먼저 들어온 입력(붙여넣기 등)을 첫 리더가 가져가 버린다
 */
async function gitShortHead(cwd: string): Promise<string | null> {
  try {
    const { execFile } = await import('node:child_process')
    const out = await new Promise<string>((done, reject) =>
      execFile('git', ['rev-parse', '--short=7', 'HEAD'], { cwd }, (e, stdout) => (e ? reject(e) : done(stdout))),
    )
    return out.trim() || null
  } catch {
    return null
  }
}

function terminalPrompt(): { prompt: Prompt; close: () => void } {
  let rl: ReturnType<typeof createInterface> | null = null
  const lines: string[] = []
  const waiting: ((line: string) => void)[] = []
  const reader = () => {
    if (!rl) {
      rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false })
      rl.on('line', (line) => {
        const next = waiting.shift()
        if (next) next(line)
        else lines.push(line)
      })
      rl.on('close', () => {
        for (const next of waiting.splice(0)) next('')
      })
    }
    return rl
  }
  const ask = (question: string): Promise<string> => {
    reader()
    process.stderr.write(question)
    const ready = lines.shift()
    if (ready !== undefined) return Promise.resolve(ready.trim())
    return new Promise((done) => waiting.push((line) => done(line.trim())))
  }
  const prompt: Prompt = {
    async choose(question, options, fallback) {
      process.stderr.write(`\n${question}\n`)
      options.forEach((o, i) => process.stderr.write(`  ${i + 1}) ${o.label}${o.value === fallback ? '  ← 기본값' : ''}\n`))
      for (let tries = 0; tries < 5; tries++) {
        const answer = await ask(`번호 [${options.findIndex((o) => o.value === fallback) + 1}]: `)
        if (answer === '') return fallback
        const byNumber = /^\d+$/.test(answer) ? options[Number(answer) - 1] : undefined
        const picked = byNumber ?? options.find((o) => o.value === answer)
        if (picked) return picked.value
        process.stderr.write(`1~${options.length} 중에서 고른다\n`)
      }
      return fallback
    },
    async ask(question, fallback) {
      const answer = await ask(`${question}${fallback ? ` [${fallback}]` : ''}: `)
      return answer === '' ? fallback : answer
    },
  }
  return { prompt, close: () => rl?.close() }
}

/** AWS 오류를 무엇이 부족한지 알 수 있는 말로 바꾼다. 스택은 KKANARI_DEBUG=1일 때만 */
function explain(e: unknown): string {
  const err = e as { name?: string; message?: string; stack?: string }
  if (process.env.KKANARI_DEBUG) return err.stack ?? String(e)
  const name = err.name ?? ''
  if (name === 'CredentialsProviderError' || /could not load credentials/i.test(err.message ?? '')) {
    return 'AWS 자격증명을 찾지 못했다. AWS_PROFILE을 지정하거나 CI에서 역할을 먼저 받는다 (aws-actions/configure-aws-credentials)'
  }
  if (name === 'AccessDenied' || name === 'AccessDeniedException' || /not authorized|access denied/i.test(err.message ?? '')) {
    return `AWS 권한이 부족하다: ${err.message}\n필요한 권한은 docs/operations.md의 IAM 절을 본다`
  }
  if (name === 'ExpiredToken' || name === 'ExpiredTokenException') return 'AWS 자격증명이 만료됐다. 다시 로그인한다'
  return `${name ? `${name}: ` : ''}${err.message ?? String(e)}  (자세히 보려면 KKANARI_DEBUG=1)`
}

main(process.argv.slice(2)).then(
  (code) => {
    const problems = notifyProblems()
    if (problems.length && process.argv[2] !== 'notify') {
      process.stderr.write(`\n알림 문제 ${problems.length}건 (명령 자체는 끝까지 실행했다)\n${problems.map((p) => `  - ${p}`).join('\n')}\n`)
      // CI에서는 작업을 실패로 표시해 알아채게 한다. 더 중요한 종료 코드(오류, 롤백)는 덮지 않는다
      if (code === 0 && process.env.CI) code = 6
    }
    process.exitCode = code
  },
  (e) => {
    process.stderr.write(`오류: ${explain(e)}\n`)
    process.exitCode = 1
  },
)
