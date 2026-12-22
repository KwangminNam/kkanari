#!/usr/bin/env node
import { runCli } from './cli.js'

runCli(process.argv.slice(2), {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  cwd: process.cwd(),
  env: process.env,
  interactive: !!process.stdin.isTTY && !!process.stderr.isTTY,
}).then(
  (code) => {
    process.exitCode = code
  },
  (e) => {
    process.stderr.write(`오류: ${(e as Error)?.message ?? e}\n`)
    process.exitCode = 1
  },
)
