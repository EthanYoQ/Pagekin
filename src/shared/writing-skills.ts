import type { WritingLanguage } from './writing-language'

export const WRITING_SKILL_STAGES = ['planning', 'drafting', 'review', 'refinement'] as const
export type WritingSkillStage = typeof WRITING_SKILL_STAGES[number]
export type WritingSkillLanguage = WritingLanguage | 'bilingual'
export type WritingSkillSource = 'builtin' | 'user' | 'project'
export type WritingSkillCompatibilityReason =
  | 'relative-reference'
  | 'script-dependency'
  | 'hook-dependency'
  | 'subagent-dependency'
  | 'tool-dependency'
  | 'content-too-large'
  | 'bundle-damaged'
  | 'invalid-directory-name'
  | 'language-mismatch'

export interface WritingSkillMetadata {
  name: string
  displayName?: string
  description: string
  version?: string
  language: WritingSkillLanguage
  stage?: WritingSkillStage
  stages?: readonly WritingSkillStage[]
}

export interface WritingSkillInspection {
  metadata: WritingSkillMetadata
  content: string
  compatible: boolean
  reasons: WritingSkillCompatibilityReason[]
  suggestedStage: WritingSkillStage
  utf8Bytes: number
}

export interface WritingSkillPackageInspection extends WritingSkillInspection {
  content: string
  bundledFiles: string[]
  unbundledReferences: string[]
}

export type WritingSkillFileReader = (relativePath: string) => string | undefined

export interface LocalWritingSkillInspectOptions {
  readFile?: WritingSkillFileReader
  fallbackName?: string
}

export interface WritingSkillBundledFile {
  path: string
  content: string
}

export type InstalledWritingSkillBundle =
  | { status: 'none' }
  | { status: 'intact'; files: WritingSkillBundledFile[] }
  | { status: 'damaged' }

export interface GitHubWritingSkillLocation {
  owner: string
  repo: string
  ref?: string
  path: string
  sourceUrl: string
}

export interface RemoteWritingSkillInspection extends Omit<WritingSkillInspection, 'content'> {
  sourceUrl: string
  resolvedUrl: string
  contentSha256: string
}

export type LocalWritingSkillSourceKind = 'file' | 'folder'

export interface LocalWritingSkillInspection extends Omit<WritingSkillPackageInspection, 'content'> {
  candidateId: string
  sourceKind: LocalWritingSkillSourceKind
  sourceName: string
  contentSha256: string
  skippedFiles: string[]
}

export type CustomWritingSkillScope = 'user' | 'project'

export interface InstalledWritingSkill {
  name: string
  directoryName?: string
  skillId?: string
  source: CustomWritingSkillScope
  version?: string
  language: WritingSkillLanguage
  compatible: true
  utf8Bytes: number
}

export interface WritingSkillBundleManifestEntry {
  path: string
  sha256: string
}

export const MAX_WRITING_SKILL_BYTES = 64 * 1024
export const MAX_WRITING_SKILL_SLUG_LENGTH = 80
export const MAX_WRITING_SKILL_HUMAN_NAME_LENGTH = 128
export const MAX_WRITING_SKILL_DIRECTORY_NAME_LENGTH = 128
export const MAX_WRITING_SKILL_SEGMENT_UTF16_UNITS = 128
export const MAX_WRITING_SKILL_SEGMENT_UTF8_BYTES = 200
export const WRITING_SKILL_BUNDLE_MANIFEST = '.pagekin-bundle.json'
export const WRITING_SKILL_NAME_PATTERN = /^(?:[\p{L}\p{N}_]|[\p{L}\p{N}_([（【《「『][\p{L}\p{M}\p{N}._\- ()（）【】《》「」『』·]*[\p{L}\p{M}\p{N}_\-)\]）】》」』])$/u
export const WRITING_SKILL_ID_PATTERN = /^(?:builtin|user|project):.+$/u
export const WRITING_SKILL_TEXT_EXTENSIONS = ['.md', '.markdown', '.txt'] as const
export const MAX_WRITING_SKILL_BUNDLED_FILES = 16

const UTF8_ENCODER = new TextEncoder()
const PATH_SEGMENT_PATTERN = /^(?:\.(?=[\p{L}\p{N}_]))?(?:[\p{L}\p{N}_]|[\p{L}\p{N}_([（【《「『][\p{L}\p{M}\p{N}._\- ()（）【】《》「」『』·]*[\p{L}\p{M}\p{N}_\-)\]）】》」』])$/u
const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/iu
const UNSAFE_UNICODE_CONTROL = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u
const FORBIDDEN_FS_CHARS = /[<>:"/\\|?*]/u

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength
}

export function canonicalWritingSkillPathKey(value: string): string {
  return value
    .replace(/\\/gu, '/')
    .split('/')
    .map(segment => segment.normalize('NFKC').toLowerCase())
    .join('/')
}

