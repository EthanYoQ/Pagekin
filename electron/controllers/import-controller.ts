import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import { app } from 'electron'
import { handle } from '../ipc/handle'
import { showOpenDialogInLastDirectory } from '../utils/remembered-dialog'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import {
  ExternalFileGrantService,
  externalFileGrants,
} from '../services/external-file-grant-service'
import {
  ImportInspectionStore,
  importInspectionStore,
} from '../services/import-inspection-store'
import { ImportSourceIdentityRepository } from '../repositories/import-source-identity-repository'
import { loadApplicationImportSourceSecret } from '../services/import-source-identity-secret'
import { mainText } from '../i18n'
import { readFailureNote } from './external-file-read-failure'
import { registeredErrorCode, wireNote } from '../../src/i18n/app-errors'
import type { MessageKey } from '../../src/i18n/messages/en-US'
import type { FailureCode, NoteParams, WireFailure } from '../../src/shared/failure'
import {
  MAX_TEXT_BYTES,
  windowsSafeFileSystem,
  type WindowsSafeFileSystem,
} from '../security/windows-safe-file-system'
import {
  DEFAULT_IMPORT_RESOURCE_LIMITS,
  type ImportResourceLimits,
} from '../../src/shared/import-limits'
import type {
  ImportNovelFileSelectionRequest,
  ImportPurpose,
  ImportRunChapterInput,
  ImportSourceFileIdentity,
} from '../../src/shared/import-run'
import type { ProjectSessionContext } from '../../src/shared/ipc-channels'
import { countDraftUnits } from '../../src/shared/draft-units'
import { getCurrentProjectPath, getProjectDb } from '../database'
import { projectAccess } from '../services/project-access'
import { assertRequiredExpectedProjectPath } from '../utils/project-context'
import { ImportRunRepository } from '../repositories/import-run-repository'
import { extractReferenceModuleOptions } from '../repositories/import-run-module-options'
import {
  EPUB_MAX_ARCHIVE_ENTRIES,
  EPUB_MAX_ENTRY_BYTES,
  EPUB_MAX_EXTRACTED_BYTES,
  extractEpubChapters,
} from '../services/epub-extraction-service'
import { extractDocxText } from '../services/docx-extraction-service'
import { selectStyleSampleChaptersReport } from '../../src/shared/style-sample-selection'

const RE_CN_CHAPTER = /^第[一二三四五六七八九十百千零\d]+章[\s：:·—-]*(.*)/

const RE_EN_CHAPTER = /^Chapter\s+(\d+)[\s：:·—-]*(.*)/i

const RE_MD_HEADING = /^#{1,3}\s+(?:第[一二三四五六七八九十百千零\d]+章|Chapter\s+\d+)[\s：:·—-]*(.*)/i

const CHAPTER_PATTERNS = [RE_CN_CHAPTER, RE_EN_CHAPTER, RE_MD_HEADING]

const RE_CN_CHAPTER_PREFIX = /^第[一二三四五六七八九十百千零\d]+章/

const RE_EN_CHAPTER_HEADING = /^Chapter\s+\d+(?!\d)(?!\s*[,;])/i

const RE_CN_LEADING_PROSE_PUNCT = /^(?:[，；]|。(?!。*$))/

const RE_CN_PROSE_BODY_START = /^[\p{L}\p{N}\p{Pe}\p{Pf}]/u

