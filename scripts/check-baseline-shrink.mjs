#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const listAdditions = (current, previous) => current.filter(entry => !previous.includes(entry))

const legacySum = counts => Object.entries(counts ?? {}).reduce((sum, [kind, n]) => kind === 'authorOwned' ? sum : sum + n, 0)
export const countAdditions = (current, previous) => Object.entries(current)
  .filter(([path, counts]) => legacySum(counts) > legacySum(previous[path]))
  .map(([path, counts]) => `${path} 的旧约定合计（${legacySum(previous[path])} → ${legacySum(counts)}）`)

function extractBalancedObject(source, openBraceIndex) {
  let depth = 0
  let quote = null
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(openBraceIndex, i + 1)
    }
  }
  throw new Error('TAILWIND_COLOR_SCALE_BASELINE 对象括号未闭合')
}

export function parseTailwindColorScaleBaseline(source) {
  const header = /export\s+const\s+TAILWIND_COLOR_SCALE_BASELINE\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/u.exec(source)
  if (!header) throw new Error('未找到 TAILWIND_COLOR_SCALE_BASELINE 导出')
  const openBrace = header.index + header[0].lastIndexOf('{')
  const rawBlock = extractBalancedObject(source, openBrace)
  const result = {}
  const entryRegex = /(?:'([^'\\]+)'|"([^"\\]+)")\s*:\s*(?:Object\.freeze\s*\(\s*)?\[([\s\S]*?)\](?:\s*\))?/gu
  let match
  while ((match = entryRegex.exec(rawBlock)) !== null) {
    const file = match[1] ?? match[2]
    const tokens = []
    const tokenRegex = /(?:'([^'\\]+)'|"([^"\\]+)")/gu
    let tokenMatch
    while ((tokenMatch = tokenRegex.exec(match[3])) !== null) {
      tokens.push(tokenMatch[1] ?? tokenMatch[2])
    }
    result[file] = tokens
  }
  return result
}

function multiset(items) {
  const counts = new Map()
  for (const item of items ?? []) counts.set(item, (counts.get(item) ?? 0) + 1)
  return counts
}

export function tailwindScaleAdditions(current, previous) {
  const additions = []
  for (const [file, tokens] of Object.entries(current ?? {})) {
    const prevCounts = multiset(previous?.[file])
    for (const [token, count] of multiset(tokens)) {
      const prev = prevCounts.get(token) ?? 0
      if (count > prev) additions.push(`${file} 的 ${token}（${prev} → ${count}）`)
    }
  }
  return additions
}

const BASELINES = {
  'test/directory-listing-baseline.json': { parse: JSON.parse, additionsOf: listAdditions },
  'test/legacy-failure-baseline.json': { parse: JSON.parse, additionsOf: countAdditions },
  'scripts/check-color-literals.mjs': { parse: parseTailwindColorScaleBaseline, additionsOf: tailwindScaleAdditions },
}

export function checkBaselines({ base = 'origin/master', cwd = process.cwd(), log = console.log, error = console.error } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    git('rev-parse', '--verify', '--quiet', `${base}^{commit}`)
  } catch {
    error(`拿不到基准提交 ${base}。CI 里要先取到它（检出时 fetch-depth: 2 并传 HEAD^1），本地先 git fetch origin master。`)
    return 2
  }

  let added = 0
  for (const [file, { parse, additionsOf }] of Object.entries(BASELINES)) {
    try {
      git('cat-file', '-e', `${base}:${file}`)
    } catch {
      log(`${file}：基准 ${base} 上没有这个文件，当作新建的名单。`)
      continue
    }
    const target = cwd === process.cwd() ? file : `${cwd}/${file}`
    if (!existsSync(target)) {
      error(`${file} 在基准上有、当前分支没有：名单不能改名或删掉绕过比较。`)
      added += 1
      continue
    }
    let current
    let previous
    try {
      current = parse(readFileSync(target, 'utf8'))
    } catch (err) {
      error(`${file} 当前基线解析失败：${err instanceof Error ? err.message : String(err)}`)
      added += 1
      continue
    }
    try {
      previous = parse(git('show', `${base}:${file}`))
    } catch {
      log(`${file}：基准 ${base} 上没有对应基线定义，当作新建的名单。`)
      continue
    }
    const additions = additionsOf(current, previous)
    added += additions.length
    for (const entry of additions) error(`${file} 新增了 ${entry}：名单只减不增，新代码改用规定的入口，不进名单。`)
  }
  return added === 0 ? 0 : 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(checkBaselines({ base: process.argv[2] ?? 'origin/master' }))
}