export interface WritingSkillPathCollisionSet {
  hasFile: (relativePath: string) => boolean
  hasConflict: (relativePath: string) => boolean
  tryAddFile: (relativePath: string) => boolean
  tryAddDirectory: (relativePath: string) => boolean
}

export function createWritingSkillPathCollisionSet(
  reservedFiles: readonly string[] = ['SKILL.md'],
): WritingSkillPathCollisionSet {
  const files = new Set<string>()
  const directories = new Set<string>()
  const addAncestors = (segments: readonly string[]) => {
    for (let index = 1; index < segments.length; index++) {
      directories.add(segments.slice(0, index).join('/'))
    }
  }
  const hasAncestorFile = (segments: readonly string[]) => {
    for (let index = 1; index < segments.length; index++) {
      if (files.has(segments.slice(0, index).join('/'))) return true
    }
    return false
  }
  const tryAddFile = (relativePath: string): boolean => {
    const key = canonicalWritingSkillPathKey(relativePath)
    const segments = key.split('/')
    if (!key || files.has(key) || directories.has(key) || hasAncestorFile(segments)) {
      return false
    }
    addAncestors(segments)
    files.add(key)
    return true
  }
  const tryAddDirectory = (relativePath: string): boolean => {
    const key = canonicalWritingSkillPathKey(relativePath)
    const segments = key.split('/')
    if (!key || files.has(key) || hasAncestorFile(segments)) {
      return false
    }
    addAncestors(segments)
    directories.add(key)
    return true
  }
  for (const reserved of reservedFiles) {
    tryAddFile(reserved)
  }
  return {
    hasFile: relativePath => files.has(canonicalWritingSkillPathKey(relativePath)),
    hasConflict: (relativePath) => {
      const key = canonicalWritingSkillPathKey(relativePath)
      const segments = key.split('/')
      return !key || files.has(key) || directories.has(key) || hasAncestorFile(segments)
    },
    tryAddFile,
    tryAddDirectory,
  }
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function passesSafeSegmentChecks(
  segment: string,
  allowLeadingDot: boolean,
  rejectWindowsDeviceNames = true,
): boolean {
  if (
    typeof segment !== 'string'
    || segment.length === 0
    || segment.length > MAX_WRITING_SKILL_SEGMENT_UTF16_UNITS
    || hasLoneSurrogate(segment)
    || segment !== segment.normalize('NFC')
    || Array.from(segment).length > MAX_WRITING_SKILL_DIRECTORY_NAME_LENGTH
    || utf8ByteLength(segment) > MAX_WRITING_SKILL_SEGMENT_UTF8_BYTES
    || segment === '.'
    || segment === '..'
    || segment.includes('  ')
    || segment.endsWith('.')
    || segment.endsWith(' ')
    || UNSAFE_UNICODE_CONTROL.test(segment)
    || FORBIDDEN_FS_CHARS.test(segment)
    || (rejectWindowsDeviceNames && WINDOWS_RESERVED_SEGMENT.test(segment))
  ) return false
  const pattern = allowLeadingDot ? PATH_SEGMENT_PATTERN : WRITING_SKILL_NAME_PATTERN
  if (!pattern.test(segment)) return false
  const nfkc = segment.normalize('NFKC')
  return Boolean(
    nfkc
    && nfkc !== '.'
    && nfkc !== '..'
    && (allowLeadingDot || !nfkc.startsWith('.'))
    && !/^\s/u.test(nfkc)
    && !/[.\s]$/u.test(nfkc)
    && !FORBIDDEN_FS_CHARS.test(nfkc)
    && !UNSAFE_UNICODE_CONTROL.test(nfkc)
    && (!rejectWindowsDeviceNames || !WINDOWS_RESERVED_SEGMENT.test(nfkc)),
  )
}

export function isValidWritingSkillDirectoryName(name: string): boolean {
  return passesSafeSegmentChecks(name, false, true)
}

export function isValidWritingSkillHumanName(name: string): boolean {
  if (typeof name !== 'string') return false
  const trimmed = name.trim()
  return trimmed.length > 0
    && Array.from(trimmed).length <= MAX_WRITING_SKILL_HUMAN_NAME_LENGTH
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(trimmed)
}

export function formatWritingSkillFrontmatterScalar(value: string): string {
  const cleaned = value.replace(/\r?\n/gu, ' ').trim()
  if (!cleaned.includes('"') && !cleaned.includes('\\')) return `"${cleaned}"`
  if (!cleaned.includes("'")) return `'${cleaned}'`
  return `"${cleaned.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`
}

export function isValidWritingSkillPathSegment(segment: string): boolean {
  return passesSafeSegmentChecks(segment, true, true)
}

function isValidGitHubUrlSegment(segment: string): boolean {
  return passesSafeSegmentChecks(segment, true, false)
}

function trimSlugEdges(value: string): string {
  return value
    .replace(/^[.\-\s)\]）】》」』·]+/u, '')
    .replace(/[.\-\s([（【《「『·]+$/u, '')
}

function foldNfkcUnsafeSlugCodePoints(value: string): string {
  let out = ''
  for (const ch of value) {
    const nfkc = ch.normalize('NFKC')
    if (
      nfkc !== ch
      && (/[.\s]$/u.test(nfkc) || /^\s/u.test(nfkc) || FORBIDDEN_FS_CHARS.test(nfkc) || UNSAFE_UNICODE_CONTROL.test(nfkc))
    ) {
      out += nfkc
    } else {
      out += ch
    }
  }
  return out
}

function trimHeadForSuffix(value: string, suffix = ''): string {
  const maxCodePoints = Math.max(0, MAX_WRITING_SKILL_SLUG_LENGTH - Array.from(suffix).length)
  const maxUtf16 = Math.max(0, MAX_WRITING_SKILL_SEGMENT_UTF16_UNITS - suffix.length)
  const maxUtf8 = Math.max(0, MAX_WRITING_SKILL_SEGMENT_UTF8_BYTES - utf8ByteLength(suffix))
  let codePoints = 0
  let utf16 = 0
  let utf8 = 0
  let head = ''
  for (const ch of value) {
    const nextCodePoints = codePoints + 1
    const nextUtf16 = utf16 + ch.length
    const nextUtf8 = utf8 + utf8ByteLength(ch)
    if (nextCodePoints > maxCodePoints || nextUtf16 > maxUtf16 || nextUtf8 > maxUtf8) break
    codePoints = nextCodePoints
    utf16 = nextUtf16
    utf8 = nextUtf8
    head += ch
  }
  return trimSlugEdges(head)
}

export function deriveWritingSkillDirectoryName(
  preferredName: string,
  existingNames?: Iterable<string>,
): string {
  const normalized = foldNfkcUnsafeSlugCodePoints(
    (typeof preferredName === 'string' ? preferredName : '')
      .normalize('NFC')
      .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]+/gu, '')
      .trim(),
  )
  let slug = trimSlugEdges(
    normalized
      .replace(/\s*[^\p{L}\p{M}\p{N}._\- ()（）【】《》「」『』·]+\s*/gu, '-')
      .replace(/ {2,}/gu, ' ')
      .replace(/-{2,}/gu, '-'),
  )
  slug = trimHeadForSuffix(slug)
  if (slug && (WINDOWS_RESERVED_SEGMENT.test(slug) || WINDOWS_RESERVED_SEGMENT.test(slug.normalize('NFKC')))) {
    slug = trimHeadForSuffix(`skill-${slug.normalize('NFKC')}`)
  }
  const base = slug && isValidWritingSkillDirectoryName(slug) ? slug : 'skill'
  if (!existingNames) return base
  const taken = new Set(Array.from(existingNames, item => canonicalWritingSkillPathKey(String(item))))
  if (!taken.has(canonicalWritingSkillPathKey(base))) return base
  for (let index = 2; ; index++) {
    const suffix = `-${index}`
    const head = trimHeadForSuffix(base, suffix) || 'skill'
    const candidate = isValidWritingSkillDirectoryName(`${head}${suffix}`) ? `${head}${suffix}` : `skill${suffix}`
    if (!taken.has(canonicalWritingSkillPathKey(candidate))) {
      return candidate
    }
  }
}

