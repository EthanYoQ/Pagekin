import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCAN_ROOTS = Object.freeze(['src/components', 'src/styles/paper-ink'])
export const TOKEN_FILE = 'src/styles/paper-ink/tokens.css'
const SCANNED_EXTENSIONS = new Set(['.ts', '.tsx', '.css'])

const COLOR_LITERAL = /(?<![\w&/])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?)\(/gi
const TAILWIND_COLOR_SCALE = /(?<![\w-])(?:bg|text(?:-shadow)?|border(?:-(?:[trblxyse]|bs|be))?|(?:inset-)?ring(?:-offset)?|outline|accent|caret|decoration|from|via|to|fill|stroke|divide|placeholder|(?:inset-|drop-)?shadow)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone|mauve|olive|mist|taupe)-\d{2,3}(?:\/(?:\d+(?:\.\d+)?|\[[^\]\s]+\]|\(--[^)\s]+\)))?(?![\w./-])/g

export const TAILWIND_COLOR_SCALE_BASELINE = Object.freeze({
  'src/components/dialogs/ArchitectureConfirmDialog.tsx': Object.freeze([
    'bg-yellow-500/15',
    'bg-green-500/10',
    'bg-red-500/10',
    'border-red-500/20',
    'bg-yellow-500/10',
    'border-yellow-500/30',
  ]),
  'src/components/dialogs/ExportDialog.tsx': Object.freeze([
    'bg-green-500/10',
    'bg-red-500/10',
  ]),
  'src/components/editor/ArchFileViewer.tsx': Object.freeze([
    'from-amber-500',
    'to-orange-500',
    'from-amber-600',
    'to-orange-600',
  ]),
  'src/components/settings/PromptSettings.tsx': Object.freeze([
    'bg-red-500/10',
    'border-red-500/20',
    'bg-red-500/10',
    'border-red-500/20',
    'bg-green-500/10',
    'border-green-500/20',
    'bg-red-500/10',
    'border-red-500/20',
  ]),
})

const isTestFile = (relative) =>
  relative.split('/').includes('__tests__')
  || relative.endsWith('.browser.tsx')
  || relative.endsWith('.stories.tsx')

function stripComments(source, lineComments) {
  let out = ''
  let quote = null
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (quote) {
      out += char
      if (char === '\\') out += source[++i] ?? ''
      else if (char === quote || (char === '\n' && quote !== '`')) quote = null
    } else if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end < 0 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop - 1
    } else if (lineComments && char === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i)
      i = (end < 0 ? source.length : end) - 1
    } else {
      if (char === '"' || char === "'" || char === '`') quote = char
      out += char
    }
  }
  return out
}

export function findColorLiterals(source, { lineComments = true } = {}) {
  return stripComments(source, lineComments).split('\n').flatMap((text, index) =>
    [...text.matchAll(COLOR_LITERAL)].map((match) => ({ line: index + 1, literal: match[0] })))
}

export function findTailwindColorScales(source, { lineComments = true } = {}) {
  return stripComments(source, lineComments).split('\n').flatMap((text, index) =>
    [...text.matchAll(TAILWIND_COLOR_SCALE)].map((match) => ({ line: index + 1, literal: match[0] })))
}

function listScannedFiles(rootDir) {
  const files = []
  const walk = (relativeDir) => {
    const absolute = path.join(rootDir, relativeDir)
    if (!fs.existsSync(absolute)) return
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const relative = `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) walk(relative)
      else if (SCANNED_EXTENSIONS.has(path.extname(entry.name)) && !isTestFile(relative) && relative !== TOKEN_FILE) files.push(relative)
    }
  }
  SCAN_ROOTS.forEach(walk)
  return files
}

function tokenMultiset(tokens) {
  const counts = new Map()
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
  return counts
}

export function checkColorLiterals(rootDir, { tailwindBaseline = TAILWIND_COLOR_SCALE_BASELINE, checkMissingBaselineFiles = false } = {}) {
  const violations = []
  const staleBaseline = []
  const scannedFiles = listScannedFiles(rootDir)
  const scannedSet = new Set(scannedFiles)

  for (const file of scannedFiles) {
    const content = fs.readFileSync(path.join(rootDir, file), 'utf8')
    const lineComments = path.extname(file) !== '.css'
    const hits = findColorLiterals(content, { lineComments })
    violations.push(...hits.map((hit) => ({ file, ...hit })))

    const tailwindHits = findTailwindColorScales(content, { lineComments })
    const allowedTokens = Object.prototype.hasOwnProperty.call(tailwindBaseline, file) ? tailwindBaseline[file] : []
    const remaining = tokenMultiset(allowedTokens)
    for (const hit of tailwindHits) {
      const left = remaining.get(hit.literal) ?? 0
      if (left > 0) remaining.set(hit.literal, left - 1)
      else violations.push({ file, ...hit })
    }
    for (const [literal, excess] of remaining) {
      if (excess > 0) staleBaseline.push({ file, literal, excess })
    }
  }

  if (checkMissingBaselineFiles) {
    for (const [file, tokens] of Object.entries(tailwindBaseline)) {
      if (scannedSet.has(file)) continue
      for (const [literal, excess] of tokenMultiset(tokens)) {
        if (excess > 0) staleBaseline.push({ file, literal, excess })
      }
    }
  }

  return { violations, staleBaseline }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { violations, staleBaseline } = checkColorLiterals(rootDir, { checkMissingBaselineFiles: true })
  for (const { file, line, literal } of violations) {
    console.error(`${file}:${line} 颜色字面量 ${literal}：改用 ${TOKEN_FILE} 里的令牌（如 var(--ink)、var(--accent)）`)
  }
  for (const { file, literal, excess } of staleBaseline) {
    console.error(`${file} Tailwind 色阶基线存在 ${excess} 处多余条目 ${literal}：请同步缩减 TAILWIND_COLOR_SCALE_BASELINE`)
  }
  if (violations.length > 0 || staleBaseline.length > 0) process.exit(1)
  console.log('check-color-literals: 通过')
}
