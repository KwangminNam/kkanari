// route.ts의 컴파일 결과 + 접착 코드 → CloudFront Function 파일 두 개.
// 결과물에는 "__CANARY_OPTIONS__" 자리가 남아 있고, IaC나 CLI가 옵션 JSON으로 바꿔 넣는다.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const LIMIT = 10 * 1024 // CloudFront Functions 코드 크기 한도
const OPTIONS_ROOM = 1200 // 옵션 JSON이 들어갈 여유

const route = readFileSync(join(root, 'dist/route.js'), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/^export (?=(async )?function |const |var |let )/gm, '')

if (/^\s*(import|export)\b/m.test(route)) {
  throw new Error('route.js에 지우지 못한 import/export가 남아 있다')
}

const targets = [
  { name: 'viewer-request', needsKvs: true },
  { name: 'viewer-response', needsKvs: false },
]

const outDirs = [join(root, 'dist/functions'), join(root, '../../infra/terraform/functions')]
for (const dir of outDirs) mkdirSync(dir, { recursive: true })

for (const target of targets) {
  const glue = readFileSync(join(root, `glue/${target.name}.js`), 'utf8')
  // import 문이 있으면 esbuild가 모듈로 보고 최상위 이름(handler)까지 줄여 버린다.
  // 스크립트로 줄인 뒤 import를 앞에 붙인다.
  const { code } = await transform(route + '\n' + glue, {
    minify: true,
    target: 'es2017',
    charset: 'utf8',
  })
  if (!/function handler\(/.test(code)) throw new Error(`${target.name}: handler가 사라졌다`)
  if (!code.includes('"__CANARY_OPTIONS__"')) throw new Error(`${target.name}: 옵션 자리가 없다`)

  const header = target.needsKvs ? "import cf from 'cloudfront';\n" : ''
  const out = header + code
  const size = Buffer.byteLength(out)
  if (size + OPTIONS_ROOM > LIMIT) {
    throw new Error(`${target.name}: ${size}B. 옵션 여유(${OPTIONS_ROOM}B)를 더하면 한도 ${LIMIT}B를 넘는다`)
  }
  for (const dir of outDirs) writeFileSync(join(dir, `${target.name}.js`), out)
  console.log(`${target.name}.js  ${size}B / ${LIMIT}B`)
}