export function parseWritingSkillBundleManifest(rawJson: string): WritingSkillBundleManifestEntry[] | null {
  let manifest: unknown
  try {
    manifest = JSON.parse(rawJson)
  } catch {
    return null
  }
  if (!manifest || typeof manifest !== 'object' || (manifest as { version?: unknown }).version !== 1) return null
  const files = (manifest as { files?: unknown }).files
  if (!Array.isArray(files) || files.length > MAX_WRITING_SKILL_BUNDLED_FILES) return null
  const seen = createWritingSkillPathCollisionSet(['SKILL.md'])
  const entries: WritingSkillBundleManifestEntry[] = []
  for (const entry of files) {
    const { path: relative, sha256: digest } = (entry ?? {}) as { path?: unknown; sha256?: unknown }
    if (typeof relative !== 'string' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) return null
    const segments = relative.split('/')
    if (segments.length === 0 || segments.some(part => !isValidWritingSkillDirectoryName(part))) return null
    if (!WRITING_SKILL_TEXT_EXTENSIONS.some(extension => relative.toLowerCase().endsWith(extension))) return null
    if (!seen.tryAddFile(relative)) return null
    entries.push({ path: relative, sha256: digest })
  }
  return entries
}

export function isValidWritingSkillId(skillId: string): boolean {
  return parseWritingSkillId(skillId) !== null
}

export function parseWritingSkillId(skillId: string): { source: WritingSkillSource; name: string } | null {
  if (typeof skillId !== 'string' || !WRITING_SKILL_ID_PATTERN.test(skillId)) return null
  const separator = skillId.indexOf(':')
  const source = skillId.slice(0, separator) as WritingSkillSource
  const name = skillId.slice(separator + 1)
  if (!isValidWritingSkillDirectoryName(name)) return null
  return { source, name }
}

