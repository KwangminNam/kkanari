// 빌드 결과에 그대로 넣을 브라우저용 파일. 의존성 없이 한 파일로 묶는다.
// loader.js는 모든 방문자가 받으므로 크기를 제한한다.
import { build } from 'esbuild'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'dist/browser')
// 탭마다 보던 버전을 기억하는 코드가 들어가 1KB를 넘는다. 압축하면 700B쯤이고, 이름에 해시가 있어 한 번만 받는다
const LOADER_LIMIT = 1536

for (const [entry, name] of [
  ['src/panel-loader.ts', 'loader.js'],
  ['src/panel.ts', 'panel.js'],
]) {
  await build({
    entryPoints: [join(root, entry)],
    outfile: join(out, name),
    bundle: true,
    format: 'esm',
    minify: true,
    target: 'es2020',
    legalComments: 'none',
    charset: 'utf8',
  })
  console.log(`${name}  ${statSync(join(out, name)).size}B`)
}
const loader = statSync(join(out, 'loader.js')).size
if (loader > LOADER_LIMIT) throw new Error(`loader.js가 ${loader}B다. 모든 방문자가 받으므로 ${LOADER_LIMIT}B 이하로 둔다`)
