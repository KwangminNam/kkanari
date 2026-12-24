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

/** 주소에 그대로 쓸 수 있는 글자. 이 밖의 글자(공백, 한글 등)는 브라우저가 %로 바꿔 보낸다 */
const PLAIN_NAME = /^[A-Za-z0-9._~!$&'()*+,;=:@/-]+$/

/** 빌드 결과의 글자에서 이스케이프를 푼다. minify한 JS는 한글을 \\uXXXX로, 슬래시를 \\/로 쓰기도 한다 */
function plainText(text: string): string {
  return text
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\([/ ])/g, '$1')
    .replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => {
      try {
        return decodeURIComponent(m)
      } catch {
        return m
      }
    })
}

const BEFORE = new Set(['/', '"', "'", '`', '(', ' ', '=', ',', '\n', '\t'])
const AFTER = new Set(['"', "'", '`', ')', '?', '#', ' ', ',', ';', '\\', '\n', '\t'])
const STOP = new Set(['"', "'", '`', '(', ')', ',', ';', '<', '>', ' ', '\n', '\t', '\r'])

/**
 * 이 파일의 글자 가운데, 빌드 결과의 적지 않은 파일을 "릴리스 폴더가 아닌 곳"에서 찾게 만드는 주소.
 * 주소의 모양을 맞추지 않는다. 적지 않은 파일의 이름이 글자로 나오는 곳을 모두 찾아, 그 앞에 붙은 경로가 어디를 가리키는지 본다.
 * inListed: 적어 둔 파일(방문자가 /v1/payment.js로 받는다)이면 상대 주소도 버킷 맨 위에서 찾게 된다.
 * 적지 않은 조각은 릴리스 폴더에서 나가므로 상대 주소는 괜찮고, /로 시작하는 주소만 문제다.
 */
