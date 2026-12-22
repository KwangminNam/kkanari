import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { isReleaseId } from '@kkanari/edge'
import { applyAction, reconcile } from '../core/state.js'
import { ReleaseExistsError, type ReleaseMeta } from '../ports/index.js'
import { buildStatus, type CommandResult, type Ctx, type Status } from './context.js'
import { collectFiles, verifyOutput } from './files.js'
import { runAction } from './run.js'

const exec = promisify(execFile)

export interface DeployArgs {
  /** 시작 비율. 생략하면 rollout.steps의 첫 단계 */
  weight?: number
  /** 릴리스 ID 직접 지정 */
  release?: string
  skipBuild?: boolean
  /** 진행 중인 canary를 버리고 교체 */
  replace?: boolean
  /** 올리기만 하고 트래픽은 주지 않는다. `?__canary=<id>`로만 볼 수 있다 */
  preview?: boolean
  /** KVS 상태가 없는데 이전 stable 흔적이 있어도 첫 배포로 진행한다 */
  first?: boolean
  /** 설정 파일이 있는 폴더. outDir와 빌드 명령의 기준 */
  cwd: string
  /**
   * 다른 canary가 진행 중일 때. 기본값 'fail'(종료 코드 3).
   * 'skip'은 올리지 않고 성공으로 끝낸다(머지마다 도는 CI용), 'preview'는 미리 보기로만 올린다, 'replace'는 --replace와 같다
   */
  ifBusy?: IfBusy
}

export type IfBusy = 'skip' | 'preview' | 'replace' | 'fail'
export const IF_BUSY: IfBusy[] = ['skip', 'preview', 'replace', 'fail']

export interface DeployResult {
  release: string
  uploaded: number
  skipped: number
  status: Status
  /** 다른 canary가 진행 중이라 --if-busy=skip으로 건너뛰었다 */
  busySkipped?: string
}

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    return (await exec('git', args, { cwd, maxBuffer: 256 * 1024 * 1024 })).stdout.trim() || undefined
  } catch {
    return undefined
  }
}

export interface ReleaseIdChoice {
  id: string
  /** 사람에게 알려 줄 것. 없으면 null */
  note: string | null
}

/**
 * 릴리스 ID를 정한다. 빌드 결과 안의 자산 주소에 ID가 들어가므로 **빌드 전에** 정해야 한다.
 *
 * 1. --release, build.releaseId가 있으면 그것
 * 2. git: 커밋 해시 7자리. 저장소 어디든 커밋하지 않은 변경이 있으면 그 변경의 지문을 붙인다(`<해시>-<6자리>`).
 *    같은 해시로 다른 내용을 올리면 거절되므로(릴리스는 불변이다), 고치고 바로 배포해도 되게 한다.
 *    같은 변경 상태로 다시 배포하면 같은 ID가 나와 올린 파일을 건너뛴다.
 * 3. git이 없거나 커밋이 하나도 없으면: 시각 (`r20261220-213455`)
 */
export async function resolveReleaseId(
  ctx: Pick<Ctx, 'config' | 'clock'>,
  args: Pick<DeployArgs, 'release' | 'cwd'>,
): Promise<ReleaseIdChoice> {
  if (args.release !== undefined) return { id: args.release, note: null }
  if (ctx.config.build.releaseId) return { id: String(await ctx.config.build.releaseId()), note: null }

  const head = await git(args.cwd, 'rev-parse', '--short=7', 'HEAD')
  if (!head) {
    const t = ctx.clock.now().toISOString()
    const id = `r${t.slice(0, 10).replace(/-/g, '')}-${t.slice(11, 19).replace(/:/g, '')}`
    return { id, note: `git 커밋이 없어 시각으로 릴리스 ID(${id})를 정했다` }
  }

  // 저장소 전체를 본다. 모노레포에서 앱이 쓰는 다른 패키지만 고쳐도 빌드 결과가 바뀐다.
  // 빌드 결과 폴더는 지난 빌드의 흔적이라 변경으로 치지 않는다 (경로는 설정 파일 폴더 기준)
  const scope = ['--', ':/', `:(exclude)${ctx.config.build.outDir}`]
  const status = await git(args.cwd, 'status', '--porcelain', ...scope)
  if (!status) return { id: head, note: null }

  const hash = createHash('sha256')
  hash.update((await git(args.cwd, 'diff', 'HEAD', '--binary', ...scope)) ?? '')
  const untracked = ((await git(args.cwd, 'ls-files', '--others', '--exclude-standard', '--full-name', '-z', ...scope)) ?? '')
    .split('\0')
    .filter(Boolean)
    .sort()
  const top = (await git(args.cwd, 'rev-parse', '--show-toplevel')) ?? args.cwd
  for (const file of untracked) {
    hash.update(`\0${file}\0`)
    try {
      hash.update(await readFile(resolve(top, file)))
    } catch {
      // 그새 지워졌다
    }
  }
  const id = `${head}-${hash.digest('hex').slice(0, 6)}`
  return { id, note: `커밋하지 않은 변경이 있어 릴리스 ID를 ${id}로 정했다 (커밋하면 ${head} 같은 해시만 쓴다)` }
}

