import { rootAt, rootName } from '../core/config.js'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { isReleaseId } from '@kkanari/edge'
import { applyAction, canaryCommand, unknownPlan, type Action } from '../core/actions.js'
import { ReleaseExistsError, type ReleaseMeta } from '../ports/index.js'
import type { CommandResult, Ctx, Status } from './context.js'
import { collectFiles, verifyOutput } from './files.js'
import { buildStatus, runAction } from './run.js'

const exec = promisify(execFile)

export interface CanaryArgs {
  /** 시작 비율. 생략하면 설정의 첫 단계 비율(없으면 initialWeight) */
  weight?: number
  /** 이름 붙인 일정(설정의 rollout.plans). weight와 함께 쓸 수 없다 */
  plan?: string
  /** 카나리를 시작하지 않고 링크로만 볼 수 있게 올린다. 비율이 없다 */
  preview?: boolean
  /** **이미 다 올라간** 릴리스로 시작한다. 빌드하지 않는다. 없는 ID면 거절한다 */
  release?: string
  /** 새로 빌드해 올릴 릴리스의 ID. 생략하면 git 커밋 해시 */
  id?: string
  skipBuild?: boolean
  /** 진행 중인 카나리를 버리고 교체 */
  replace?: boolean
  /** 이력에 남길 사유 */
  reason?: string
  /** 설정 파일이 있는 폴더. outDir와 빌드 명령의 기준 */
  cwd: string
}