function strayRefs(path: string, text: string, unlisted: string[], fullBase: string | null, site: string | null, inListed: boolean): string[] {
  const hits: string[] = []
  for (const target of unlisted) {
    if (target === path) continue
    // 도구가 주석에 적는 이름. 브라우저가 받아 가지 않는다 (esbuild의 payment.js.LEGAL.txt, webpack의 payment.js.LICENSE.txt, 소스맵)
    if (/\.(LEGAL|LICENSE)\.txt$|\.map$/i.test(target)) continue
    const name = posix.basename(target)
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
      const before = at === 0 ? '"' : text[at - 1]!
      const after = at + name.length >= text.length ? '"' : text[at + name.length]!
      if (!BEFORE.has(before) || !AFTER.has(after)) continue
      let start = at
      while (start > 0 && !STOP.has(text[start - 1]!)) start--
      const lead = text.slice(start, at)
      const whole = lead + name
      if (/^[a-z][a-z0-9+.-]*:/i.test(lead) || lead.startsWith('//')) {
        // 전체 주소. 이 릴리스의 폴더면 맞다. 내 사이트의 맨 위를 가리키면 틀리다. 다른 사이트와 data:는 보지 않는다
        if (fullBase && whole.startsWith(fullBase)) continue
        // 내 사이트의 맨 위: https://, http://, //(프로토콜 없음) 모두 같다
        const host = site ? site.replace(/^https:/, '') : null
        const rest = whole.replace(/^https?:/i, '')
        if (host && rest.startsWith(`${host}/`) && posix.normalize(rest.slice(host.length + 1)) === target) hits.push(whole)
        continue
      }
      const resolved = lead.startsWith('/') ? posix.normalize(whole.slice(1)) : inListed ? posix.normalize(posix.join(posix.dirname(path), whole)) : null
      if (resolved === target) hits.push(whole)
    }
  }
  return [...new Set(hits)]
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
    // 릴리스 폴더의 HTML은 주소로 받을 수 없다(엣지가 404를 준다. 화면을 나누는 방식에서 릴리스의 index.html을 직접 열지 못하게 하려는 것이다).
    // iframe으로 여는 HTML이 SDK에 있으면 카나리에서만 깨진다
    const pages = files.filter((f) => /\.html?$/i.test(f.path)).map((f) => f.path)
    if (pages.length) {
      problems.push(
        `빌드 결과에 HTML이 있다: ${pages.slice(0, 5).join(', ')}. 릴리스 폴더의 HTML은 주소로 받을 수 없다(404). SDK가 iframe 등으로 이 HTML을 열면 카나리 방문자에게만 깨진다. ` +
          'HTML은 카나리로 나눌 수 없다. 쓰지 않는 파일이면 build.exclude에 적는다',
      )
    }
    const extra = files.filter((f) => /\.(m?js|css)$/i.test(f.path) && !listed.has(f.path)).map((f) => f.path)
    // KKANARI_BASE는 https://<사이트>/<prefix>/<id>/ 이다. 앞의 사이트 주소만 떼어 낸다
    const site = fullBase ? fullBase.slice(0, fullBase.length - `/${prefix}/${releaseId}/`.length) : null
    {
      let pointed = false
      // 적어 둔 파일이 조각을 상대 주소로 부르는가. ESM으로 나눈 빌드(Vite, Rollup, esbuild의 기본)가 이렇다.
      // 방문자의 브라우저는 그 주소를 적어 둔 파일의 주소(/v1/payment.js) 기준으로 풀어 버킷 맨 위에서 찾는다
      const relative = new Set<string>()
      const unlisted = files.filter((f) => !listed.has(f.path)).map((f) => f.path)
      for (const f of files.filter((x) => listed.has(x.path) || /\.(m?js|css)$/i.test(x.path))) {
        const isListed = listed.has(f.path)
        const text = plainText(await readFile(f.abs, 'utf8'))
        if (isListed && fullBase && text.includes(fullBase)) pointed = true
        for (const hit of strayRefs(f.path, text, unlisted, fullBase, site, isListed)) relative.add(`${f.path} → ${hit}`)
      }
      if (relative.size) {
        const shown = [...relative].slice(0, 20).join(', ') + (relative.size > 20 ? ` 외 ${relative.size - 20}개` : '')
        problems.push(
          `적어 둔 파일이 빌드 결과의 다른 파일을 도메인 없는 주소로 부른다: ${shown}. 방문자의 브라우저는 이것을 버킷 맨 위에서 찾으므로 카나리 방문자에게만 깨진다(새 파일은 릴리스 폴더에만 있다). ` +
            `이미지·폰트·JSON이라면 주소를 전체 주소 한 덩어리로 쓰거나(${fullBase ? `"${fullBase}v1/logo.svg"처럼` : 'KKANARI_BASE 뒤에 경로를 붙여'}) 파일 안에 넣는다(data:). 버킷 맨 위에 이미 있고 바뀌지 않은 파일이라면 build.exclude에 적어 빌드 결과에서 뺀다. ` +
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
  // 릴리스 폴더의 주소에 %가 있으면 엣지 함수가 거절한다(400). 공백이나 한글이 든 이름은 브라우저가 %로 바꿔 보낸다 (실제 CloudFront에서 확인)
  const odd = files.filter((f) => !PLAIN_NAME.test(f.path)).map((f) => f.path)
  if (odd.length) {
    problems.push(
      `파일 이름에 공백, 한글처럼 주소에서 %로 바뀌는 글자가 있다: ${odd.slice(0, 5).join(', ')}${odd.length > 5 ? ` 외 ${odd.length - 5}개` : ''}. 릴리스 폴더에서는 이런 주소가 400으로 거절되어 카나리 방문자가 이 파일을 받지 못한다. ` +
        '파일 이름을 영문, 숫자, -, _, .으로 바꾼다. 카나리와 상관없는 파일이면 build.exclude에 적는다',
    )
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
