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
  /** mode 'files'에서 빌드에 넘긴 전체 주소(`https://<사이트>/<prefix>/<id>/`). siteUrl이 없으면 null */
  fullBase: string | null = null,
): Promise<{ ok: true } | { ok: false; problems: string[] }> {
  const problems: string[] = []
  if (splitFiles.length) {
    // 방문자는 주소 그대로(/v1/payment.js) 받는다. 빌드 결과에도 같은 경로로 있어야 릴리스 폴더에서 찾을 수 있다
    for (const f of splitFiles) {
      if (!files.some((x) => x.path === f.slice(1))) {
        problems.push(`${dir}${sep}${f.slice(1)}이 없다. routing.files의 '${f}'는 빌드 결과 폴더에 같은 경로로 있어야 한다. build.outDir와 빌드의 출력 경로를 확인한다`)
      }
    }
    // 적지 않은 JS·CSS(조각)는 주소가 바뀌지 않는다. 적어 둔 파일이 그것을 카나리 폴더의 전체 주소로 불러야 한다.
    // 상대 주소(./chunk.js)나 도메인 없는 주소로 부르면 방문자는 버킷 맨 위나 남의 사이트에서 찾는다. 카나리 방문자에게만 깨진다.
    // 어떤 도구로 만들었는지는 보지 않는다. 빌드 결과에 그 주소가 글자로 들어 있는지만 본다 (모든 경우를 잡지는 못한다)
    const listed = new Set(splitFiles.map((f) => f.slice(1)))
    const extra = files.filter((f) => /\.(m?js|css)$/i.test(f.path) && !listed.has(f.path)).map((f) => f.path)
    {
      let pointed = false
      // 적어 둔 파일이 조각을 상대 주소로 부르는가. ESM으로 나눈 빌드(Vite, Rollup, esbuild의 기본)가 이렇다.
      // 방문자의 브라우저는 그 주소를 적어 둔 파일의 주소(/v1/payment.js) 기준으로 풀어 버킷 맨 위에서 찾는다
      const relative = new Set<string>()
      // JS·CSS만이 아니라 이미지, 폰트도 같다. CSS의 url(./logo.svg)도 적어 둔 파일의 주소 기준으로 풀린다
      const unlisted = new Set(files.filter((f) => !listed.has(f.path)).map((f) => f.path))
      for (const f of files.filter((x) => listed.has(x.path))) {
        const text = await readFile(f.abs, 'utf8')
        if (fullBase && text.includes(fullBase)) pointed = true
        // 따옴표 안의 글자와 CSS의 url(…) 안의 글자를 모두 본다. 그 글자가 빌드 결과의 적지 않은 파일을 가리키면 걸린다.
        // 모양(./로 시작하는가, /로 시작하는가)이 아니라 "실제로 있는 파일을 가리키는가"로 판단한다
        const refs = [
          ...[...text.matchAll(/["'`]([^"'`\s]{1,300})["'`]/g)].map((m) => m[1]!),
          ...(/\.css$/i.test(f.path) ? [...text.matchAll(/url\(\s*["']?([^"')\s]+)/gi)].map((m) => m[1]!) : []),
        ]
        const hasBase = !!fullBase && text.includes(fullBase)
        const css = /\.css$/i.test(f.path)
        for (const raw of refs) {
          // JS에서 앞머리(./, ../, /)가 없는 글자는 주소의 뒷부분일 수 있다(base + "heavy.js"). 파일에 전체 주소가 있으면 그렇게 쓴 것으로 본다
          if (!css && hasBase && !/^\.{0,2}\//.test(raw)) continue
          // 전체 주소(https:, data: 등)와 //host 는 버킷 맨 위에서 찾지 않는다
          if (/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) continue
          const ref = raw.replace(/[?#].*$/, '')
          if (!ref || !/[./]/.test(ref)) continue
          // /v1/logo.svg는 사이트 맨 위 기준, logo.svg와 ./logo.svg는 적어 둔 파일의 주소 기준이다. 둘 다 버킷 맨 위에서 찾게 된다
          const target = ref.startsWith('/') ? posix.normalize(ref.slice(1)) : posix.normalize(posix.join(posix.dirname(f.path), ref))
          if (unlisted.has(target)) relative.add(`${f.path} → ${raw}`)
        }
      }
      if (relative.size) {
        const shown = [...relative].slice(0, 8).join(', ') + (relative.size > 8 ? ` 외 ${relative.size - 8}개` : '')
        problems.push(
          `적어 둔 파일이 빌드 결과의 다른 파일을 도메인 없는 주소로 부른다: ${shown}. 방문자의 브라우저는 이것을 버킷 맨 위에서 찾으므로 카나리 방문자에게만 깨진다(새 파일은 릴리스 폴더에만 있다). ` +
            `이미지·폰트·JSON이라면 주소를 전체 주소로 쓰거나(${fullBase ? fullBase : 'KKANARI_BASE'} 뒤에 경로를 붙인다) 파일 안에 넣는다(data:). 버킷 맨 위에 이미 있고 바뀌지 않은 파일이라면 build.exclude에 적어 빌드 결과에서 뺀다. ` +
            'ESM으로 조각을 나누는 빌드(Vite, Rollup의 코드 나누기)가 이렇게 만든다. 파일 하나로 묶어 빌드하거나(Rollup·Vite는 output.inlineDynamicImports), ' +
            `조각을 전체 주소로 부르게 한다(webpack은 output.publicPath, esbuild는 publicPath에 KKANARI_BASE${fullBase ? `=${fullBase}` : ''})`,
        )
      } else if (extra.length && !pointed) {
        const shown = extra.slice(0, 5).join(', ') + (extra.length > 5 ? ` 외 ${extra.length - 5}개` : '')
        const how = fullBase
          ? `SDK가 조각을 나눠 불러온다면, 빌드할 때 넘겨주는 KKANARI_BASE(${fullBase})를 파일 주소의 앞부분으로 쓴다: webpack은 output.publicPath, esbuild는 publicPath, 그 밖에는 조각 주소를 만드는 곳에 process.env.KKANARI_BASE를 넣는다. 지금 빌드 결과의 ${splitFiles.join(', ')}에는 이 주소가 없다`
          : '조각을 나눠 불러오는 SDK라면 설정의 provider.siteUrl에 SDK를 내보내는 주소(https://…)를 적는다. 그래야 조각의 전체 주소를 빌드에 넘길 수 있다'
        problems.push(
          `routing.files에 적지 않은 JS·CSS가 빌드 결과에 있다: ${shown}. 이대로면 카나리 방문자에게만 깨진다(이 파일들은 버킷 맨 위에 없다). ${how}. ` +
            '아니면 파일 하나로 묶어 빌드하거나, 함께 나눌 파일이면 routing.files에 적거나, 쓰지 않는 파일이면 build.exclude에 적는다',
        )
      }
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
