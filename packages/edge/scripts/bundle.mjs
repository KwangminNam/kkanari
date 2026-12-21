// route.ts의 컴파일 결과 + 접착 코드 → CloudFront Function 파일 두 개.
// 결과물에는 "__CANARY_OPTIONS__" 자리가 남아 있고, IaC나 CLI가 옵션 JSON으로 바꿔 넣는다.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const LIMIT = 10 * 1024 // CloudFront Functions 코드 크기 한도
const OPTIONS_ROOM = 1000 // 옵션 JSON이 들어갈 여유. 기본 옵션 약 400B + 대상·경로 설정. 설정마다 실제 크기는 validateConfig가 다시 잰다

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
  // 1) 모듈로 보고 쓰지 않는 함수를 덜어 낸다 (응답 함수는 IP 해석·KVS 값 해석이 필요 없다).
  //    이름은 줄이지 않는다. handler라는 이름이 남아야 한다
  const shaken = await transform(route + '\n' + glue + '\nexport { handler };', {
    format: 'esm',
    treeShaking: true,
    target: 'es2017',
    charset: 'utf8',
  })
  const body = shaken.code.replace(/^export\s*\{\s*handler\s*\};?\s*$/m, '')
  if (/^\s*export\b/m.test(body)) throw new Error(`${target.name}: export를 지우지 못했다`)
  // 2) 즉시 실행 함수 안에 넣어 줄인다. 최상위 이름은 줄여지지 않으므로 안쪽 이름만 짧아진다.
  //    바깥에는 CloudFront가 찾는 handler, doctor가 읽는 OPTIONS, 그리고 DEPS만 남긴다
  const async = /async function handler\(/.test(body)
  const minified = await transform(`var __k=(function(){\n${body}\nreturn handler})();`, {
    minify: true,
    target: 'es2017',
    charset: 'utf8',
  })
  const code =
    'var OPTIONS="__CANARY_OPTIONS__",DEPS={sha256:function(s){return require("crypto").createHash("sha256").update(s).digest("hex")}};' +
    minified.code.trim() +
    (async ? 'async function handler(e){return await __k(e)}' : 'function handler(e){return __k(e)}')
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