export interface CanaryResult {
  release: string
  uploaded: number
  skipped: number
  status: Status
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
 * 1. --id, build.releaseId가 있으면 그것
 * 2. git: 커밋 해시 7자리. 저장소 어디든 커밋하지 않은 변경이 있으면 그 변경의 지문을 붙인다(`<해시>-<6자리>`).
 *    같은 해시로 다른 내용을 올리면 거절되므로(릴리스는 불변이다), 고치고 바로 다시 해도 되게 한다.
 *    같은 변경 상태로 다시 실행하면 같은 ID가 나와 올린 파일을 건너뛴다.
 * 3. git이 없거나 커밋이 하나도 없으면: 시각 (`r20261220-213455`)
 */
export async function resolveReleaseId(
  ctx: Pick<Ctx, 'config' | 'clock'>,
  args: { id?: string; cwd: string },
): Promise<ReleaseIdChoice> {
  if (args.id !== undefined) return { id: args.id, note: null }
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

/**
 * 올라가 있는 릴리스가 올릴 때 그대로인지. 파일이 빠졌으면 그 설명, 온전하면 null.
 * 올릴 때 적어 둔 파일 수(`_release.json`)와 지금 버킷에 있는 파일 수를 비교한다.
 * 사이트 주소로 받아 보는 확인은 버킷에 **있는** 파일만 보므로, 지워진 파일은 이것이 잡는다
 */
export function missingFiles(release: string, meta: Pick<ReleaseMeta, 'files' | 'entry'>, present: { path: string; md5?: string | null }[]): string | null {
  if (present.length >= meta.files) {
    // 롤백은 그 릴리스의 첫 화면을 사내 배포의 것으로 덮어쓴다(빠른 롤백). 그런 릴리스를 다시 내보내면 카나리라고 하면서 사내 배포를 준다
    const entry = present.find((f) => f.path === 'index.html')
    if (meta.entry && entry && typeof entry.md5 === 'string' && entry.md5 !== meta.entry) {
      return `릴리스 ${release}는 첫 화면(index.html)이 올릴 때와 다르다. 롤백하면서 사내 배포의 것으로 덮어쓴 릴리스다. 이 릴리스는 쓸 수 없다. 새로 올린다`
    }
    return null
  }
  return `릴리스 ${release}는 올릴 때의 파일 ${meta.files}개 중 ${present.length}개만 있다. 버킷에서 파일이 지워졌다(사내 배포의 sync --delete 등). 이 릴리스는 쓸 수 없다. 새로 올린다`
}

/** 한 번에 받아 볼 파일 수. 화면이 처음 읽는 JS와 CSS는 대개 이 안에 든다 */
const PUBLIC_CHECK_MAX = 20

/**
 * 릴리스의 JS와 CSS를 사이트 주소로 받아 본다. 문제가 있으면 그 설명, 없으면 null.
 * SPA 오류 응답은 없는 파일에도 200과 index.html을 준다. 그래서 상태 코드만 보지 않고 내용을 본다:
 * 올린 것의 MD5를 알면 그것과 비교하고, 모르면(KMS 버킷) HTML이 온 것을 실패로 본다.
 */
export async function publicProblem(ctx: Pick<Ctx, 'config' | 'fetch'>, release: string, files: { path: string; md5: string | null }[]): Promise<string | null> {
  const { siteUrl, prefix } = ctx.config.provider
  const code = files.filter((f) => /\.(js|mjs|css)$/.test(f.path))
  const picked = (code.length ? code : files.filter((f) => !/\.html?$/i.test(f.path)).slice(0, 1)).slice(0, PUBLIC_CHECK_MAX)
  for (const file of picked) {
    const url = `${siteUrl}/${prefix}/${release}/${file.path}`
    try {
      const res = await ctx.fetch(url)
      if (res.status !== 200) return `${url}: 응답 ${res.status}`
      if (file.md5 !== null) {
        if (createHash('md5').update(res.body).digest('hex') !== file.md5) return `${url}: 올린 파일과 내용이 다르다. 오류 응답이 다른 파일을 대신 준 것일 수 있다`
      } else if (/^\s*<(!doctype|html)/i.test(res.body.subarray(0, 200).toString('utf8'))) {
        return `${url}: 파일 대신 HTML이 왔다. 오류 응답이 index.html을 대신 준 것일 수 있다`
      }
    } catch (e) {
      return `${url}: ${(e as Error).message}`
    }
  }
  return null
}

/**
 * 이 빌드에는 있는데 사내 배포(사이트 루트)에는 없는 파일. `public/`에 새로 넣은 파일이 이렇게 된다.
 * 코드가 `/new-banner.svg`처럼 루트 주소로 부르면 카나리 방문자에게만 깨진다. 루트는 사내 배포의 것이기 때문이다.
 * 막지는 않고 알리기만 한다. JS·CSS와 이름에 해시가 든 파일은 빌드 도구가 주소를 고쳐 주므로 보지 않는다.
 */
export async function onlyInCanary(ctx: Pick<Ctx, 'config' | 'fetch'>, files: { path: string }[]): Promise<string[]> {
  const { siteUrl } = ctx.config.provider
  if (!siteUrl) return []
  const plain = files.filter((f) => !/\.(html?|map|m?js|css)$/i.test(f.path) && !/[-.][A-Za-z0-9_]{8,}\.[A-Za-z0-9]+$/.test(f.path)).slice(0, PUBLIC_CHECK_MAX)
  const missing: string[] = []
  for (const file of plain) {
    try {
      const res = await ctx.fetch(`${siteUrl}/${file.path}`)
      const html = /^\s*<(!doctype|html)/i.test(res.body.subarray(0, 200).toString('utf8'))
      if (res.status !== 200 || html) missing.push(`/${file.path}`)
    } catch {
      // 확인하지 못했다. 알림일 뿐이라 넘어간다
      return missing
    }
  }
  return missing
}

/** AWS 자격 증명을 담거나 그것을 얻는 데 쓰는 환경변수. 빌드 명령에는 넘기지 않는다 */
const AWS_SECRET_ENV = /^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_SECURITY_TOKEN|AWS_WEB_IDENTITY_TOKEN_FILE|AWS_ROLE_ARN|AWS_CONTAINER_CREDENTIALS_(RELATIVE|FULL)_URI|AWS_CONTAINER_AUTHORIZATION_TOKEN(_FILE)?|ACTIONS_ID_TOKEN_REQUEST_(TOKEN|URL)|AWS_PROFILE|AWS_DEFAULT_PROFILE|AWS_SHARED_CREDENTIALS_FILE|AWS_CONFIG_FILE)$/

/**
 * 빌드에 넘길 환경변수. 빌드는 npm 패키지의 코드를 돌린다. 배포 권한을 그 코드가 읽을 수 있으면 안 된다.
 * 프로필 파일(~/.aws)까지 막지는 못한다. CI에서는 환경변수로 받은 자격 증명이 대상이다
 */
export function buildEnv(base: Record<string, string | undefined>, extra: Record<string, string>, passAwsCredentials: boolean): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [name, value] of Object.entries(base)) if (passAwsCredentials || !AWS_SECRET_ENV.test(name)) env[name] = value
  return { ...env, ...extra }
}

