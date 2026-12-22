import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DEFAULT_ALWAYS_STABLE, DEFAULT_STABLE_USER_AGENTS, PROTO, defaultEdgeOptions, parseState, serializeState } from '@kkanari/edge'
import { describe, expect, it } from 'vitest'
import { emptyChannel } from '../src/core/actions.js'
import { configId, toEdgeOptions } from '../src/core/config.js'
import { parseRun, serializeRun } from '../src/core/run.js'
import { resolveConfig } from './helpers.js'

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../infra/terraform/${name}`, import.meta.url)), 'utf8')
const main = read('main.tf')
const variables = read('variables.tf')

function defaultOf(name: string): string {
  const block = new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`).exec(variables)
  if (!block) throw new Error(`변수 ${name}가 없다`)
  const m = /default\s*=\s*(\[[\s\S]*?\]|"[^"]*"|\S+)/.exec(block[0])
  if (!m) throw new Error(`변수 ${name}에 기본값이 없다`)
  return m[1] as string
}
const list = (hcl: string) => [...hcl.matchAll(/"([^"]*)"/g)].map((m) => m[1])

describe('Terraform 모듈이 CLI·엣지와 맞는다 (손으로 맞추는 값이라 어긋나기 쉽다)', () => {
  it('함수 옵션의 항목이 엣지 옵션과 같다', () => {
    const block = /edge_options = \{([\s\S]*?)\n  \}/.exec(main)![1] as string
    const keys = [...block.matchAll(/^\s{4}([A-Za-z]+)\s*=/gm)].map((m) => m[1] as string).sort()
    expect(keys).toEqual(Object.keys(toEdgeOptions(resolveConfig(), 'x')).sort())
    expect(keys).toEqual(Object.keys(defaultEdgeOptions('x')).sort())
    expect(new RegExp(`proto\\s*=\\s*${PROTO}\\b`).test(block)).toBe(true)
  })
  it('변수 기본값이 엣지 기본값과 같다', () => {
    expect(list(defaultOf('stable_user_agents'))).toEqual(DEFAULT_STABLE_USER_AGENTS)
    expect(list(defaultOf('always_stable'))).toEqual(DEFAULT_ALWAYS_STABLE)
    expect(defaultOf('prefix')).toBe(`"${defaultEdgeOptions('x').prefix}"`)
    expect(defaultOf('kvs_key')).toBe(`"${defaultEdgeOptions('x').key}"`)
    expect(defaultOf('cookie_name')).toBe(`"${defaultEdgeOptions('x').cookie}"`)
    expect(defaultOf('public_status')).toBe(String(defaultEdgeOptions('x').now))
  })
  it('설정 확인값을 CLI와 같은 식으로 만든다', () => {
    // CLI: sha256(`${app}|${kvsArn}|${key}`)의 앞 8자
    expect(main).toContain('substr(sha256("${local.app}|${aws_cloudfront_key_value_store.this.arn}|${var.kvs_key}"), 0, 8)')
    expect(configId(resolveConfig())).toMatch(/^[0-9a-f]{8}$/)
  })
  it('처음 넣는 두 값을 CLI와 엣지가 "카나리 없음"으로 읽는다', () => {
    const state = /key\s*=\s*var\.kvs_key\n\s*value\s*=\s*jsonencode\((\{[^}]*\})\)/.exec(main)![1] as string
    const run = /key\s*=\s*"\$\{var\.kvs_key\}\.run"\n\s*value\s*=\s*jsonencode\((\{[^}]*\})\)/.exec(main)![1] as string
    const toJson = (hcl: string) => JSON.parse(hcl.replace(/local\.app/, '"shop"').replace(/(\w+)\s*=/g, '"$1":'))
    expect(parseState(toJson(state))).toEqual(emptyChannel('shop', 0))
    expect(toJson(state)).toEqual(JSON.parse(serializeState(emptyChannel('shop', 0))))
    expect(parseRun(toJson(run))).toEqual({ kind: 'empty', rev: 0 })
    expect(toJson(run)).toEqual(JSON.parse(serializeRun(null, 0)))
    // 만든 뒤의 값은 CLI가 바꾼다. Terraform이 되돌리면 진행 중인 카나리가 꺼진다
    expect(main.match(/ignore_changes = \[value\]/g)).toHaveLength(2)
  })
  it('역할은 두 키를 한 번에 쓰는 권한을 갖고, 지우는 권한과 버킷 루트에 쓰는 권한은 없다', () => {
    expect(main).toContain('cloudfront-keyvaluestore:UpdateKeys')
    const iam = main.slice(main.indexOf('data "aws_iam_policy_document" "deploy"'), main.indexOf('# kkanari prune'))
    expect(iam).not.toContain('s3:DeleteObject')
    for (const m of iam.matchAll(/actions\s*=\s*\["s3:PutObject"\]\s*\n\s*resources\s*=\s*\[([^\]]*)\]/g)) {
      expect(m[1]).toContain('${var.prefix}/')
    }
    expect(iam.match(/"s3:PutObject"/g)!.length).toBe(iam.match(/variable = "s3:if-none-match"/g)!.length)
  })
})
