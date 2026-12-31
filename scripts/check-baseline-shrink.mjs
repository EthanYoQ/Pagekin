#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const listAdditions = (current, previous) => current.filter(entry => !previous.includes(entry))

const legacySum = counts => Object.entries(counts ?? {}).reduce((sum, [kind, n]) => kind === 'authorOwned' ? sum : sum + n, 0)
export const countAdditions = (current, previous) => Object.entries(current)
  .filter(([path, counts]) => legacySum(counts) > legacySum(previous[path]))
  .map(([path, counts]) => `${path} 的旧约定合计（${legacySum(previous[path])} → ${legacySum(counts)}）`)

function skipWsAndComments(source, index) {
  let i = index
  while (i < source.length) {
    const ch = source[i]
    if (/\s/u.test(ch)) { i += 1; continue }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end < 0) throw new Error('TAILWIND_COLOR_SCALE_BASELINE 注释未闭合')
      i = end + 2
      continue
    }
    break
  }
  return i
}

function readStringLiteral(source, start) {
  const quote = source[start]
  if (quote !== '\'' && quote !== '"' && quote !== '`') {
    throw new Error(`TAILWIND_COLOR_SCALE_BASELINE 期望字符串字面量，位置 ${start}`)
  }
  let i = start + 1
  let value = ''
  while (i < source.length) {
    const ch = source[i]
    if (quote === '`' && ch === '$' && source[i + 1] === '{') {
      throw new Error('TAILWIND_COLOR_SCALE_BASELINE 不允许模板插值表达式')
    }
    if (ch === quote) return { value, next: i + 1 }
    if (ch === '\n' && quote !== '`') throw new Error('TAILWIND_COLOR_SCALE_BASELINE 字符串未闭合')
    if (ch === '\\') {
      i += 1
      if (i >= source.length) throw new Error('TAILWIND_COLOR_SCALE_BASELINE 字符串转义截断')
      const esc = source[i]
      if (esc === 'n') { value += '\n'; i += 1 }
      else if (esc === 'r') { value += '\r'; i += 1 }
      else if (esc === 't') { value += '\t'; i += 1 }
      else if (esc === 'u' && /^[0-9a-fA-F]{4}/u.test(source.slice(i + 1, i + 5))) {
        value += String.fromCharCode(Number.parseInt(source.slice(i + 1, i + 5), 16))
        i += 5
      } else if (esc === 'x' && /^[0-9a-fA-F]{2}/u.test(source.slice(i + 1, i + 3))) {
        value += String.fromCharCode(Number.parseInt(source.slice(i + 1, i + 3), 16))
        i += 3
      } else { value += esc; i += 1 }
      continue
    }
    value += ch
    i += 1
  }
  throw new Error('TAILWIND_COLOR_SCALE_BASELINE 字符串字面量未闭合')
}

function tryConsumeFreezeOpen(source, index) {
  const i = skipWsAndComments(source, index)
  if (!source.startsWith('Object.freeze', i)) return { frozen: false, next: i }
  const afterName = skipWsAndComments(source, i + 'Object.freeze'.length)
  if (source[afterName] !== '(') return { frozen: false, next: i }
  return { frozen: true, next: skipWsAndComments(source, afterName + 1) }
}

function parseTokenArray(source, start) {
  const { frozen, next } = tryConsumeFreezeOpen(source, start)
  let i = next
  if (source[i] !== '[') throw new Error(`TAILWIND_COLOR_SCALE_BASELINE 期望数组字面量，位置 ${i}`)
  i = skipWsAndComments(source, i + 1)
  const tokens = []
  while (i < source.length && source[i] !== ']') {
    const str = readStringLiteral(source, i)
    tokens.push(str.value)
    i = skipWsAndComments(source, str.next)
    if (source[i] === ',') {
      i = skipWsAndComments(source, i + 1)
      continue
    }
    if (source[i] !== ']') throw new Error(`TAILWIND_COLOR_SCALE_BASELINE 数组缺少逗号或右括号，位置 ${i}`)
  }
  if (source[i] !== ']') throw new Error('TAILWIND_COLOR_SCALE_BASELINE 数组未闭合')
  i = skipWsAndComments(source, i + 1)
  if (frozen) {
    if (source[i] !== ')') throw new Error('TAILWIND_COLOR_SCALE_BASELINE Object.freeze 数组缺少右括号')
    i = skipWsAndComments(source, i + 1)
  }
  return { tokens, next: i }
}

