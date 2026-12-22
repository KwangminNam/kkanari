// Lambda에 올릴 파일 하나를 만든다. Terraform 모듈이 이 파일을 zip으로 묶어 배포한다.
// AWS SDK까지 모두 묶는다. Lambda에 들어 있는 SDK의 버전에 기대지 않는다(KVS는 SigV4A 서명이 필요하다).
import { build } from 'esbuild'
import { mkdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const out = fileURLToPath(new URL('../../../infra/terraform/scheduler/index.mjs', import.meta.url))
mkdirSync(fileURLToPath(new URL('../../../infra/terraform/scheduler/', import.meta.url)), { recursive: true })
await build({
  entryPoints: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
  outfile: out,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
  legalComments: 'none',
  // 묶인 CommonJS 모듈이 require를 찾는다
  banner: { js: "import { createRequire as __kkRequire } from 'node:module'; const require = __kkRequire(import.meta.url);" },
  // 설정 파일을 읽는 도구. 스케줄러는 쓰지 않는다
  external: ['jiti'],
  logLevel: 'warning',
})
console.log(`scheduler/index.mjs  ${(statSync(out).size / 1024).toFixed(0)}KB`)