function runBuild(command: string, cwd: string, env: Record<string, string>): Promise<number> {
  return new Promise((done, reject) => {
    const child = spawn(command, { cwd, shell: true, stdio: 'inherit', env: { ...process.env, ...env } })
    child.on('error', reject)
    child.on('close', (code) => done(code ?? 1))
  })
}

/** 빌드 → 검사 → 업로드 → 카나리 시작 */
export async function deploy(ctx: Ctx, args: DeployArgs): Promise<CommandResult<DeployResult>> {
  const { config } = ctx
  const chosen = await resolveReleaseId(ctx, args)
  const release = chosen.id
  if (chosen.note) ctx.log.info(chosen.note)
  if (!isReleaseId(release)) {
    return { ok: false, exitCode: 2, message: `릴리스 ID '${release}'는 쓸 수 없다. 영문 소문자·숫자·- 32자 이내, 첫 글자는 영문 소문자나 숫자` }
  }

  // 다른 canary가 진행 중이면 --if-busy에 따른다
  const [{ state: busyCheck }] = await Promise.all([ctx.store.read()])
  const busyWith = busyCheck?.canary && busyCheck.canary !== release && !args.replace && !args.preview ? busyCheck.canary : null
  if (busyWith && args.ifBusy === 'skip') {
    const stored = await ctx.storage.readRollout()
    const { rollout } = reconcile(busyCheck, stored.rollout, ctx.clock.now())
    const status = buildStatus(config, busyCheck, rollout, { mirror: await ctx.storage.getMirror(), guard: { status: 'skipped' }, drift: null })
    return {
      ok: true,
      data: { release, uploaded: 0, skipped: 0, status, busySkipped: busyWith },
      notes: [`canary ${busyWith}가 진행 중이라 ${release}는 올리지 않았다 (--if-busy=skip). 롤아웃이 끝난 뒤 다음 배포가 최신 커밋을 내보낸다`],
    }
  }
  if (busyWith && args.ifBusy === 'preview') args = { ...args, preview: true }
  if (busyWith && args.ifBusy === 'replace') args = { ...args, replace: true }

  // 빌드하기 전에 지금 배포할 수 있는 상태인지 먼저 본다
  const action = args.preview
    ? ({ type: 'preview-add', release } as const)
    : ({ type: 'deploy', release, ...(args.weight !== undefined ? { weight: args.weight } : {}), replace: args.replace === true } as const)
  const [{ state: channel }, stored] = await Promise.all([ctx.store.read(), ctx.storage.readRollout()])
  const now = ctx.clock.now()
  const pre = applyAction(channel, reconcile(channel, stored.rollout, now).rollout, action, { config, now, actor: ctx.actor })
  if (!pre.ok) return { ok: false, exitCode: pre.code === 'invalid' ? 2 : 3, message: pre.message }
  if (args.preview && !channel) return { ok: false, exitCode: 3, message: 'stable이 아직 없다. 첫 배포는 --preview 없이 한다' }
  if (!channel && !args.first) {
    // 상태가 지워졌거나 손상됐을 때 첫 배포로 처리하면 새 릴리스가 카나리 없이 모든 방문자에게 나간다
    const mirror = await ctx.storage.getMirror()
    if (mirror) {
      return {
        ok: false,
        exitCode: 3,
        message:
          `KVS에 상태가 없거나 읽을 수 없는데 stable 미러(${mirror})가 있다. 첫 배포가 아니다.\n` +
          `이대로 배포하면 ${release}가 카나리 없이 모든 방문자에게 나간다. 지금 방문자는 미러(${mirror})를 받고 있다.\n` +
          `  복구: kkanari promote ${mirror}  (그 뒤 다시 deploy)\n` +
          `  정말 첫 배포로 진행: kkanari deploy --first`,
      }
    }
  }

  const base = `/${config.provider.prefix}/${release}/`
  if (!args.skipBuild) {
    ctx.log.info(`빌드: ${config.build.command}  (KKANARI_BASE=${base})`)
    const code = await runBuild(config.build.command, args.cwd, { KKANARI_BASE: base, KKANARI_RELEASE: release })
    if (code !== 0) return { ok: false, exitCode: 1, message: `빌드가 실패했다 (종료 코드 ${code}). 아무것도 올리지 않았다` }
  }

  const outDir = resolve(args.cwd, config.build.outDir)
  let files
  try {
    files = await collectFiles(outDir, config.build.exclude)
  } catch (e) {
    return { ok: false, exitCode: 2, message: `빌드 결과 폴더 ${outDir}를 읽지 못했다: ${(e as Error).message}` }
  }
  const verified = await verifyOutput(outDir, files, release, config.provider.prefix)
  if (!verified.ok) return { ok: false, exitCode: 2, message: verified.problems.join('\n') }

  const bytes = files.reduce((sum, f) => sum + f.size, 0)
  const meta: ReleaseMeta = {
    id: release,
    createdAt: now.toISOString(),
    actor: ctx.actor,
    files: files.length,
    bytes,
    digest: createHash('sha256').update(files.map((f) => `${f.path}:${f.md5}\n`).join('')).digest('hex'),
  }
  const commit = await git(args.cwd, 'rev-parse', 'HEAD')
  const branch = await git(args.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (commit) meta.commit = commit
  if (branch && branch !== 'HEAD') meta.branch = branch

  if (ctx.dryRun) {
    ctx.log.info(`--dry-run: 파일 ${files.length}개(${bytes}B)를 ${base}에 올릴 것이다`)
  }

  let uploaded = 0
  let skipped = 0
  if (!ctx.dryRun) {
    try {
      let last = 0
      const res = await ctx.storage.upload(release, files, meta, {
        onProgress: (done, total) => {
          const pct = Math.floor((done / total) * 10)
          if (pct > last) {
            last = pct
            ctx.log.info(`업로드 ${done}/${total}`)
          }
        },
      })
      uploaded = res.uploaded
      skipped = res.skipped
    } catch (e) {
      if (e instanceof ReleaseExistsError) {
        return { ok: false, exitCode: 3, message: `${e.message}. 릴리스는 바꿀 수 없다. 새 ID로 배포한다` }
      }
      return {
        ok: false,
        exitCode: 1,
        message: `업로드가 중단됐다: ${(e as Error).message}. 트래픽은 바뀌지 않았다. 다시 실행하면 이어서 올린다`,
      }
    }
  }

  // dry-run에서는 릴리스가 실제로 없으니 존재 확인을 건너뛰도록 미리 계산한 결과를 쓴다
  if (ctx.dryRun) {
    const storage: Ctx['storage'] = Object.create(ctx.storage)
    storage.getMeta = async (id) => (id === release ? meta : ctx.storage.getMeta(id))
    const dry = await runAction({ ...ctx, storage }, action)
    if (!dry.ok) return dry
    return { ok: true, data: { release, uploaded, skipped, status: dry.data.status }, notes: dry.notes }
  }

  const result = await runAction(ctx, action)
  if (!result.ok) {
    return { ...result, message: `${result.message}\n릴리스 ${release}는 올라가 있다. 상태를 정리한 뒤 \`kkanari deploy --release ${release} --skip-build\`로 이어 간다` }
  }
  return { ok: true, data: { release, uploaded, skipped, status: result.data.status }, notes: result.notes }
}
