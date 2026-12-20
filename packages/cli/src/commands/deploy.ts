import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { isReleaseId } from '@kkanari/edge'
import { applyAction, reconcile } from '../core/state.js'
import { ReleaseExistsError, type ReleaseMeta } from '../ports/index.js'
import type { CommandResult, Ctx, Status } from './context.js'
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
  /** 설정 파일이 있는 폴더. outDir와 빌드 명령의 기준 */
  cwd: string
}

export interface DeployResult {
  release: string
  uploaded: number
  skipped: number
  status: Status
}

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    return (await exec('git', args, { cwd })).stdout.trim() || undefined
  } catch {
    return undefined
  }
}

async function resolveReleaseId(ctx: Ctx, args: DeployArgs): Promise<string | null> {
  if (args.release) return args.release
  if (ctx.config.build.releaseId) return String(await ctx.config.build.releaseId())
  return (await git(args.cwd, 'rev-parse', '--short=7', 'HEAD')) ?? null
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
  const release = await resolveReleaseId(ctx, args)
  if (!release) {
    return { ok: false, exitCode: 2, message: '릴리스 ID를 정하지 못했다. git 저장소가 아니면 --release <id>를 준다' }
  }
  if (!isReleaseId(release)) {
    return { ok: false, exitCode: 2, message: `릴리스 ID '${release}'는 쓸 수 없다. 영문 소문자·숫자·- 32자 이내, 첫 글자는 영문 소문자나 숫자` }
  }

  // 빌드하기 전에 지금 배포할 수 있는 상태인지 먼저 본다
  const action = args.preview
    ? ({ type: 'preview-add', release } as const)
    : ({ type: 'deploy', release, ...(args.weight !== undefined ? { weight: args.weight } : {}), replace: args.replace === true } as const)
  const [{ state: channel }, stored] = await Promise.all([ctx.store.read(), ctx.storage.readRollout()])
  const now = ctx.clock.now()
  const pre = applyAction(channel, reconcile(channel, stored.rollout, now).rollout, action, { config, now, actor: ctx.actor })
  if (!pre.ok) return { ok: false, exitCode: pre.code === 'invalid' ? 2 : 3, message: pre.message }
  if (args.preview && !channel) return { ok: false, exitCode: 3, message: 'stable이 아직 없다. 첫 배포는 --preview 없이 한다' }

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