function runBuild(command: string, cwd: string, env: Record<string, string | undefined>): Promise<number> {
  return new Promise((done, reject) => {
    const child = spawn(command, { cwd, shell: true, stdio: 'inherit', env })
    child.on('error', reject)
    child.on('close', (code) => done(code ?? 1))
  })
}

/**
 * 카나리를 시작한다.
 * 순서: 지금 할 수 있는지 → 폴더의 주인 → 사내 배포가 있는지 → 빌드 → 업로드 → 공개 주소로 받아 보기 → 주인 기록 → KVS.
 * 방문자에게 영향이 가는 것은 맨 마지막 KVS 쓰기뿐이다. 그 전에 실패하면 아무것도 바뀌지 않는다.
 */
export async function canary(ctx: Ctx, args: CanaryArgs): Promise<CommandResult<CanaryResult>> {
  const { config } = ctx
  const prefix = config.provider.prefix
  if (args.release !== undefined && args.id !== undefined) {
    return { ok: false, exitCode: 2, message: '--release(이미 올라간 릴리스)와 --id(새로 올릴 릴리스의 이름)는 함께 쓸 수 없다' }
  }
  if (args.release !== undefined && !isReleaseId(args.release)) {
    return { ok: false, exitCode: 2, message: `릴리스 ID '${args.release}'는 쓸 수 없다 (영문 소문자·숫자·- 32자 이내)` }
  }

  if (args.preview && (args.weight !== undefined || args.plan !== undefined || args.replace)) {
    return { ok: false, exitCode: 2, message: '--preview는 --weight, --plan, --replace와 함께 쓸 수 없다. 미리 보기에는 비율이 없고, 나가고 있는 카나리를 바꾸지 않는다. 아무것도 바꾸지 않았다' }
  }
  // 일정 이름은 빌드도, AWS 호출도 하기 전에 본다
  if (args.plan !== undefined) {
    if (args.weight !== undefined) return { ok: false, exitCode: 2, message: '--plan과 --weight는 함께 쓸 수 없다. --weight는 일정 없이 비율을 직접 정하는 것이다. 아무것도 바꾸지 않았다' }
    const bad = unknownPlan(config, args.plan)
    if (bad) return { ok: false, exitCode: 2, message: `${bad}. 아무것도 바꾸지 않았다` }
  }
  // 안내는 처음 준 옵션을 그대로 싣는다. 빠뜨리면 안내대로 쳤을 때 다른 비율로 나가거나 교체가 거절된다
  const given = { plan: args.plan ?? null, weight: args.weight ?? null, replace: args.replace === true, preview: args.preview === true }
  const again = (release: string) => canaryCommand({ release, ...given })

  // 1. 명령을 친 순간의 상태. 여기서 본 카나리가 시작할 때 달라져 있으면 하지 않는다
  const before = await ctx.store.read()
  const seen = before.channel ? before.channel.canary : null

  // 2. 폴더의 주인
  const owner = await ctx.storage.getOwner()
  if (owner !== null && owner !== config.app) {
    return {
      ok: false,
      exitCode: 3,
      message: `버킷의 ${prefix}/ 폴더는 앱 '${owner}'이 쓰고 있다. 이 설정의 앱은 '${config.app}'이다. 아무것도 바꾸지 않았다.\n앱마다 provider.prefix를 다르게 준다`,
    }
  }

  // 3. 사내 배포. 카나리가 아닌 방문자는 버킷 루트를 본다
  const root = await ctx.storage.getRoot()
  if (!root) {
    return {
      ok: false,
      exitCode: 3,
      message: `${rootAt(config)}이 없다. 카나리가 아닌 방문자가 볼 사내 배포가 먼저 있어야 한다. 아무것도 바꾸지 않았다`,
    }
  }

  let release: string
  let uploaded = 0
  let skipped = 0
  /** 방문자가 받을 주소로 받아 볼 파일 */
  let published: { path: string; md5: string | null }[] = []
  if (args.release !== undefined) {
    release = args.release
    // 없는 ID를 주면 지금 폴더의 코드를 빌드해 내보내는 일이 없게 한다 (끝 글자가 빠진 ID 등)
    const meta = await ctx.storage.getMeta(release)
    if (!meta) {
      return {
        ok: false,
        exitCode: 3,
        message:
          `릴리스 ${release}가 없거나 업로드가 끝나지 않았다. 아무것도 바꾸지 않았다.\n` +
          `--release는 이미 올라간 릴리스만 받는다. 지금 코드를 새로 올리려면: ${canaryCommand({ id: release, ...given })}`,
      }
    }
    if (meta.app !== config.app) {
      return { ok: false, exitCode: 3, message: `릴리스 ${release}는 앱 '${meta.app}'이 올린 것이다. 아무것도 바꾸지 않았다` }
    }
    published = await ctx.storage.listFiles(release)
    const gone = missingFiles(release, meta, published)
    if (gone) return { ok: false, exitCode: 3, message: `${gone}: ${canaryCommand({ id: '<새 이름>', ...given })}. 아무것도 바꾸지 않았다`, ...(before.channelState === 'ok' ? { status: buildStatus(ctx, before) } : {}) }
  } else {
    const chosen = await resolveReleaseId(ctx, args)
    release = chosen.id
    if (chosen.note) ctx.log.info(chosen.note)
    if (!isReleaseId(release)) {
      return { ok: false, exitCode: 2, message: `릴리스 ID '${release}'는 쓸 수 없다. 영문 소문자·숫자·- 32자 이내, 첫 글자는 영문 소문자나 숫자` }
    }
  }

  // 빌드하기 전에 지금 시작할 수 있는 상태인지 먼저 본다
  const action: Action = args.preview
    ? { type: 'preview', release, on: true }
    : { type: 'canary', release, ...(args.weight !== undefined ? { weight: args.weight } : {}), ...(args.plan !== undefined ? { plan: args.plan } : {}), replace: args.replace === true, root, ...(args.reason ? { reason: args.reason } : {}) }
  const now = ctx.clock.now()
  const pre = applyAction(before, action, { config, now, actor: ctx.actor })
  if (!pre.ok) return { ok: false, exitCode: pre.code === 'invalid' ? 2 : pre.code === 'conflict' ? 3 : 1, message: pre.message, ...(before.channelState === 'ok' ? { status: buildStatus(ctx, before) } : {}) }

  if (args.release === undefined) {
    // 고정 주소 파일(SDK)은 남의 사이트에서 실행된다. 도메인이 없는 주소는 그 사이트의 주소가 되므로 전체 주소를 넘긴다
    const fullBase = config.routing.mode === 'files' && config.provider.siteUrl ? `${config.provider.siteUrl}/${prefix}/${release}/` : null
    const base = fullBase ?? `/${prefix}/${release}/`
    if (!args.skipBuild) {
      ctx.log.info(`빌드: ${config.build.command}  (KKANARI_BASE=${base})`)
      const code = await runBuild(config.build.command, args.cwd, buildEnv(process.env, { KKANARI_BASE: base, KKANARI_RELEASE: release }, config.build.passAwsCredentials))
      if (code !== 0) return { ok: false, exitCode: 1, message: `빌드가 실패했다 (종료 코드 ${code}). 아무것도 올리지 않았다` }
    }
    const outDir = resolve(args.cwd, config.build.outDir)
    let files
    try {
      files = await collectFiles(outDir, config.build.exclude)
    } catch (e) {
      return { ok: false, exitCode: 2, message: `빌드 결과 폴더 ${outDir}를 읽지 못했다: ${(e as Error).message}` }
    }
    const verified = await verifyOutput(outDir, files, release, prefix, config.routing.files, fullBase)
    if (!verified.ok) return { ok: false, exitCode: 2, message: verified.problems.join('\n') }

    const bytes = files.reduce((sum, f) => sum + f.size, 0)
    const meta: ReleaseMeta = {
      id: release,
      app: config.app,
      createdAt: now.toISOString(),
      actor: ctx.actor,
      files: files.length,
      bytes,
      digest: createHash('sha256').update(files.map((f) => `${f.path}:${f.md5}\n`).join('')).digest('hex'),
      ...(config.rollback.fast && files.some((f) => f.path === 'index.html') ? { entry: (files.find((f) => f.path === 'index.html') as { md5: string }).md5 } : {}),
    }
    const commit = await git(args.cwd, 'rev-parse', 'HEAD')
    const branch = await git(args.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
    if (commit) meta.commit = commit
    if (branch && branch !== 'HEAD') meta.branch = branch

    if (ctx.dryRun) {
      ctx.log.info(`--dry-run: 파일 ${files.length}개(${bytes}B)를 ${base}에 올릴 것이다`)
    } else {
      const existing = await ctx.storage.getMeta(release)
      if (existing && existing.app !== config.app) {
        return { ok: false, exitCode: 3, message: `릴리스 ${release}는 앱 '${existing.app}'이 이미 올린 이름이다. 아무것도 바꾸지 않았다` }
      }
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
          return { ok: false, exitCode: 3, message: `${e.message}. 릴리스는 바꿀 수 없다. 방문자는 바뀌지 않았다. 새 ID로 올린다: ${canaryCommand({ id: '<새 이름>', ...given })}` }
        }
        return {
          ok: false,
          exitCode: 1,
          message: `업로드가 중단됐다: ${(e as Error).message}. 방문자는 바뀌지 않았다. 같은 명령을 다시 실행하면 이어서 올린다`,
        }
      }
    }

    published = files.map((f) => ({ path: f.path, md5: f.md5 }))
  }

  // 방문자가 받을 주소로 실제로 받아 본다. 버킷 정책이나 배포 설정이 막고 있으면 카나리 방문자가 깨진 화면을 본다.
  // 이미 올라간 릴리스(--release)도 본다. 원인을 고치지 않고 안내된 명령만 다시 쳐도 그대로 나가면 안 된다
  if (!ctx.dryRun && config.provider.siteUrl) {
    const bad = await publicProblem(ctx, release, published)
    if (bad) {
      return {
        ok: false,
        exitCode: 3,
        message:
          `올린 파일을 사이트 주소로 받지 못했다 (${bad}). 방문자는 바뀌지 않았다.\n` +
          `배포의 오리진이 이 버킷인지, 사내 배포가 ${prefix}/ 폴더를 지우지 않는지 확인한다. 확인한 뒤: ${again(release)}`,
        ...(before.channelState === 'ok' ? { status: buildStatus(ctx, before) } : {}),
      }
    }
  }

  if (!ctx.dryRun && owner === null) {
    try {
      await ctx.storage.claimOwner(config.app)
    } catch (e) {
      return { ok: false, exitCode: 3, message: `버킷의 ${prefix}/ 폴더를 이 앱의 것으로 적지 못했다: ${(e as Error).message}. 방문자는 바뀌지 않았다` }
    }
  }

  // 교체(--replace)는 명령을 친 순간의 카나리를 교체하는 것이다. 그새 다른 카나리로 바뀌었으면 하지 않는다
  const result = await runAction(ctx, action, args.replace && seen ? { expect: seen } : {})
  if (!result.ok) {
    const resume = args.release === undefined ? `\n릴리스 ${release}는 올라가 있다. 상태를 본 뒤 이어 가려면: ${again(release)}` : ''
    return { ...result, message: result.message + resume }
  }
  const notes = [...result.notes]
  // 고정 주소 파일을 나누는 설치는 화면이 내 것이 아니다. 루트 주소로 부르는 파일을 볼 이유가 없다
  if (!ctx.dryRun && published.length && config.routing.mode !== 'files') {
    const only = await onlyInCanary(ctx, published)
    if (only.length) {
      const shown = only.slice(0, 5).join(', ') + (only.length > 5 ? ` 외 ${only.length - 5}개` : '')
      notes.push(`사내 배포에 없는 파일이 이 빌드에 있다: ${shown}. 코드에서 '${only[0]}'처럼 사이트 루트 주소로 부르면 카나리 방문자에게만 깨진다. import로 부르거나 빌드의 base를 앞에 붙인다`)
    }
  }
  return { ok: true, data: { release, uploaded, skipped, status: result.data.status }, notes, ...(result.recordFailed ? { recordFailed: result.recordFailed } : {}) }
}
