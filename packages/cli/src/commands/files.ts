import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, posix, sep } from 'node:path'
import type { LocalFile } from '../ports/index.js'

/** `**`는 여러 구간, `*`는 한 구간 안에서 맞춘다. 슬래시가 없는 패턴은 파일 이름만 본다 */
export function globToRegExp(glob: string): RegExp {
  const pattern = glob.includes('/') ? glob.replace(/^\//, '') : `**/${glob}`
  const src = pattern
    .replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*')
  return new RegExp(`^${src}$`)
}

async function md5(path: string): Promise<string> {
  const hash = createHash('md5')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** 빌드 결과 폴더의 파일 목록. `_release.json`은 도구가 쓰는 이름이라 받지 않는다 */
export async function collectFiles(dir: string, exclude: string[] = []): Promise<LocalFile[]> {
  const skip = exclude.map(globToRegExp)
  const out: LocalFile[] = []
  const walk = async (abs: string, rel: string) => {
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      const childAbs = join(abs, entry.name)
      const childRel = rel ? posix.join(rel, entry.name) : entry.name
      if (entry.isDirectory()) {
        await walk(childAbs, childRel)
      } else if (entry.isFile()) {
        if (skip.some((re) => re.test(childRel))) continue
        out.push({ path: childRel, abs: childAbs, size: (await stat(childAbs)).size, md5: await md5(childAbs) })
      }
    }
  }
  await walk(dir, '')
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

const ASSET_ATTR_RE = /<(script|link|img|source|video|audio)\b[^>]*?\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi

/**
 * 업로드 전에 빌드 결과를 검사한다.
 * - index.html이 있는가
 * - HTML이 가리키는 스크립트·스타일이 이 릴리스의 폴더(/<prefix>/<id>/)를 가리키는가
 *   그렇지 않으면 열린 탭에서 버전이 섞이고 immutable 캐시가 어긋난다. 보통 빌드 플러그인을 빠뜨린 경우다.
 */
export async function verifyOutput(
  dir: string,
  files: LocalFile[],
  releaseId: string,
  prefix: string,
  /** mode 'files'에서 나누는 주소. 있으면 index.html 대신 이 파일들이 빌드 결과에 있어야 한다 */
  splitFiles: string[] = [],
): Promise<{ ok: true } | { ok: false; problems: string[] }> {
  const problems: string[] = []
  if (splitFiles.length) {
    // 방문자는 주소 그대로(/v1/payment.js) 받는다. 빌드 결과에도 같은 경로로 있어야 릴리스 폴더에서 찾을 수 있다
    for (const f of splitFiles) {
      if (!files.some((x) => x.path === f.slice(1))) {
        problems.push(`${dir}${sep}${f.slice(1)}이 없다. routing.files의 '${f}'는 빌드 결과 폴더에 같은 경로로 있어야 한다. build.outDir와 빌드의 출력 경로를 확인한다`)
      }
    }
    // 적지 않은 JS·CSS는 방문자가 버킷 맨 위에서 찾는다. 새 파일이면 거기 없어서 카나리 방문자에게만 깨진다.
    // 조각을 나눠 불러오는 SDK는 아직 지원하지 않는다 (불러올 주소를 카나리 폴더로 잡는 방법이 정해지기 전이다)
    const listed = new Set(splitFiles.map((f) => f.slice(1)))
    const extra = files.filter((f) => /\.(m?js|css)$/i.test(f.path) && !listed.has(f.path)).map((f) => f.path)
    if (extra.length) {
      const shown = extra.slice(0, 5).join(', ') + (extra.length > 5 ? ` 외 ${extra.length - 5}개` : '')
      problems.push(
        `routing.files에 적지 않은 JS·CSS가 빌드 결과에 있다: ${shown}. SDK가 이 파일을 불러오면 카나리 방문자에게만 깨진다(버킷 맨 위에는 새 파일이 없다). ` +
          '파일 하나로 묶어 빌드하거나, 함께 나눌 파일이면 routing.files에 적는다. 쓰지 않는 파일이면 build.exclude에 적는다',
      )
    }
  } else if (!files.some((f) => f.path === 'index.html')) {
    problems.push(`${dir}${sep}index.html이 없다. build.outDir가 맞는지 확인한다`)
  }
  if (files.some((f) => f.path === '_release.json')) {
    problems.push('_release.json은 도구가 쓰는 이름이다. 빌드 결과에서 뺀다')
  }
  const base = `/${prefix}/${releaseId}/`
  // 고정 주소 파일을 나눌 때는 HTML이 방문자에게 나가지 않는다. 자산 주소를 보지 않는다
  for (const file of splitFiles.length ? [] : files.filter((f) => /\.html?$/i.test(f.path))) {
    const html = await readFile(file.abs, 'utf8')
    const bad = new Set<string>()
    for (const m of html.matchAll(ASSET_ATTR_RE)) {
      const tag = (m[1] as string).toLowerCase()
      const url = (m[2] ?? m[3] ?? m[4] ?? '').trim()
      if (tag === 'link' && !/rel\s*=\s*["']?(stylesheet|modulepreload|preload)/i.test(m[0])) continue
      if (tag !== 'script' && tag !== 'link') continue
      if (!url || /^(https?:)?\/\//i.test(url) || /^(data|blob):/i.test(url)) continue
      if (!url.startsWith(base)) bad.add(url)
    }
    if (bad.size) {
      const sample = [...bad].slice(0, 3).join(', ')
      problems.push(
        `${file.path}: 자산 주소가 ${base}로 시작하지 않는다 (${sample}${bad.size > 3 ? ' 외' : ''}). ` +
          '빌드 플러그인(@kkanari/vite, @kkanari/next)을 넣었는지, KKANARI_BASE를 base로 쓰는지 확인한다',
      )
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true }
}