const RE_CN_PROSE_PERIOD_END = /。[\p{Pe}\p{Pf}"']*$/u

const RE_PROLOGUE_NAME = /(?<!\S)(?:序章|序言|楔子|引子|前言|prologue)/iu
const RE_TITLE_SEPARATOR = /^[\s:：·、.－–—_｜《【「“"（(-]/u
const RE_SOURCE_SEPARATOR = /[_.－–—、·：:]|-(?=prologue\b|chapter\s+\d)|(?<![a-z])-|-(?![a-z])/iu
const RE_SOURCE_FRAME = /《[^《》]+》|【[^【】]+】|（[^（）]+）|\[[^[\]]+\]|\([^()]+\)/gu
const RE_CN_MODIFIER = /^\s*的/u
const RE_TEXT_SUBTITLE = /^\s*(?:[:：·]|[.-]\s)/u
const RE_TEXT_DASH = /^\s*[－–—]+/u
const RE_AUTHOR_CHAPTER = /第\s*([一二三四五六七八九十百千零〇\d]+)\s*章(?!的)|(?<!\S)Chapter\s+(\d+)(?![a-z\d])/iu
const RE_SOURCE_MARKER = new RegExp(RE_AUTHOR_CHAPTER.source + '|' + RE_PROLOGUE_NAME.source, 'giu')
const RE_ZERO = /^[零〇0]+$/u
const RE_MARKDOWN_PREFIX = /^#{1,6}\s+/u
const RE_SENTENCE_END = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*$/u

const IMPORT_GRANT_TTL_MS = 5 * 60 * 1000

export type ImportFileIdentityProvider = (filePath: string) => ImportSourceFileIdentity

function defaultFileIdentity(filePath: string): ImportSourceFileIdentity {
  const canonicalLocation = realpathSync.native(filePath)
  const stats = statSync(canonicalLocation, { bigint: true })
  return {
    canonicalLocation,
    ...(stats.ino === 0n
      ? {}
      : { fileIdentity: `dev:${stats.dev.toString()}:ino:${stats.ino.toString()}` }),
  }
}

function text(zhCNText: string, enUSText: string, jaJPText: string): string {
  return mainText(app.getLocale(), zhCNText, enUSText, jaJPText)
}

function selectedFileIdentity(fileIdentity: ImportFileIdentityProvider, filePath: string): ImportSourceFileIdentity {
  try {
    return fileIdentity(filePath)
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException).code
    throw errno === 'EPERM' || errno === 'EACCES' ? new Error('SECURE_FS_OPEN_FAILED') : error
  }
}

function tooLargeForRemainingTotal(error: unknown, remainingBytes: number): unknown {
  return remainingBytes < MAX_TEXT_BYTES && error instanceof Error && error.message === 'SECURE_FS_FILE_TOO_LARGE'
    ? new Error('IMPORT_SOURCE_BYTES_EXCEEDED')
    : error
}

type SelectionCopy = { key: MessageKey; params?: NoteParams }

const FIXED_SELECTION_COPY: Record<string, SelectionCopy['key']> = {
  AUTHOR_MANUSCRIPT_PROLOGUE: 'error.authorManuscriptPrologue',
  AUTHOR_MANUSCRIPT_CHAPTER_TOO_LARGE: 'error.authorManuscriptChapterTooLarge',
  EPUB_DRM_UNSUPPORTED: 'error.epubDrmUnsupported',
  EPUB_EXPANSION_LIMIT: 'error.epubExpansionLimit',
  EPUB_INVALID_ARCHIVE: 'error.epubInvalidArchive',
  DOCX_EXPANSION_LIMIT: 'error.docxExpansionLimit',
  DOCX_INVALID_ARCHIVE: 'error.docxInvalidArchive',
}

function selectionCopy(error: unknown, limits: ImportResourceLimits): SelectionCopy | undefined {
  const code = error instanceof Error ? error.message : ''
  const duplicate = /^AUTHOR_MANUSCRIPT_DUPLICATE_CHAPTER:(\d+)$/u.exec(code)
  if (duplicate) return { key: 'error.authorManuscriptDuplicateChapter', params: { number: Number(duplicate[1]) } }
  if (code === 'IMPORT_SOURCE_COUNT_EXCEEDED') return { key: 'error.importSourceCountExceeded', params: { max: limits.maxSourceFiles } }
  if (code === 'IMPORT_SOURCE_BYTES_EXCEEDED') {
    const megabytes = limits.maxTotalBytes / (1024 * 1024)
    return Number.isInteger(megabytes)
      ? { key: 'error.importSourceBytesExceededMb', params: { megabytes } }
      : { key: 'error.importSourceBytesExceeded', params: { bytes: limits.maxTotalBytes } }
  }
  const readFailure = readFailureNote(error)
  if (readFailure) return readFailure
  if (code === 'IMPORT_CHAPTER_COUNT_EXCEEDED') return { key: 'error.importChapterCountExceeded', params: { max: limits.maxChapters } }
  return Object.hasOwn(FIXED_SELECTION_COPY, code) ? { key: FIXED_SELECTION_COPY[code] } : undefined
}

function importSelectionFailure(error: unknown, limits: ImportResourceLimits): WireFailure {
  const copy = selectionCopy(error, limits)
  if (copy) return { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote(copy.key, copy.params) }
  const code = registeredErrorCode(error) as FailureCode | undefined
  if (code) return { code }
  console.error('[AI Novel IPC] dialog:select-novel-files 失败：', error)
  return { code: 'IMPORT_SOURCE_SELECTION_FAILED' }
}

function chineseNumToArabic(str: string, purpose: ImportPurpose): number {
  const map: Record<string, number> = {
    '零': 0, '一': 1, '二': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
    '十': 10, '百': 100, '千': 1000,
  }

  if (purpose === 'author-manuscript' && !/[十百千]/u.test(str)) {
    const digits = str.replace(/[一二三四五六七八九零]/gu, digit => String(map[digit]))
    return Number(digits)
  }
  const n = parseInt(str)
  if (!isNaN(n)) return n

  let result = 0
  let current = 0
  for (const ch of str) {
    const val = map[ch]
    if (val === undefined) continue
    if (val >= 10) {
      if (current === 0) current = 1
      current *= val
      result += current
      current = 0
    } else {
      current = val
    }
  }
  return result + current
}

function referenceChapterNumber(label: string): number | undefined {
  const cn = /第([一二三四五六七八九十百千零\d]+)章/.exec(label)
  if (cn) return chineseNumToArabic(cn[1], 'reference') || undefined
  return Number(/Chapter\s+(\d+)/i.exec(label)?.[1]) || undefined
}

function assertAuthorNumber(number: number | undefined): void {
  if (number === undefined) return
  if (number === 0) throw new Error('AUTHOR_MANUSCRIPT_PROLOGUE')
  if (!Number.isSafeInteger(number)) throw new Error('AUTHOR_MANUSCRIPT_CHAPTER_TOO_LARGE')
}

function markerNumber(marker: RegExpExecArray): number {
  return marker[1] ? chineseNumToArabic(marker[1].replaceAll('〇', '零'), 'author-manuscript') : Number(marker[2])
}

function* sourceSegments(label: string) {
  let offset = 0
  for (const frame of label.matchAll(RE_SOURCE_FRAME)) {
    yield label.slice(offset, frame.index)
    offset = frame.index + frame[0].length
  }
  yield label.slice(offset)
  for (const frame of label.matchAll(RE_SOURCE_FRAME)) {
    if (!RE_CN_MODIFIER.test(label.slice(frame.index + frame[0].length))) yield frame[0].slice(1, -1)
  }
}

interface SourceMarker {
  number: number
  prefix: string
  requiresSeries: boolean
}

function* sourceMarkers(title: string, source: 'filename' | 'page'): Generator<SourceMarker, void> {
  const raw = title.trim()
  const label = raw.replace(/^\d+[\s_.－–—、·：:-]+/u, '')
  for (const segment of sourceSegments(RE_ZERO.test(label) ? raw : label)) {
    if (RE_ZERO.test(segment.trim())) yield { number: 0, prefix: '', requiresSeries: false }
    for (const part of segment.split(RE_SOURCE_SEPARATOR)) {
      const text = part.trim()
      for (const marker of text.matchAll(RE_SOURCE_MARKER)) {
        const suffix = text.slice(marker.index + marker[0].length)
        const named = !marker[1] && !marker[2]
        if (named && suffix && (suffix.startsWith('-') || !RE_TITLE_SEPARATOR.test(suffix))) continue
        const number = named ? 0 : markerNumber(marker)
        const english = marker[2] !== undefined || /^prologue/iu.test(marker[0])
        const requiresSeries = marker.index > 0 && (english
          ? source === 'page' || number === 0 || !Number.isSafeInteger(number)
          : number === 0 && RE_CN_MODIFIER.test(suffix))
        yield { number, prefix: text.slice(0, marker.index), requiresSeries }
      }
    }
  }
}

function authorSourceNumbers(titles: string[], source: 'filename' | 'page'): Array<number | undefined> {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  const choices = titles.map(title => {
    const markers = sourceMarkers(title, source)
    const entry = markers.next()
    const first = entry.done ? undefined : entry.value
    const prefix = first?.prefix.trimEnd().toLowerCase()
    if (prefix) {
      if (seen.has(prefix)) repeated.add(prefix)
      seen.add(prefix)
    }
    return { first, prefix, markers }
  })
  return choices.map(({ first, prefix, markers }) => {
    if (!first?.requiresSeries || (prefix && repeated.has(prefix))) return first?.number
    for (const marker of markers) {
      if (!marker.requiresSeries) return marker.number
    }
    return undefined
  })
}

interface AuthorTextLabel {
  number: number
  title: string
  kind: 'heading' | 'series' | 'compactSentence' | 'sentence' | 'intro' | 'introSeries'
}

function authorTextLabel(line: string): AuthorTextLabel | undefined {
  const trimmed = line.trim()
  const label = trimmed.replace(RE_MARKDOWN_PREFIX, '')
  const markdown = label !== trimmed
  const named = RE_PROLOGUE_NAME.exec(label)
  if (named?.index === 0) {
    const suffix = label.slice(named[0].length)
    if (suffix && !RE_TITLE_SEPARATOR.test(suffix)) return undefined
    if (!suffix || markdown) return { number: 0, title: label, kind: 'heading' }
    const separated = RE_TEXT_SUBTITLE.test(suffix)
      || (RE_TEXT_DASH.test(suffix) && !RE_SENTENCE_END.test(suffix))
    return { number: 0, title: label, kind: separated ? 'intro' : 'introSeries' }
  }
  const marker = RE_AUTHOR_CHAPTER.exec(label)
  if (marker?.index !== 0) return undefined
  const suffix = label.slice(marker[0].length)
  const number = markerNumber(marker)
  const title = suffix.replace(/^[\s：:·—-]+/u, '').trim() || trimmed
  if (markdown || !suffix) return { number, title, kind: 'heading' }

  const caption = suffix.trimStart()
  if (marker[1] && RE_CN_LEADING_PROSE_PUNCT.test(caption)) return undefined
  if (marker[2] && !RE_EN_CHAPTER_HEADING.test(label)) return undefined
  if (!RE_CN_PROSE_BODY_START.test(caption)) return { number, title, kind: 'heading' }

  if (marker[1] && /\s/u.test(marker[0])) {
    if (RE_SENTENCE_END.test(caption)) return undefined
    return { number, title, kind: 'series' }
  }
  if (suffix === caption) {
    if (RE_CN_PROSE_PERIOD_END.test(caption)) return undefined
    return { number, title, kind: RE_SENTENCE_END.test(caption) ? 'compactSentence' : 'series' }
  }
  const sentence = marker[2] ? RE_SENTENCE_END.test(caption) : RE_CN_PROSE_PERIOD_END.test(caption)
  return { number, title, kind: sentence ? 'sentence' : 'heading' }
}

interface AuthorCandidate extends AuthorTextLabel {
  index: number
}

function nextExplicitHeading(lines: string[], start: number): AuthorCandidate | undefined {
  for (let index = start; index < lines.length; index++) {
    const label = authorTextLabel(lines[index])
    if (label?.kind === 'heading') return { ...label, index }
  }
  return undefined
}

function* authorAnchors(lines: string[], bookHeading: number, afterFirst: number) {
  const pending = new Map<number, AuthorCandidate>()
  let last: AuthorCandidate | undefined
  let left: number | undefined
  let right: AuthorCandidate | undefined
  for (const [index, line] of lines.entries()) {
    const label = authorTextLabel(line)
    if (!label) continue
    const { kind, number } = label
    const start = index === 0 || index === bookHeading
    if (kind === 'heading' || (start && kind === 'series')) {
      left = number
      right = nextExplicitHeading(lines, index + 1)
    } else if (kind === 'series' && left !== undefined && right && right.number > left) {
      if (number < left || number > right.number) continue
    }
    const intro = kind === 'intro' || kind === 'introSeries'
    if (intro && !start && (last || index !== afterFirst || RE_SENTENCE_END.test(lines[0].trim()))) continue
    if ((kind === 'compactSentence' && (!start || number > 1)) || (kind === 'sentence' && !start)) {
      const from = pending.get(number - 1)
      if (from && !pending.has(number)) pending.set(number, from)
      continue
    }
    const current = { ...label, index }
    const same = pending.get(number)
    const prior = same?.number === number ? same : pending.get(number - 1)
    if (kind === 'series' && !start && !prior) {
      pending.set(number, current)
      continue
    }
    if (prior && prior !== last) yield prior
    yield current
    last = current
    pending.clear()
    pending.set(number, current)
  }
}

function hasBody(lines: string[], start: number, end: number): boolean {
  for (let index = start; index < end; index++) {
    if (lines[index].trim()) return true
  }
  return false
}

function* intermediateTitles(lines: string[], left: AuthorCandidate, right: AuthorCandidate) {
  for (let index = left.index + 1; index < right.index; index++) {
    const label = authorTextLabel(lines[index])
    if ((label?.kind === 'sentence' || label?.kind === 'compactSentence')
      && label.number > left.number && label.number < right.number) {
      yield { ...label, index }
    }
  }
}

function completesSequence(
  lines: string[], left: AuthorCandidate, right: AuthorCandidate, supportedAtBothEnds: boolean,
): boolean {
  if (right.number <= left.number) return false
  if (right.number === left.number + 1) return true
  let prior = left
  let seenSentence = false
  for (const candidate of intermediateTitles(lines, left, right)) {
    if (candidate.number !== prior.number + 1) return false
    if (prior.kind === 'sentence' && !hasBody(lines, prior.index + 1, candidate.index)) return false
    if (candidate.kind === 'sentence') {
      if (seenSentence && !supportedAtBothEnds) return false
      seenSentence = true
    }
    prior = candidate
  }
  return prior.number + 1 === right.number
    && (prior.kind !== 'sentence' || hasBody(lines, prior.index + 1, right.index))
}

function* authorTextHeadings(lines: string[]) {
  const first = lines[0].trim()
  const afterFirst = lines.findIndex((line, index) => index > 0 && line.trim())
  const bookHeading = /^(?:#\s+\S|《[^《》]+》$)/u.test(first) && !authorTextLabel(first) ? afterFirst : -1
  const anchors = authorAnchors(lines, bookHeading, afterFirst)
  let previous: AuthorCandidate | undefined
  let current = anchors.next()
  let following = anchors.next()
  while (!current.done) {
    const left = current.value
    const right = following.done ? undefined : following.value
    current = following
    following = anchors.next()
    const after = following.done ? undefined : following.value
    const surrounded = previous?.number === left.number - 1
      && (previous.kind === 'heading' || previous.kind === 'series')
      && right !== undefined && after?.number === right.number + 1
    const continuous = right && completesSequence(lines, left, right, surrounded)

    if (left.kind === 'introSeries' && left.index !== bookHeading && right?.number !== 1) continue
    if (left.kind === 'compactSentence' && !continuous) continue
    if (left.kind === 'series' && left.index !== 0 && left.index !== bookHeading) {
      const follows = previous?.number === left.number - 1 || previous?.number === left.number
      if (!follows && !continuous && right?.number !== left.number) continue
    }

    yield left
    previous = left
    if (continuous && right && right.number > left.number + 1) {
      for (const title of intermediateTitles(lines, left, right)) {
        yield title
        previous = title
      }
    }
  }
}

function isChapterHeading(line: string): boolean {
  const trimmed = line.trim()
  if (RE_MD_HEADING.test(trimmed) || RE_EN_CHAPTER_HEADING.test(trimmed)) return true
  const cnMatch = RE_CN_CHAPTER_PREFIX.exec(trimmed)
  if (!cnMatch) return false
  return isChineseHeadingSuffix(trimmed.slice(cnMatch[0].length))
}

function isChineseHeadingSuffix(rest: string): boolean {
  if (RE_CN_LEADING_PROSE_PUNCT.test(rest)) return false
  return !(RE_CN_PROSE_BODY_START.test(rest) && RE_CN_PROSE_PERIOD_END.test(rest))
}

function extractTitle(line: string): string {
  const trimmed = line.trim()
  for (const re of CHAPTER_PATTERNS) {
    const match = trimmed.match(re)
    if (match) {
      const title = match[match.length - 1]?.trim()
      if (title) return title
      return trimmed
    }
  }
  return trimmed
}

interface ParsedChapter {
  number: number
  title: string
  content: string
  wordCount: number
  contentFingerprint?: string
  contentSize?: number
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function sourceMediaType(displayName: string): string {
  const extension = path.extname(displayName).toLowerCase()
  if (extension === '.epub') return 'application/epub+zip'
  return extension === '.md' ? 'text/markdown' : 'text/plain'
}

interface ChapterHeading {
  index: number
  title: string
  number?: number
}

function* referenceTextHeadings(lines: string[]): Generator<ChapterHeading> {
  if (!lines.some(isChapterHeading)) return
  for (const [index, line] of lines.entries()) {
    if (!index || isChapterHeading(line)) {
      yield { index, title: extractTitle(line), number: referenceChapterNumber(line) }
    }
  }
}

function splitSingleFileContent(
  lines: string[],
  maxChapters: number,
  first: ChapterHeading,
  headings: Iterable<ChapterHeading>,
  author = false,
): ParsedChapter[] {
  const chapters: ParsedChapter[] = []
  let current = first
  let autoNumber = 0

  const finishChapter = (end: number) => {
    autoNumber++
    if (!hasBody(lines, current.index + 1, end)) return
    if (chapters.length >= maxChapters) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
    const preamble = !chapters.length && first.index ? lines.slice(0, first.index).join('\n') + '\n' : ''
    const text = (preamble + lines.slice(current.index + 1, end).join('\n')).trim()
    chapters.push({
      number: current.number ?? autoNumber,
      title: current.title,
      content: text,
      wordCount: countDraftUnits(text),
    })
  }

  if (author) assertAuthorNumber(first.number)
  for (const heading of headings) {
    finishChapter(heading.index)
    if (author) assertAuthorNumber(heading.number)
    current = heading
  }
  finishChapter(lines.length)
  return chapters
}

function parseSourceChapters(
  content: string,
  title: string,
  purpose: ImportPurpose,
  maxChapters: number,
  pageNumber?: number,
  sourceNumber?: number,
): ParsedChapter[] {
  const lines = content.split('\n')
  const author = purpose === 'author-manuscript'
  const headings = author ? authorTextHeadings(lines) : referenceTextHeadings(lines)
  const first = headings.next()
  if (first.done || first.value.index !== 0) assertAuthorNumber(sourceNumber)
  if (!first.done) return splitSingleFileContent(lines, maxChapters, first.value, headings, author)
  if (maxChapters <= 0) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
  const number = sourceNumber ?? pageNumber ?? (author ? undefined : referenceChapterNumber(title)) ?? 1
  return [{ number, title, content, wordCount: countDraftUnits(content) }]
}

export function registerImportController(
  fileSystem: WindowsSafeFileSystem = windowsSafeFileSystem,
  fileIdentity: ImportFileIdentityProvider = defaultFileIdentity,
  limitOverrides: Partial<ImportResourceLimits> = {},
  grantService: ExternalFileGrantService = externalFileGrants,
  inspectionStore: ImportInspectionStore = importInspectionStore,
  applicationSecret?: Buffer,
) {
  const limits: ImportResourceLimits = {
    ...DEFAULT_IMPORT_RESOURCE_LIMITS,
    ...limitOverrides,
  }
  for (const [key, value] of Object.entries(limits) as Array<[keyof ImportResourceLimits, number]>) {
    if (
      !Number.isSafeInteger(value)
      || value < 1
      || value > DEFAULT_IMPORT_RESOURCE_LIMITS[key]
    ) throw new Error('IMPORT_RESOURCE_LIMIT_INVALID')
  }
  handle('dialog:select-novel-files', async (
    event,
    request?: ImportPurpose | ImportNovelFileSelectionRequest,
    projectSession?: ProjectSessionContext,
  ) => {
    event.sender.once('destroyed', () => {
      grantService.revokeWebContents(event.sender.id)
      inspectionStore.revokeForWebContents(event.sender.id)
    })
    const structuredRequest = typeof request === 'object' && request !== null ? request : undefined
    const purpose: ImportPurpose = typeof request === 'string' ? request : (structuredRequest?.purpose ?? 'reference')
    let frozenProject: { rootPath: string; session: ProjectSessionContext } | undefined
    let responseLocale = structuredRequest?.locale
    const assertFrozenProject = () => {
      if (!frozenProject) return
      const active = projectAccess.assertCurrentProjectContext(
        frozenProject.session,
        getCurrentProjectPath(),
      )
      assertRequiredExpectedProjectPath(active.rootPath, frozenProject.rootPath)
    }
    try {
      if (purpose !== 'reference' && purpose !== 'author-manuscript') throw new Error('IMPORT_PURPOSE_INVALID')
      if (structuredRequest) {
        const active = projectAccess.assertCurrentProjectContext(projectSession, getCurrentProjectPath())
        assertRequiredExpectedProjectPath(active.rootPath, structuredRequest.expectedProjectPath)
        frozenProject = {
          rootPath: active.rootPath,
          session: Object.freeze({ ...projectSession }) as ProjectSessionContext,
        }
      }
      const existingLegacyParsing = structuredRequest?.purpose === 'reference'
        && Boolean(structuredRequest.runId)
        && Boolean(getProjectDb())
        && (() => {
          const existing = ImportRunRepository.get(structuredRequest.runId)
          return Boolean(
            existing
            && existing.purpose === 'reference'
            && existing.stage === 'parsing'
            && existing.resumable
            && existing.styleOnly !== true
            && existing.referenceIsolated !== true,
          )
        })()
      const validatedReferenceOptions = structuredRequest?.purpose === 'reference'
        ? extractReferenceModuleOptions(structuredRequest, existingLegacyParsing)
        : undefined
      const result = await showOpenDialogInLastDirectory('import-source', {
        title: purpose === 'author-manuscript'
          ? text('选择作者原稿文件', 'Choose author manuscript files', '作者の原稿ファイルを選択')
          : text('选择参考小说文件', 'Choose reference novel files', '参考小説のファイルを選択'),
        filters: [
          { name: text('小说文件', 'Novel files', '小説ファイル'), extensions: ['txt', 'md', 'text', 'epub'] },
          { name: text('所有文件', 'All files', 'すべてのファイル'), extensions: ['*'] },
        ],
        properties: ['openFile', 'multiSelections'],
      })
      assertFrozenProject()
      if (result.canceled || result.filePaths.length === 0) return null
      inspectionStore.revokeForWebContents(event.sender.id)
      if (result.filePaths.length > limits.maxSourceFiles) {
        throw new Error('IMPORT_SOURCE_COUNT_EXCEEDED')
      }

      let selectedBytes = 0
      const selected = result.filePaths.map(filePath => {
        const identity = selectedFileIdentity(fileIdentity, filePath)
        const selectedSize = statSync(identity.canonicalLocation).size
        if (!Number.isSafeInteger(selectedSize) || selectedSize < 0) {
          throw new Error('IMPORT_SOURCE_SIZE_INVALID')
        }
        if (selectedSize > limits.maxTotalBytes - selectedBytes) {
          throw new Error('IMPORT_SOURCE_BYTES_EXCEEDED')
        }
        selectedBytes += selectedSize
        return { filePath, identity, displayName: path.basename(filePath), selectedSize }
      }).sort((left, right) => left.displayName.localeCompare(right.displayName, 'zh-CN', { numeric: true }))
      const encodedIdentities = ImportSourceIdentityRepository.encodeSources(
        selected.map(source => source.identity),
        purpose,
        applicationSecret ?? loadApplicationImportSourceSecret(),
      )
      const parsingContext = structuredRequest?.purpose === 'reference'
        ? (() => {
            assertFrozenProject()
            const projectDb = getProjectDb()
            if (!projectDb) throw new Error('PROJECT_NOT_OPEN')
            return projectDb.transaction(() => {
              const resolvedIdentity = ImportSourceIdentityRepository.resolveEncodedSources(
                encodedIdentities,
                structuredRequest.purpose,
                applicationSecret ?? loadApplicationImportSourceSecret(),
              )
              const parsingRun = ImportRunRepository.beginParsing({
                runId: structuredRequest.runId,
                purpose: structuredRequest.purpose,
                sourceFingerprint: resolvedIdentity.sourceFingerprint,
                sourceIds: resolvedIdentity.sourceIds,
                sourceFingerprints: resolvedIdentity.sourceFingerprints,
                legacySourceFingerprints: resolvedIdentity.legacySourceFingerprints,
                legacyCollectionFingerprint: resolvedIdentity.legacyCollectionFingerprint,
                sourceDisplay: selected.map(source => ({
                  displayName: source.displayName,
                  mediaType: sourceMediaType(source.displayName),
                  size: source.selectedSize,
                })),
                locale: structuredRequest.locale,
                ...validatedReferenceOptions!,
              })
              if (parsingRun.totalContentSize > limits.maxTotalBytes - selectedBytes) {
                throw new Error('IMPORT_SOURCE_BYTES_EXCEEDED')
              }
              return { resolvedIdentity, parsingRun }
            })()
          })()
        : undefined
      const resolvedIdentity = parsingContext?.resolvedIdentity
      const parsingRun = parsingContext?.parsingRun
      responseLocale = parsingRun?.locale ?? responseLocale

      let chapterCount = parsingRun?.completedChapters ?? 0
      const sources: Array<{
        locationAliasDigest: string
        fileAliasDigest?: string
        displayName: string
        mediaType: string
        size: number
      }> = []
      let consumedBytes = parsingRun?.totalContentSize ?? 0

      const reserveSourceBytes = (content: string): number => {
        const contentBytes = Buffer.byteLength(content, 'utf8')
        if (contentBytes > limits.maxTotalBytes - consumedBytes) {
          throw new Error('IMPORT_SOURCE_BYTES_EXCEEDED')
        }
        consumedBytes += contentBytes
        return contentBytes
      }

      const appendChapters = (chapters: ParsedChapter[]) => {
        if (chapters.length > limits.maxChapters - chapterCount) {
          throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
        }
        chapterCount += chapters.length
      }

      const inspectedChapters: Array<ParsedChapter & { sourceIndex: number; sourceChapterNumber: number }> = []
      const sourceNumbers = purpose === 'author-manuscript'
        ? authorSourceNumbers(selected.map(({ displayName }) => path.parse(displayName).name), 'filename')
        : []
      let emptySourceFound = false
      let titleOnlySourceFound = false
      for (let sourceIndex = 0; sourceIndex < selected.length; sourceIndex++) {
        const source = selected[sourceIndex]
        const encoded = encodedIdentities[sourceIndex]
        const opaqueSourceId = resolvedIdentity?.sourceIds[sourceIndex]
        assertFrozenProject()
        if (parsingRun && opaqueSourceId
          && ImportRunRepository.parsedSourceStatus(parsingRun.id, opaqueSourceId) === 'completed') {
          continue
        }
        let grantId = ''
        const remainingBytes = limits.maxTotalBytes - consumedBytes
        try {
          const grant = grantService.issueFile({
            webContentsId: event.sender.id,
            filePath: source.filePath,
            operations: ['read'],
            ttlMs: IMPORT_GRANT_TTL_MS,
            maxUses: 1,
          })
          grantId = grant.grantId
          const capability = grantService.resolve({
            grantId,
            webContentsId: event.sender.id,
            operation: 'read',
          })
          const sourceFileName = source.displayName
          const isEpub = path.extname(sourceFileName).toLowerCase() === '.epub'
          let parsed: ParsedChapter[]
          let contentBytes: number
          let content = ''
          if (isEpub) {
            const archive = await fileSystem.readBytes(capability, remainingBytes)
            assertFrozenProject()
            const extracted = await extractEpubChapters(archive, {
              maxEntries: EPUB_MAX_ARCHIVE_ENTRIES,
              maxEntryBytes: Math.min(EPUB_MAX_ENTRY_BYTES, remainingBytes),
              maxExtractedBytes: Math.min(EPUB_MAX_EXTRACTED_BYTES, remainingBytes),
            })
            contentBytes = reserveSourceBytes(extracted.map(chapter => chapter.content).join(''))
            const pageNumbers = purpose === 'author-manuscript'
              ? authorSourceNumbers(extracted.map(page => page.titleFromPath ? '' : page.title), 'page')
              : []
            parsed = []
            for (const [index, chapter] of extracted.entries()) {
              parsed.push(...parseSourceChapters(
                chapter.content, chapter.title, purpose, limits.maxChapters - chapterCount - parsed.length, index + 1, pageNumbers[index],
              ))
            }
          } else {
            content = await fileSystem.readText(capability, remainingBytes)
            assertFrozenProject()
            contentBytes = reserveSourceBytes(content)
            content = content.trim()
            if (!content) {
              emptySourceFound = true
              if (parsingRun && opaqueSourceId) {
                assertFrozenProject()
                ImportRunRepository.failParsedSource(parsingRun.id, opaqueSourceId, {
                  code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.importSelectionEmpty'),
                })
              }
              continue
            }
            const title = path.basename(sourceFileName, path.extname(sourceFileName))
            parsed = parseSourceChapters(content, title, purpose, limits.maxChapters - chapterCount, undefined, sourceNumbers[sourceIndex])
          }
          sources.push({
            ...encoded,
            displayName: sourceFileName,
            mediaType: sourceMediaType(sourceFileName),
            size: contentBytes,
          })
          if (parsed.length === 0) {
            titleOnlySourceFound = true
            if (parsingRun && opaqueSourceId) {
              assertFrozenProject()
              ImportRunRepository.failParsedSource(parsingRun.id, opaqueSourceId, {
                code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.importSelectionTitleOnly'),
              })
            }
            continue
          }
          appendChapters(parsed)
          const usedLocalNumbers = new Set<number>()
          let nextLocalNumber = 1
          const firstInspectedChapter = inspectedChapters.length
          for (const chapter of parsed) {
            let sourceChapterNumber = chapter.number
            if (!Number.isSafeInteger(sourceChapterNumber) || sourceChapterNumber < 1 || usedLocalNumbers.has(sourceChapterNumber)) {
              while (usedLocalNumbers.has(nextLocalNumber)) nextLocalNumber++
              sourceChapterNumber = nextLocalNumber
            }
            usedLocalNumbers.add(sourceChapterNumber)
            inspectedChapters.push({ ...chapter, sourceIndex, sourceChapterNumber })
          }
          if (parsingRun && opaqueSourceId) {
            const sourceChapters: ImportRunChapterInput[] = parsed.map((chapter, index) => {
              const persisted = inspectedChapters[firstInspectedChapter + index]
              const sourceChapterNumber = persisted?.sourceChapterNumber ?? chapter.number
              return {
                number: sourceChapterNumber,
                sourceChapterNumber,
                title: chapter.title,
                content: chapter.content,
                contentFingerprint: sha256(chapter.content),
                contentSize: Buffer.byteLength(chapter.content, 'utf8'),
              }
            })
            assertFrozenProject()
            ImportRunRepository.commitParsedSource(parsingRun.id, opaqueSourceId, sourceChapters)
          }
          content = ''
        } catch (caught) {
          const error = tooLargeForRemainingTotal(caught, remainingBytes)
          const projectStillCurrent = ignoreFailureSync('Failed to confirm the import project is still current', () => {
            assertFrozenProject()
            return true
          }) ?? false
          if (projectStillCurrent && parsingRun && opaqueSourceId
            && ImportRunRepository.parsedSourceStatus(parsingRun.id, opaqueSourceId) !== 'completed') {
            assertFrozenProject()
            ImportRunRepository.failParsedSource(parsingRun.id, opaqueSourceId, importSelectionFailure(error, limits))
          }
          throw error
        } finally {
          if (grantId) grantService.revoke(grantId)
        }
      }

      if (emptySourceFound || titleOnlySourceFound) {
        const key = emptySourceFound ? 'error.importSelectionEmpty' : 'error.importSelectionTitleOnly'
        return { success: false, failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote(key) }, locale: responseLocale }
      }

      if (parsingRun) {
        assertFrozenProject()
        const totalPersistedSources = parsingRun.totalSources ?? selected.length
        const fullSelectionInMemory = sources.length === totalPersistedSources && inspectedChapters.length > 0
        const persistedManifest = fullSelectionInMemory
          ? null
          : ImportRunRepository.readParsedRunManifest(parsingRun.id)
        const preparation = ImportRunRepository.finalizeParsing(parsingRun.id)
        if (fullSelectionInMemory) {
          const numberedForReclassify = inspectedChapters.map((ch, idx) => ({
            ...ch,
            number: idx + 1,
            contentFingerprint: sha256(ch.content),
            contentSize: Buffer.byteLength(ch.content, 'utf8'),
          }))
          const storedInspection = inspectionStore.create({
            webContentsId: event.sender.id,
            purpose,
            sources,
            chapters: numberedForReclassify,
          })
          return { success: true, preparation, inspection: storedInspection }
        }
        if (persistedManifest && frozenProject) {
          const storedInspection = inspectionStore.create({
            webContentsId: event.sender.id,
            purpose,
            sources: persistedManifest.sources,
            chapters: persistedManifest.chapters,
            resolvedIdentity: {
              projectPath: frozenProject.rootPath,
              sourceFingerprint: persistedManifest.sourceFingerprint,
              sourceIds: persistedManifest.sourceIds,
              sourceFingerprints: persistedManifest.sourceFingerprints,
              legacySourceFingerprints: persistedManifest.legacySourceFingerprints,
              legacyCollectionFingerprint: persistedManifest.legacyCollectionFingerprint,
            },
          })
          return { success: true, preparation, inspection: storedInspection }
        }
        return { success: true, preparation }
      }

      const numbered = inspectedChapters.map((ch, idx) => ({
        ...ch,
        number: purpose === 'author-manuscript' ? ch.number : idx + 1,
        contentFingerprint: sha256(ch.content),
        contentSize: Buffer.byteLength(ch.content, 'utf8'),
      }))
      if (purpose === 'author-manuscript') {
        const seen = new Set<number>()
        for (const chapter of numbered) {
          if (seen.has(chapter.number)) {
            throw new Error(`AUTHOR_MANUSCRIPT_DUPLICATE_CHAPTER:${chapter.number}`)
          }
          seen.add(chapter.number)
        }
      }

      return {
        success: true,
        inspection: inspectionStore.create({ webContentsId: event.sender.id, purpose, sources, chapters: numbered }),
      }
    } catch (error) {
      inspectionStore.revokeForWebContents(event.sender.id)
      return { success: false, failure: importSelectionFailure(error, limits), locale: responseLocale }
    }
  })

  handle('dialog:select-style-sample-file', async (
    event,
    expectedProjectPath: string,
    projectSession?: ProjectSessionContext,
  ) => {
    event.sender.once('destroyed', () => {
      grantService.revokeWebContents(event.sender.id)
    })
    let grantId = ''
    try {
      const active = projectAccess.assertCurrentProjectContext(projectSession, getCurrentProjectPath())
      assertRequiredExpectedProjectPath(active.rootPath, expectedProjectPath)
      const frozenSession = projectSession ? Object.freeze({ ...projectSession }) : undefined
      const assertActive = () => {
        const current = projectAccess.assertCurrentProjectContext(frozenSession, getCurrentProjectPath())
        assertRequiredExpectedProjectPath(current.rootPath, active.rootPath)
      }
      const result = await showOpenDialogInLastDirectory('import-source', {
        title: text('选择样章文件', 'Choose sample text file', 'サンプルファイルを選択'),
        filters: [
          { name: text('样章文件', 'Sample files', 'サンプルファイル'), extensions: ['txt', 'md', 'docx'] },
          { name: text('所有文件', 'All files', 'すべてのファイル'), extensions: ['*'] },
        ],
        properties: ['openFile'],
      })
      assertActive()
      if (result.canceled || result.filePaths.length === 0) return null
      const filePath = result.filePaths[0]!
      const displayName = path.basename(filePath)
      const extension = path.extname(displayName).toLowerCase()
      const grant = grantService.issueFile({
        webContentsId: event.sender.id,
        filePath,
        operations: ['read'],
        ttlMs: IMPORT_GRANT_TTL_MS,
        maxUses: 1,
      })
      grantId = grant.grantId
      const capability = grantService.resolve({
        grantId,
        webContentsId: event.sender.id,
        operation: 'read',
      })
      let rawText = ''
      if (extension === '.docx') {
        const archive = await fileSystem.readBytes(capability, MAX_TEXT_BYTES)
        assertActive()
        rawText = await extractDocxText(archive)
        assertActive()
      } else {
        rawText = await fileSystem.readText(capability, MAX_TEXT_BYTES)
        assertActive()
      }
      const trimmed = rawText.trim()
      if (!trimmed) {
        return {
          success: false,
          failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.importSelectionEmpty') },
        }
      }
      const MAX_STYLE_SAMPLE_CHARS = 12_000
      const lines = trimmed.split('\n')
      const headings = referenceTextHeadings(lines)
      const first = headings.next()
      if (!first.done) {
        const chapters = splitSingleFileContent(lines, limits.maxChapters, first.value, headings)
        if (chapters.length === 0) {
          return {
            success: false,
            failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.importSelectionTitleOnly') },
          }
        }
        const report = selectStyleSampleChaptersReport(chapters, 5)
        const sampled = report.selected
        const sampleTexts = sampled.map(chapter => `${chapter.title}\n${chapter.content.trim().slice(0, 2000)}`)
        const sampleText = sampleTexts.join('\n\n---\n\n').slice(0, MAX_STYLE_SAMPLE_CHARS)
        return {
          success: true,
          displayName,
          sampleText,
          sampleTexts,
          chapterCount: chapters.length,
          sampledChapterCount: sampled.length,
          chapterTitles: sampled.map(chapter => chapter.title),
          styleSample: report.stats,
        }
      }
      return {
        success: true,
        displayName,
        sampleText: trimmed.slice(0, MAX_STYLE_SAMPLE_CHARS),
      }
    } catch (error) {
      return { success: false, failure: importSelectionFailure(error, limits) }
    } finally {
      if (grantId) grantService.revoke(grantId)
    }
  })
}
