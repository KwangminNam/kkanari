// 빌드 도구 넷으로 같은 소스를 만든다. kkanari가 넘겨주는 KKANARI_BASE를 파일 주소의 앞부분으로 쓰는 방법을 보여 준다.
//   node build.mjs <vite|webpack|rollup|esbuild> <spa|sdk|sdk-single> <출력 폴더>
// 자동 테스트(packages/cli/test/bundlers.test.ts)가 이 파일을 그대로 부른다.
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SRC = join(here, 'src')
const html = (base, entry) => `<!doctype html>\n<html><head><meta charset="utf-8"><title>app</title></head><body><script type="module" src="${base}${entry}"></script></body></html>\n`

const tools = {
  async vite({ kind, outDir, base }) {
    const { build } = await import('vite')
    const quiet = { configFile: false, logLevel: 'silent' }
    if (kind === 'spa') {
      // 화면: @kkanari/vite 플러그인이 base를 KKANARI_BASE로 맞춘다
      const { canary } = await import('../../packages/vite/dist/index.js')
      await build({ ...quiet, root: join(SRC, 'spa'), plugins: [canary({ base, release: 'example' })], build: { outDir, emptyOutDir: true } })
      return
    }
    await build({
      ...quiet,
      root: join(SRC, 'sdk'),
      base,
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        lib: kind === 'sdk-single' ? { entry: join(SRC, 'sdk/single.js'), formats: ['iife'], name: 'PaymentSDKBundle', fileName: () => 'v1/payment.js' } : { entry: join(SRC, 'sdk/index.js'), formats: ['es'], fileName: () => 'v1/payment.js' },
        rollupOptions: { output: { chunkFileNames: 'v1/chunks/[name]-[hash].js' } },
      },
    })
  },

  async webpack({ kind, outDir, base }) {
    const { default: webpack } = await import('webpack')
    const { default: HtmlWebpackPlugin } = await import('html-webpack-plugin')
    const spa = kind === 'spa'
    const config = {
      mode: 'production',
      context: SRC,
      entry: spa ? './spa/main.js' : kind === 'sdk-single' ? './sdk/single.js' : './sdk/index.js',
      output: {
        path: outDir,
        clean: true,
        // 규칙은 이것 하나다: KKANARI_BASE를 output.publicPath로 쓴다
        publicPath: base,
        filename: spa ? 'assets/[name].[contenthash:8].js' : 'v1/payment.js',
        chunkFilename: spa ? 'assets/[name].[contenthash:8].js' : 'v1/chunks/[name].[contenthash:8].js',
      },
      plugins: spa ? [new HtmlWebpackPlugin({ title: 'app' })] : [],
    }
    await new Promise((ok, fail) => webpack(config, (err, stats) => (err || stats.hasErrors() ? fail(err ?? new Error(stats.toString('errors-only'))) : ok())))
  },

  async rollup({ kind, outDir, base }) {
    const { rollup } = await import('rollup')
    if (kind === 'sdk-single') {
      const bundle = await rollup({ input: join(SRC, 'sdk/single.js') })
      await bundle.write({ file: join(outDir, 'v1/payment.js'), format: 'iife' })
      return
    }
    const spa = kind === 'spa'
    const bundle = await rollup({ input: join(SRC, spa ? 'spa/main.js' : 'sdk/index.js') })
    const { output } = await bundle.write({
      dir: outDir,
      format: 'es',
      entryFileNames: spa ? 'assets/[name]-[hash].js' : 'v1/payment.js',
      chunkFileNames: spa ? 'assets/[name]-[hash].js' : 'v1/chunks/[name]-[hash].js',
    })
    // Rollup은 HTML을 만들지 않는다. 시작 파일의 주소에 KKANARI_BASE를 붙여 직접 쓴다
    if (spa) await writeFile(join(outDir, 'index.html'), html(base, output.find((o) => o.type === 'chunk' && o.isEntry).fileName))
  },

  async esbuild({ kind, outDir, base }) {
    const { build } = await import('esbuild')
    if (kind === 'sdk-single') {
      await build({ entryPoints: { 'v1/payment': join(SRC, 'sdk/single.js') }, bundle: true, format: 'iife', outdir: outDir, logLevel: 'silent' })
      return
    }
    const spa = kind === 'spa'
    const result = await build({
      entryPoints: spa ? { main: join(SRC, 'spa/main.js') } : { 'v1/payment': join(SRC, 'sdk/index.js') },
      bundle: true,
      splitting: true,
      format: 'esm',
      outdir: outDir,
      entryNames: spa ? 'assets/[name]-[hash]' : '[dir]/[name]',
      chunkNames: spa ? 'assets/[name]-[hash]' : 'v1/chunks/[name]-[hash]',
      // esbuild는 publicPath를 주면 조각을 그 주소로 부른다. 주지 않으면 상대 주소다
      ...(base ? { publicPath: base } : {}),
      metafile: true,
      logLevel: 'silent',
    })
    if (spa) {
      const entry = Object.entries(result.metafile.outputs).find(([, o]) => o.entryPoint)[0]
      await writeFile(join(outDir, 'index.html'), html(base, entry.slice(entry.indexOf('assets/'))))
    }
  },
}

/** kind: spa(화면) | sdk(조각을 나누는 SDK) | sdk-single(파일 하나짜리 SDK) */
export async function build(tool, kind, outDir, base = process.env.KKANARI_BASE ?? '/') {
  if (!tools[tool]) throw new Error(`모르는 도구: ${tool}`)
  await mkdir(outDir, { recursive: true })
  await tools[tool]({ kind, outDir: resolve(outDir), base })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [tool, kind, outDir] = process.argv.slice(2)
  if (!tool || !kind || !outDir) {
    console.error('사용법: node build.mjs <vite|webpack|rollup|esbuild> <spa|sdk|sdk-single> <출력 폴더>')
    process.exit(2)
  }
  await build(tool, kind, outDir)
}