export function writingSkillSupportsLanguage(
  skillLanguage: WritingSkillLanguage,
  writingLanguage: WritingLanguage,
): boolean {
  return skillLanguage === 'bilingual' || skillLanguage === writingLanguage
}

export type LegacyFrontmatterResolution<T> =
  | { readonly status: 'matched'; readonly item: T }
  | { readonly status: 'ambiguous'; readonly matches: readonly T[] }
  | { readonly status: 'missing' }

export function resolveUniqueLegacyFrontmatterMatch<T>(
  candidates: readonly T[],
  frontmatterNameOf: (candidate: T) => string,
  targetName: string,
): LegacyFrontmatterResolution<T> {
  const normalizedTarget = targetName.normalize('NFC')
  const matches = candidates.filter(candidate => frontmatterNameOf(candidate).normalize('NFC') === normalizedTarget)
  if (matches.length === 1) return { status: 'matched', item: matches[0] }
  if (matches.length > 1) return { status: 'ambiguous', matches }
  return { status: 'missing' }
}

function stripTrailingYamlComment(value: string): string {
  let quote: '"' | "'" | null = null
  for (let index = 0; index < value.length; index++) {
    const ch = value[index]
    if (quote === '"') {
      if (ch === '\\') {
        index++
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (value[index + 1] === "'") {
          index++
        } else {
          quote = null
        }
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (index === 0 || /\s/u.test(value[index - 1] ?? ''))) {
      return value.slice(0, index).trim()
    }
  }
  return value.trim()
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/gu, '$1')
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

const FRONTMATTER_KEY_ALIASES: Readonly<Record<string, string>> = {
  name: 'name',
  '名称': 'name',
  display_name: 'display_name',
  'display-name': 'display-name',
  '显示名称': 'display_name',
  '标题': 'display_name',
  description: 'description',
  '描述': 'description',
  '简介': 'description',
  '说明': 'description',
  language: 'language',
  '语言': 'language',
  stage: 'stage',
  stages: 'stage',
  '阶段': 'stage',
  '适用阶段': 'stage',
  version: 'version',
  '版本': 'version',
  'allowed-tools': 'allowed-tools',
  allowed_tools: 'allowed_tools',
  tools: 'tools',
  '工具': 'tools',
  '允许工具': 'allowed-tools',
  mcp: 'mcp',
  hooks: 'hooks',
  '钩子': 'hooks',
  scripts: 'scripts',
  '脚本': 'scripts',
  'sub-agents': 'sub-agents',
  subagents: 'subagents',
  '子代理': 'subagents',
  '子智能体': 'subagents',
}

function parseFrontmatter(raw: string): { fields: Record<string, string>; content: string } {
  const source = raw.replace(/^\uFEFF/u, '')
  const match = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/)
  if (!match) return { fields: {}, content: source.trim() }
  const fields: Record<string, string> = {}
  const lines = match[1].split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const field = lines[index].match(/^(\s*)([^:#：\s][^:：]*)([:：])\s*(.*)$/u)
    if (!field) continue
    const keyIndent = field[1].length
    const rawKey = field[2].trim().toLowerCase()
    const separator = field[3]
    const aliased = Object.hasOwn(FRONTMATTER_KEY_ALIASES, rawKey) ? FRONTMATTER_KEY_ALIASES[rawKey] : undefined
    if (separator === '：' && !aliased) continue
    const key = aliased ?? rawKey
    const rawValue = field[4].trim()
    const blockStyle = rawValue.match(/^([>|])[+-0-9]*(?:\s+#.*)?$/u)?.[1]
    if (!blockStyle) {
      if (key === 'stage' && (!rawValue || rawValue.startsWith('#'))) {
        const items: string[] = []
        while (index + 1 < lines.length) {
          const nextLine = lines[index + 1]!
          const trimmedNext = nextLine.trim()
          if (!trimmedNext || trimmedNext.startsWith('#')) {
            index++
            continue
          }
          const nextIndent = nextLine.length - nextLine.trimStart().length
          if (nextIndent < keyIndent || !/^-\s+/u.test(trimmedNext)) break
          const rawItem = trimmedNext.slice(1).trim()
          const item = unquote(stripTrailingYamlComment(rawItem))
          if (item) items.push(item)
          index++
        }
        fields[key] = items.join(', ')
        continue
      }
      fields[key] = unquote(key === 'stage' ? stripTrailingYamlComment(rawValue) : rawValue)
      continue
    }
    const block: string[] = []
    while (index + 1 < lines.length) {
      const nextLine = lines[index + 1]!
      if (!nextLine.trim()) {
        block.push('')
        index++
        continue
      }
      const nextIndent = nextLine.length - nextLine.trimStart().length
      if (nextIndent <= keyIndent) break
      block.push(nextLine.trim())
      index++
    }
    while (block.length > 0 && block[block.length - 1] === '') block.pop()
    fields[key] = blockStyle === '>'
      ? block.filter(Boolean).join(' ')
      : block.join('\n').trim()
  }
  return { fields, content: source.slice(match[0].length).trim() }
}

const LINK_TARGET = /\]\(\s*(<?)((?:[^()\s>]+|\([^()\s>]*\))+)/g
const LINK_DEFINITION = /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(<?)([^\s>]+)/gm
const BARE_REFERENCE = /(?:^|(?<!\])\(|[\s`'"（【《「『“‘])((?:\$\{skill_dir\}[/\\])?(?:references?|assets?)[/\\](?:[^\s`'"()，。、；：！？”’]+|\([^\s`'"()，。、；：！？”’]*\))+)/gim
const SKILL_DIR_REFERENCE = /\$\{skill_dir\}(?:[/\\](?:[^\s`'"()，。、；：！？”’]+|\([^\s`'"()，。、；：！？”’]*\))+)?/gi

const DIRECTORY_REFERENCE = /^(?:\.\.?[/\\]|(?:references?|assets?)[/\\])|\$\{skill_dir\}/i
const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['(', ')'],
  ['[', ']'],
  ['（', '）'],
  ['【', '】'],
  ['《', '》'],
  ['「', '」'],
  ['『', '』'],
]
const OPEN_BRACKET_PAIR_INDEX = new Map<string, number>(
  BRACKET_PAIRS.map(([open], index) => [open, index]),
)
const CLOSE_BRACKET_PAIR_INDEX = new Map<string, number>(
  BRACKET_PAIRS.map(([, close], index) => [close, index]),
)
const TRAILING_REFERENCE_PUNCTUATION = new Set([
  '.', ',', ';', ':', '!', '?', '。', '，', '、', '；', '：', '！', '？', '”', '’',
])

function stripTrailingReferencePunctuation(value: string): string {
  const openCounts = new Array<number>(BRACKET_PAIRS.length).fill(0)
  const closeCounts = new Array<number>(BRACKET_PAIRS.length).fill(0)
  for (let index = 0; index < value.length; index++) {
    const ch = value[index] ?? ''
    const openPair = OPEN_BRACKET_PAIR_INDEX.get(ch)
    if (openPair !== undefined) {
      openCounts[openPair] = (openCounts[openPair] ?? 0) + 1
      continue
    }
    const closePair = CLOSE_BRACKET_PAIR_INDEX.get(ch)
    if (closePair !== undefined) {
      closeCounts[closePair] = (closeCounts[closePair] ?? 0) + 1
    }
  }
  let end = value.length
  while (end > 0) {
    const ch = value[end - 1] ?? ''
    if (TRAILING_REFERENCE_PUNCTUATION.has(ch)) {
      end--
      continue
    }
    const closePair = CLOSE_BRACKET_PAIR_INDEX.get(ch)
    if (closePair !== undefined && (closeCounts[closePair] ?? 0) > (openCounts[closePair] ?? 0)) {
      closeCounts[closePair] = (closeCounts[closePair] ?? 0) - 1
      end--
      continue
    }
    break
  }
  return end === value.length ? value : value.slice(0, end)
}

interface SkillReference {
  path: string
  blocking: boolean
}

function referencedPaths(text: string): SkillReference[] {
  const found: Array<SkillReference & { at: number }> = []
  for (const match of [...text.matchAll(LINK_TARGET), ...text.matchAll(LINK_DEFINITION)]) {
    const [, angled, path] = match
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(path)) continue
    const blocking = angled ? /\$\{skill_dir\}/i.test(path) : DIRECTORY_REFERENCE.test(path)
    found.push({ at: match.index, path, blocking })
  }
  for (const match of text.matchAll(BARE_REFERENCE)) found.push({ at: match.index, path: match[1], blocking: true })
  for (const match of text.matchAll(SKILL_DIR_REFERENCE)) found.push({ at: match.index, path: match[0], blocking: true })
  return found.sort((left, right) => left.at - right.at).map(({ path, blocking }) => ({ path, blocking }))
}

function resolveReference(reference: string, baseSegments: string[]): string | null {
  const fromRoot = /^\$\{skill_dir\}/i.test(reference)
  const cleaned = stripTrailingReferencePunctuation(
    reference
      .normalize('NFC')
      .replace(/^\$\{skill_dir\}[/\\]?/i, '')
      .replace(/[#?].*$/, ''),
  )
    .replace(/\\/g, '/')
    .trim()
  if (!cleaned) return null
  const segments = fromRoot ? [] : [...baseSegments]
  for (const part of cleaned.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!segments.length) return null
      segments.pop()
      continue
    }
    if (!isValidWritingSkillDirectoryName(part)) return null
    segments.push(part)
  }
  const resolved = segments.join('/')
  return WRITING_SKILL_TEXT_EXTENSIONS.some(extension => resolved.toLowerCase().endsWith(extension)) ? resolved : null
}

function bundleReferencedFiles(body: string, readFile: WritingSkillFileReader | undefined): {
  files: WritingSkillBundledFile[]
  blocked: boolean
  unbundled: string[]
} {
  const files: WritingSkillBundledFile[] = []
  const unbundled = new Set<string>()
  const included = createWritingSkillPathCollisionSet(['SKILL.md'])
  const queue = referencedPaths(body).map(reference => ({ ...reference, base: [] as string[] }))
  let blocked = false
  while (queue.length) {
    const { path: reference, blocking, base } = queue.shift()!
    const explicit = /^\.\.?[/\\]/.test(reference)
    const candidates = [...new Set([resolveReference(reference, base), explicit ? null : resolveReference(reference, [])])]
      .filter((candidate): candidate is string => candidate !== null)
    let bundled: WritingSkillBundledFile | undefined
    let alreadyIncluded = false
    for (const path of candidates) {
      if (included.hasFile(path)) {
        alreadyIncluded = true
        break
      }
      if (included.hasConflict(path)) continue
      const content = readFile?.(path)
      if (content !== undefined) {
        bundled = { path, content }
        break
      }
    }
    if (alreadyIncluded) continue
    if (!bundled || files.length >= MAX_WRITING_SKILL_BUNDLED_FILES || !included.tryAddFile(bundled.path)) {
      const shown = reference.replace(/[#?].*$/, '')
      if (blocking) blocked = true
      else if (shown) unbundled.add(shown)
      continue
    }
    files.push({ path: bundled.path, content: bundled.content.trim() })
    const directory = bundled.path.split('/').slice(0, -1)
    queue.push(...referencedPaths(bundled.content).map(reference => ({ ...reference, base: directory })))
  }
  return { files, blocked, unbundled: [...unbundled] }
}

const LANGUAGE_ALIASES: Readonly<Record<string, WritingSkillLanguage>> = {
  'en-us': 'en-US',
  en_us: 'en-US',
  en: 'en-US',
  english: 'en-US',
  '英文': 'en-US',
  '英语': 'en-US',
  'zh-cn': 'zh-CN',
  zh_cn: 'zh-CN',
  'zh-hans': 'zh-CN',
  zh: 'zh-CN',
  chinese: 'zh-CN',
  '中文': 'zh-CN',
  '简体中文': 'zh-CN',
  '汉语': 'zh-CN',
  bilingual: 'bilingual',
  all: 'bilingual',
  '双语': 'bilingual',
  '中英': 'bilingual',
  '中英文': 'bilingual',
}

const STAGE_ALIASES: Readonly<Record<string, WritingSkillStage>> = {
  planning: 'planning',
  '设定': 'planning',
  '规划': 'planning',
  '大纲': 'planning',
  '架构': 'planning',
  '设定与规划': 'planning',
  drafting: 'drafting',
  '正文': 'drafting',
  '写作': 'drafting',
  '初稿': 'drafting',
  '写稿': 'drafting',
  '章节正文': 'drafting',
  review: 'review',
  '审稿': 'review',
  '审阅': 'review',
  '检查': 'review',
  'ai审稿': 'review',
  'ai 审稿': 'review',
  refinement: 'refinement',
  '修稿': 'refinement',
  '润色': 'refinement',
  '改写': 'refinement',
  '推敲': 'refinement',
  '修稿与定稿前润色': 'refinement',
}

const ALL_STAGE_ALIASES = new Set(['all', '全部', '全阶段', '通用'])
const STAGE_LIST_SEPARATOR = /[,，、;/／|+&]+| and |和/iu

function normalizedLanguage(value: string | undefined): WritingSkillLanguage {
  const normalized = value?.trim().toLowerCase()
  return (normalized && Object.hasOwn(LANGUAGE_ALIASES, normalized)) ? LANGUAGE_ALIASES[normalized] : 'bilingual'
}

function normalizedStages(value: string | undefined): WritingSkillStage[] {
  const trimmed = value?.trim()
  if (!trimmed) return []
  const lower = trimmed.toLowerCase()
  if (Object.hasOwn(STAGE_ALIASES, lower)) return [STAGE_ALIASES[lower]]
  if (ALL_STAGE_ALIASES.has(lower)) return [...WRITING_SKILL_STAGES]

  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1).trim()
    : trimmed
  if (!unwrapped) return []

  const parts = unwrapped
    .replace(/\s+/gu, ' ')
    .split(STAGE_LIST_SEPARATOR)
    .map(part => unquote(part).trim().toLowerCase())
    .filter(Boolean)
  if (parts.length === 0) return []

  const matched = new Set<WritingSkillStage>()
  for (const part of parts) {
    if (ALL_STAGE_ALIASES.has(part)) {
      for (const stage of WRITING_SKILL_STAGES) matched.add(stage)
      continue
    }
    if (!Object.hasOwn(STAGE_ALIASES, part)) return []
    matched.add(STAGE_ALIASES[part])
  }
  return WRITING_SKILL_STAGES.filter(stage => matched.has(stage))
}

export function writingSkillSuggestedStages(
  inspection: Pick<WritingSkillInspection, 'metadata' | 'suggestedStage'>,
): readonly WritingSkillStage[] {
  const explicit = inspection.metadata.stages
  return explicit && explicit.length > 0 ? explicit : [inspection.suggestedStage]
}

const NON_AGENT_CHINESE_TOOL_SUFFIX = /(?:叙事|修辞|文学|写作|创作|描写|表达|表现|语言|剧情|情节|戏剧|烘托|铺垫|日常|交通|通讯|作案|防身|劳动|生产|照明|计时|测量|农家|随身)工具$/u
const CHINESE_METAPHOR_BRIDGE = /(?:作为|当作|当成|充当|视为|沦为|变成|成为|化作)/u

function hasChineseToolDependency(content: string): boolean {
  for (const match of content.matchAll(/(?:调用|使用)([^\n，。！？；：]{0,24})工具(?!人|箱)/gu)) {
    const verb = match[0].slice(0, 2)
    const between = match[1] ?? ''
    if (NON_AGENT_CHINESE_TOOL_SUFFIX.test(`${between}工具`)) continue
    if (verb === '使用' && CHINESE_METAPHOR_BRIDGE.test(between)) continue
    return true
  }
  return false
}

function hasChineseScriptDependency(content: string): boolean {
  return /(?<!像|像在|如同|仿佛)运行[^\n，。！？；：]{0,12}脚本/u.test(content)
}

function suggestedStage(explicitStages: readonly WritingSkillStage[], fields: Record<string, string>, content: string): WritingSkillStage {
  if (explicitStages.length > 0) return explicitStages[0]
  const searchable = `${fields.name ?? ''} ${fields.description ?? ''} ${content.slice(0, 1000)}`.toLowerCase()
  if (/review|critique|审稿|审阅|检查/.test(searchable)) return 'review'
  if (/refin|polish|prose|润色|修稿|改写/.test(searchable)) return 'refinement'
  if (/plan|outline|architect|规划|大纲|设定/.test(searchable)) return 'planning'
  return 'drafting'
}

function citesSkillDirectory(content: string): boolean {
  return /\]\(\s*(?:\.\.?[/\\]|(?:references?|assets?)[/\\])/i.test(content)
    || /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(?:\.\.?[/\\]|(?:references?|assets?)[/\\])/im.test(content)
    || /(?:^|[\s`'"(（【《「『“‘])(?:references?|assets?)[/\\][^\s`'")，。、；：！？”’]+/im.test(content)
    || /\$\{skill_dir\}/i.test(content)
}

function inspectSkill(raw: string, parsed: {
  fields: Record<string, string>
  body: string
  files: WritingSkillBundledFile[]
  relativeReference: boolean
  fallbackName?: string
}): WritingSkillInspection {
  const { fields, body: skillBody, files } = parsed
  const name = fields.name?.trim() || parsed.fallbackName || 'unnamed-writing-skill'
  const reasons = new Set<WritingSkillCompatibilityReason>()
  const content = [skillBody, ...files.map(file => `---\n\n## ${file.path}\n\n${file.content}`)].join('\n\n')
  const utf8Bytes = new TextEncoder().encode(content).byteLength
  const body = content.toLowerCase()
  const declaredCapabilities = Object.keys(fields).join(' ')

  if (new TextEncoder().encode(raw).byteLength > MAX_WRITING_SKILL_BYTES || utf8Bytes > MAX_WRITING_SKILL_BYTES) {
    reasons.add('content-too-large')
  }
  if (parsed.relativeReference) reasons.add('relative-reference')
  if (/(?:^|[\s`'"(])scripts?[/\\][^\s`'")]+/im.test(content)
    || /\b(?:run|execute)\s+(?:the\s+)?script\b/i.test(content)
    || hasChineseScriptDependency(content)) reasons.add('script-dependency')
  if (/(?:^|[\s`'"(])hooks?[/\\][^\s`'")]+/im.test(content)
    || /\b(?:install|run|execute)\s+(?:the\s+)?hook\b/i.test(content)
    || /安装.{0,12}钩子/.test(content)) reasons.add('hook-dependency')
  if (/\bsub-?agents?\b|\bdelegate\b.{0,30}\bagents?\b|子代理|子智能体/.test(body)) {
    reasons.add('subagent-dependency')
  }
  if (/\ballowed[-_ ]?tools?\b|\btools?\b|\bmcp\b|\bhooks?\b|\bscripts?\b|\bsub-?agents?\b/.test(declaredCapabilities)
    || /\b(?:use|call|invoke)\s+(?:the\s+)?[a-z0-9_-]+\s+tools?\b/i.test(content)
    || hasChineseToolDependency(content)) reasons.add('tool-dependency')

  const explicitStages = normalizedStages(fields.stage)
  const stage = suggestedStage(explicitStages, fields, content)
  return {
    metadata: {
      name,
      displayName: fields.display_name || fields['display-name'],
      description: fields.description || `Writing skill: ${name}`,
      version: fields.version,
      language: normalizedLanguage(fields.language),
      stage: explicitStages[0],
      ...(explicitStages.length > 1 ? { stages: explicitStages } : {}),
    },
    content,
    compatible: reasons.size === 0,
    reasons: [...reasons],
    suggestedStage: stage,
    utf8Bytes,
  }
}

export function inspectWritingSkillMarkdown(raw: string, fallbackName?: string): WritingSkillInspection {
  if (typeof raw !== 'string') throw new Error('SKILL.md content must be text')
  const { fields, content } = parseFrontmatter(raw)
  return inspectSkill(raw, { fields, body: content, files: [], relativeReference: citesSkillDirectory(content), fallbackName })
}

export function inspectLocalWritingSkill(raw: string, options: LocalWritingSkillInspectOptions = {}): WritingSkillPackageInspection {
  if (typeof raw !== 'string') throw new Error('SKILL.md content must be text')
  const { fields, content: body } = parseFrontmatter(raw)
  const bundle = bundleReferencedFiles(body, options.readFile)
  return {
    ...inspectSkill(raw, { fields, body, files: bundle.files, relativeReference: bundle.blocked, fallbackName: options.fallbackName }),
    bundledFiles: bundle.files.map(file => file.path),
    unbundledReferences: bundle.unbundled,
  }
}

export function inspectInstalledWritingSkill(raw: string, bundle: InstalledWritingSkillBundle, fallbackName?: string): WritingSkillInspection {
  if (bundle.status === 'none') return inspectWritingSkillMarkdown(raw, fallbackName)
  if (typeof raw !== 'string') throw new Error('SKILL.md content must be text')
  const { fields, content: body } = parseFrontmatter(raw)
  const files = bundle.status === 'intact' ? bundle.files.map(file => ({ path: file.path, content: file.content.trim() })) : []
  const listed = new Map(files.map(file => [canonicalWritingSkillPathKey(file.path), file.content]))
  const references = bundleReferencedFiles(body, relativePath => listed.get(canonicalWritingSkillPathKey(relativePath)))
  const inspection: WritingSkillPackageInspection = {
    ...inspectSkill(raw, { fields, body, files, relativeReference: references.blocked, fallbackName }),
    bundledFiles: files.map(file => file.path),
    unbundledReferences: references.unbundled,
  }
  return bundle.status === 'damaged'
    ? { ...inspection, compatible: false, reasons: [...inspection.reasons, 'bundle-damaged'] }
    : inspection
}

export type GitHubSkillUrlProblem = 'paste-skill' | 'not-url' | 'https-only' | 'github-only' | 'not-skill-md' | UrlPart
type UrlPart = 'owner' | 'repository' | 'branch' | 'path'
type Reject = (problem: GitHubSkillUrlProblem) => Error

function decodeUriPart(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function safePart(value: string, part: UrlPart, reject: Reject): string {
  const decoded = decodeUriPart(value)
  if (decoded === null || decoded !== decoded.normalize('NFC') || !isValidGitHubUrlSegment(decoded)) throw reject(part)
  return decoded
}

function safePath(parts: string[], reject: Reject): string {
  const decoded = parts.map(part => safePart(part, 'path', reject)).join('/')
  if (!decoded || !WRITING_SKILL_TEXT_EXTENSIONS.some(extension => decoded.toLowerCase().endsWith(extension))) {
    throw reject('not-skill-md')
  }
  return decoded
}

export function parseGitHubWritingSkillUrl(value: string, reject: Reject): GitHubWritingSkillLocation {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw reject('not-url')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw reject('https-only')
  const parts = url.pathname.split('/').filter(Boolean)

  if (url.hostname === 'raw.githubusercontent.com') {
    if (parts.length < 4) throw reject('paste-skill')
    return {
      owner: safePart(parts[0], 'owner', reject),
      repo: safePart(parts[1].replace(/\.git$/i, ''), 'repository', reject),
      ref: safePart(parts[2], 'branch', reject),
      path: safePath(parts.slice(3), reject),
      sourceUrl: url.toString(),
    }
  }
  if (url.hostname !== 'github.com') throw reject('github-only')
  if (parts.length < 2) throw reject('paste-skill')

  const owner = safePart(parts[0], 'owner', reject)
  const repo = safePart(parts[1].replace(/\.git$/i, ''), 'repository', reject)
  if (parts.length === 2) return { owner, repo, path: 'SKILL.md', sourceUrl: url.toString() }

  const kind = parts[2]
  if ((kind !== 'tree' && kind !== 'blob') || parts.length < 4) throw reject('paste-skill')
  const ref = safePart(parts[3], 'branch', reject)
  const targetParts = parts.slice(4)
  if (kind === 'tree') targetParts.push('SKILL.md')
  return { owner, repo, ref, path: safePath(targetParts, reject), sourceUrl: url.toString() }
}
