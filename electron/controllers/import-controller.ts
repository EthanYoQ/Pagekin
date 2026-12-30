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

import { CHAPTER_MARKER, findChapterMarker, parseChapterOrdinal } from '../../src/shared/chapter-ordinal'
import { manuscriptSections, composeManuscript, type ManuscriptPage } from '../services/manuscript-sections'

const RE_CN_LEADING_PROSE_PUNCT = /^(?:[，；]|。(?!。*$))/

const RE_CN_PROSE_BODY_START = /^[\p{L}\p{N}\p{Pe}\p{Pf}]/u

const RE_CN_PROSE_PERIOD_END = /。[\p{Pe}\p{Pf}"']*$/u

const RE_PROLOGUE_NAME = /(?<!\S)(?:序章|序言|楔子|引子|前言|prologue)/iu
const RE_TITLE_SEPARATOR = /^[\s:：·、.－–—_｜《【「“"（(-]/u
const RE_SOURCE_SEPARATOR = /[_.－–—、·：:]|-(?=prologue\b|chapter\s+[0-9０-９])|(?<![a-z])-|-(?![a-z])/iu
const RE_SOURCE_FRAME = /《[^《》]+》|【[^【】]+】|（[^（）]+）|\[[^[\]]+\]|\([^()]+\)/gu
const RE_CN_MODIFIER = /^\s*的/u
const RE_SOURCE_MARKER = new RegExp(CHAPTER_MARKER.source + '|' + RE_PROLOGUE_NAME.source, 'giu')
const RE_ZERO = /^[零〇0０]+$/u
const RE_MARKDOWN_PREFIX = /^#{1,6}\s+/u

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

function referenceChapterNumber(label: string): number | undefined {
  const number = findChapterMarker(label)?.number
  return number && Number.isSafeInteger(number) ? number : undefined
}

function markerNumber(marker: RegExpExecArray): number {
  return parseChapterOrdinal(marker[1] ?? marker[2]) ?? NaN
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
  const label = raw.replace(/^[0-9０-９]+[\s_.－–—、·：:-]+/u, '')
  for (const segment of sourceSegments(RE_ZERO.test(label) ? raw : label)) {
    if (RE_ZERO.test(segment.trim())) yield { number: 0, prefix: '', requiresSeries: false }
    for (const part of segment.split(RE_SOURCE_SEPARATOR)) {
      const text = part.trim()
      for (const marker of text.matchAll(RE_SOURCE_MARKER)) {
        const suffix = text.slice(marker.index + marker[0].length)
        if (marker[1] && suffix.startsWith('的')) continue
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

function hasBody(lines: string[], start: number, end: number): boolean {
  for (let index = start; index < end; index++) {
    if (lines[index].trim()) return true
  }
  return false
}

function isChapterHeading(line: string): boolean {
  const trimmed = line.trim()
  const label = trimmed.replace(RE_MARKDOWN_PREFIX, '')
  const marker = findChapterMarker(label)
  if (!marker || marker.index !== 0) return false
  if (trimmed !== label) return true
  const rest = label.slice(marker.end)
  if (!label.startsWith('第')) return !/^\s*[,;]/u.test(rest)
  if (RE_CN_LEADING_PROSE_PUNCT.test(rest)) return false
  return !(RE_CN_PROSE_BODY_START.test(rest) && RE_CN_PROSE_PERIOD_END.test(rest))
}

function extractTitle(line: string): string {
  const trimmed = line.trim()
  const label = trimmed.replace(RE_MARKDOWN_PREFIX, '')
  const marker = findChapterMarker(label)
  return marker?.index === 0 ? label.slice(marker.end).replace(/^[\s：:·—-]+/u, '') || trimmed : trimmed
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
  for (const [index, line] of lines.entries()) {
    if (isChapterHeading(line)) {
      yield { index, title: extractTitle(line), number: referenceChapterNumber(line) }
    }
  }
}

function splitSingleFileContent(
  lines: string[],
  maxChapters: number,
  first: ChapterHeading,
  headings: Iterable<ChapterHeading>,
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

  for (const heading of headings) {
    finishChapter(heading.index)
    current = heading
  }
  finishChapter(lines.length)
  return chapters
}

function parseSourceChapters(
  content: string,
  title: string,
  maxChapters: number,
  pageNumber?: number,
): ParsedChapter[] {
  const lines = content.split('\n')
  const headings = referenceTextHeadings(lines)
  const first = headings.next()
  if (!first.done) return splitSingleFileContent(lines, maxChapters, first.value, headings)
  if (maxChapters <= 0) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
  const number = pageNumber ?? referenceChapterNumber(title) ?? 1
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
        const { size: selectedSize, mtimeMs, ino } = statSync(identity.canonicalLocation)
        if (!Number.isSafeInteger(selectedSize) || selectedSize < 0) {
          throw new Error('IMPORT_SOURCE_SIZE_INVALID')
        }
        if (selectedSize > limits.maxTotalBytes - selectedBytes) {
          throw new Error('IMPORT_SOURCE_BYTES_EXCEEDED')
        }
        selectedBytes += selectedSize
        return { filePath, identity, displayName: path.basename(filePath), selectedSize, mtimeMs, ino }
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

      const authorPages: ManuscriptPage[] | undefined = purpose === 'author-manuscript' ? [] : undefined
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
          if (authorPages && !source.selectedSize) {
            return {
              success: false, displayName: sourceFileName, locale: responseLocale,
              failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.authorManuscriptEmptyFile') },
            }
          }
          if (isEpub) {
            const archive = await fileSystem.readBytes(capability, remainingBytes)
            assertFrozenProject()
            const extracted = await extractEpubChapters(archive, {
              maxEntries: EPUB_MAX_ARCHIVE_ENTRIES,
              maxEntryBytes: Math.min(EPUB_MAX_ENTRY_BYTES, remainingBytes),
              maxExtractedBytes: Math.min(EPUB_MAX_EXTRACTED_BYTES, remainingBytes),
            }, Boolean(authorPages))
            contentBytes = reserveSourceBytes(extracted.map(chapter => chapter.content).join(''))
            const pageNumbers = purpose === 'author-manuscript'
              ? authorSourceNumbers(extracted.map(page => page.titleFromPath ? '' : page.title), 'page')
              : []
            const documentNumbers = authorPages ? authorSourceNumbers(extracted.map(page => page.documentTitle ?? ''), 'page') : []
            parsed = []
            for (const [index, chapter] of extracted.entries()) {
              if (authorPages) {
                authorPages.push({ ...chapter, sourceIndex, page: index + 1, number: pageNumbers[index] ?? documentNumbers[index] })
                continue
              }
              parsed.push(...parseSourceChapters(
                chapter.content, chapter.title, limits.maxChapters - chapterCount - parsed.length, index + 1,
              ))
            }
          } else {
            content = await fileSystem.readText(capability, remainingBytes)
            assertFrozenProject()
            contentBytes = reserveSourceBytes(content)
            if (!content.trim()) {
              if (authorPages) {
                return {
                  success: false, displayName: sourceFileName, locale: responseLocale,
                  failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.authorManuscriptBlankFile') },
                }
              }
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
            if (authorPages) {
              authorPages.push({ sourceIndex, content, title, number: sourceNumbers[sourceIndex] })
              parsed = []
            } else {
              parsed = parseSourceChapters(content.trim(), title, limits.maxChapters - chapterCount)
            }
          }
          sources.push({
            ...encoded,
            displayName: sourceFileName,
            mediaType: sourceMediaType(sourceFileName),
            size: contentBytes,
          })
          if (authorPages) continue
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
          const physicalOrder = purpose === 'reference' && parsed.some((ch, i) => i && ch.number <= parsed[i - 1].number)
          const usedLocalNumbers = new Set<number>()
          let nextLocalNumber = 1
          const firstInspectedChapter = inspectedChapters.length
          for (const chapter of parsed) {
            let sourceChapterNumber = physicalOrder ? usedLocalNumbers.size + 1 : chapter.number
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

      if (authorPages) {
        const sections = manuscriptSections(authorPages, !frozenProject)
        const legacyChoices = frozenProject ? [] : sections
          .filter(({ choice }) => choice.kind === 'front')
          .map(({ choice }) => ({ id: choice.id, action: 'keep' as const }))
        const { chapters, choices } = composeManuscript(sections, legacyChoices, { prependToFirst: !frozenProject })
        if (chapters.length > limits.maxChapters) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
        if (!frozenProject) {
          if (sections.some(({ choice }) => choice.problem === 'limit')) throw new Error('AUTHOR_MANUSCRIPT_CHAPTER_TOO_LARGE')
          for (const choice of choices) {
            if (choice.kind === 'zero') throw new Error('AUTHOR_MANUSCRIPT_PROLOGUE')
            if (choice.problem === 'limit') throw new Error('AUTHOR_MANUSCRIPT_CHAPTER_TOO_LARGE')
            if (choice.problem === 'duplicate') throw new Error('AUTHOR_MANUSCRIPT_DUPLICATE_CHAPTER:' + choice.number)
          }
          if (choices.some(choice => choice.problem === 'invalid') || sections.some(({ choice }) => choice.problem === 'invalid')) {
            return { success: false, failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.authorManuscriptChapterInvalid') } }
          }
          if (!chapters.length || choices.some(choice => choice.problem === 'empty')) {
            return { success: false, failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: wireNote('error.importSelectionTitleOnly') } }
          }
        }
        return {
          success: true,
          inspection: inspectionStore.create({
            webContentsId: event.sender.id, purpose, sources, chapters,
            author: frozenProject ? {
              sections, session: frozenProject.session, saved: new Map(), maxChapters: limits.maxChapters,
              sourcesCurrent: () => selected.every(source => {
                try {
                  const now = statSync(source.identity.canonicalLocation, { throwIfNoEntry: false })
                  return now?.size === source.selectedSize && now.mtimeMs === source.mtimeMs && now.ino === source.ino
                } catch {
                  return false
                }
              }),
            } : undefined,
          }),
        }
      }
      const numbered = inspectedChapters.map((ch, idx) => ({
        ...ch,
        number: idx + 1,
        contentFingerprint: sha256(ch.content),
        contentSize: Buffer.byteLength(ch.content, 'utf8'),
      }))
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