function findBaselineExportAssignments(source) {
  const assignments = []
  let i = 0
  while (i < source.length) {
    const next = skipWsAndComments(source, i)
    if (next !== i) { i = next; continue }
    const ch = source[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      let j = i + 1
      while (j < source.length && source[j] !== ch) {
        if (source[j] === '\\') j += 2
        else j += 1
      }
      i = Math.min(j + 1, source.length)
      continue
    }
    if (ch === 'e' && source.startsWith('export', i) && (i === 0 || !/[\w$]/u.test(source[i - 1]))) {
      const match = /^export\s+const\s+TAILWIND_COLOR_SCALE_BASELINE\s*=/u.exec(source.slice(i))
      if (match) {
        assignments.push(i + match[0].length)
        i += match[0].length
        continue
      }
    }
    i += 1
  }
  return assignments
}

function assertStatementEnded(source, index) {
  let i = index
  let sawNewline = false
  while (i < source.length) {
    const ch = source[i]
    if (ch === ' ' || ch === '\t') { i += 1; continue }
    if (ch === '\r' || ch === '\n') { sawNewline = true; i += 1; continue }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end < 0) throw new Error('TAILWIND_COLOR_SCALE_BASELINE 注释未闭合')
      if (source.slice(i + 2, end).includes('\n')) sawNewline = true
      i = end + 2
      continue
    }
    break
  }
  if (i >= source.length || source[i] === ';') return
  const rest = source.slice(i)
  if (!sawNewline || /^(?:&&|\|\||\?\?|[.,?+\-*/%&|^=<>!:[(\\]|in\b|instanceof\b)/u.test(rest)) {
    throw new Error(`TAILWIND_COLOR_SCALE_BASELINE 后存在不允许的尾随表达式，位置 ${i}`)
  }
}

export function parseTailwindColorScaleBaseline(source) {
  const assignments = findBaselineExportAssignments(source)
  if (assignments.length === 0) throw new Error('未找到 TAILWIND_COLOR_SCALE_BASELINE 导出')
  if (assignments.length > 1) throw new Error('TAILWIND_COLOR_SCALE_BASELINE 只能存在唯一一处导出')
  const { frozen, next } = tryConsumeFreezeOpen(source, assignments[0])
  let i = next
  if (source[i] !== '{') throw new Error('TAILWIND_COLOR_SCALE_BASELINE 必须是静态对象字面量')
  i = skipWsAndComments(source, i + 1)
  const result = {}
  while (i < source.length && source[i] !== '}') {
    const key = readStringLiteral(source, i)
    if (Object.hasOwn(result, key.value)) throw new Error(`TAILWIND_COLOR_SCALE_BASELINE 存在重复文件键：${key.value}`)
    i = skipWsAndComments(source, key.next)
    if (source[i] !== ':') throw new Error(`TAILWIND_COLOR_SCALE_BASELINE 键后缺少冒号：${key.value}`)
    const arr = parseTokenArray(source, i + 1)
    result[key.value] = arr.tokens
    i = skipWsAndComments(source, arr.next)
    if (source[i] === ',') {
      i = skipWsAndComments(source, i + 1)
      continue
    }
    if (source[i] !== '}') throw new Error(`TAILWIND_COLOR_SCALE_BASELINE 对象缺少逗号或右花括号，位置 ${i}`)
  }
  if (source[i] !== '}') throw new Error('TAILWIND_COLOR_SCALE_BASELINE 对象括号未闭合')
  if (frozen) {
    i = skipWsAndComments(source, i + 1)
    if (source[i] !== ')') throw new Error('TAILWIND_COLOR_SCALE_BASELINE Object.freeze 对象缺少右括号')
    i += 1
  } else {
    i += 1
  }
  assertStatementEnded(source, i)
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
