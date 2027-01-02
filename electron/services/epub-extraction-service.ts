import path from 'node:path'
import type { Readable } from 'node:stream'
import * as yauzl from 'yauzl'
import { findChapterMarker } from '../../src/shared/chapter-ordinal'
import { countDraftUnits } from '../../src/shared/draft-units'
import { isPrologueHeadingLine, parseReferenceHeadingLine } from './manuscript-sections'

export const EPUB_MAX_ARCHIVE_ENTRIES = 10_000
export const EPUB_MAX_ENTRY_BYTES = 32 * 1024 * 1024
export const EPUB_MAX_EXTRACTED_BYTES = 128 * 1024 * 1024

export type EpubExtractionErrorCode =
  | 'EPUB_DRM_UNSUPPORTED'
  | 'EPUB_EXPANSION_LIMIT'
  | 'EPUB_INVALID_ARCHIVE'

export class EpubExtractionError extends Error {
  constructor(readonly code: EpubExtractionErrorCode) {
    super(code)
    this.name = 'EpubExtractionError'
  }
}

export interface EpubChapter {
  title: string
  titleFromPath?: true
  documentTitle?: string
  headings?: Array<{ title: string; level: number; offset?: number }>
  content: string
}

export interface EpubExtractionLimits {
  maxEntries: number
  maxEntryBytes: number
  maxExtractedBytes: number
}

const DEFAULT_LIMITS: Readonly<EpubExtractionLimits> = Object.freeze({
  maxEntries: EPUB_MAX_ARCHIVE_ENTRIES,
  maxEntryBytes: EPUB_MAX_ENTRY_BYTES,
  maxExtractedBytes: EPUB_MAX_EXTRACTED_BYTES,
})

const SUPPORTED_FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
])
const FONT_MEDIA_TYPES = new Set([
  'application/font-sfnt',
  'application/font-woff',
  'application/vnd.ms-fontobject',
  'application/vnd.ms-opentype',
  'application/x-font-opentype',
  'application/x-font-ttf',
  'font/otf',
  'font/ttf',
  'font/woff',
  'font/woff2',
])

interface ManifestItem {
  href: string
  mediaType: string
  properties: string
}

interface EncryptedResource {
  algorithm: string
  archivePath: string
}

function invalidArchive(): never {
  throw new EpubExtractionError('EPUB_INVALID_ARCHIVE')
}

function normalizeArchivePath(value: string): string {
  if (!value || value.includes('\0') || value.includes('\\')) invalidArchive()
  const normalized = path.posix.normalize(value.replace(/^\/+/, ''))
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    invalidArchive()
  }
  return normalized
}

function decodeReferenceValue(value: string): string {
  const relative = value.split(/[?#]/u, 1)[0]
  if (!relative) invalidArchive()
  try {
    return decodeURIComponent(relative)
  } catch {
    invalidArchive()
  }
}

function resolveManifestArchivePath(packageDirectory: string, href: string): string {
  return normalizeArchivePath(path.posix.join(packageDirectory, decodeReferenceValue(href)))
}

function decodeEntities(value: string): string {
  const named: Record<string, string> = {
    amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"',
  }
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, body: string) => {
    if (body[0] !== '#') return named[body.toLowerCase()] ?? entity
    const hexadecimal = body[1]?.toLowerCase() === 'x'
    const codePoint = Number.parseInt(body.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10)
    if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return entity
    try {
      return String.fromCodePoint(codePoint)
    } catch {
      return entity
    }
  })
}

function attributes(source: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const match of source.matchAll(/([\w:-]+)\s*=\s*(["'])(.*?)\2/gu)) {
    result[match[1].toLowerCase()] = decodeEntities(match[3])
  }
  return result
}

function firstTagAttributes(xml: string, localName: string): Record<string, string> | null {
  const expression = new RegExp(`<(?:[\\w-]+:)?${localName}\\b([^>]*)>`, 'iu')
  const match = expression.exec(xml)
  return match ? attributes(match[1]) : null
}

function allTagAttributes(xml: string, localName: string): Array<Record<string, string>> {
  const expression = new RegExp(`<(?:[\\w-]+:)?${localName}\\b([^>]*)>`, 'giu')
  return [...xml.matchAll(expression)].map(match => attributes(match[1]))
}

function encryptedResources(xml: string): EncryptedResource[] {
  const declarations = xml.match(/<(?:[\w-]+:)?EncryptedData\b/giu)?.length ?? 0
  const blocks = [...xml.matchAll(
    /<(?:[\w-]+:)?EncryptedData\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?EncryptedData\s*>/giu,
  )]
  if (declarations === 0 || blocks.length !== declarations) invalidArchive()

  return blocks.map((match) => {
    const algorithm = firstTagAttributes(match[1], 'EncryptionMethod')?.algorithm?.trim()
    const uri = firstTagAttributes(match[1], 'CipherReference')?.uri?.trim()
    if (!algorithm || !uri) invalidArchive()
    return { algorithm, archivePath: normalizeArchivePath(decodeReferenceValue(uri)) }
  })
}

function isFontMediaType(mediaType: string): boolean {
  const normalized = mediaType.trim().toLowerCase()
  return normalized.startsWith('font/') || FONT_MEDIA_TYPES.has(normalized)
}

function assertSupportedEncryption(
  encryptionXml: string,
  manifestByArchivePath: ReadonlyMap<string, ManifestItem>,
  entries: ReadonlyMap<string, yauzl.Entry>,
): void {
  for (const resource of encryptedResources(encryptionXml)) {
    const manifestItem = manifestByArchivePath.get(resource.archivePath)
    if (
      !SUPPORTED_FONT_OBFUSCATION_ALGORITHMS.has(resource.algorithm)
      || !manifestItem
      || !isFontMediaType(manifestItem.mediaType)
      || !entries.has(resource.archivePath)
    ) {
      throw new EpubExtractionError('EPUB_DRM_UNSUPPORTED')
    }
  }
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'div',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul',
])
const CLOSE_SCRIPT = /<\/script(?=[\s>])/giu
const CLOSE_STYLE = /<\/style(?=[\s>])/giu
const FRONT_MATTER_GUIDE_TYPES = new Set([
  'cover', 'title-page', 'titlepage', 'copyright-page', 'copyright', 'colophon',
])
const FRONT_MATTER_EPUB_TYPES = new Set([
  'frontmatter', 'cover', 'titlepage', 'halftitlepage', 'copyright-page', 'colophon', 'imprint',
])
const BODY_MATTER_EPUB_TYPES = new Set([
  'bodymatter', 'chapter', 'part', 'prologue', 'volume', 'subchapter', 'division', 'epilogue',
])
const FRONT_MATTER_STEM = /^(?:0+[-_.\s]*)?(?:title[-_]?page|half[-_]?title(?:[-_]?page)?|cover(?:[-_]?page)?|copyright(?:[-_]?page)?|colophon|imprint(?:[-_]?page)?)$/iu
const FRONT_MATTER_TOC_STEM = /^(?:0+[-_.\s]*)?(?:toc|table[-_]?of[-_]?contents|contents|nav(?:igation)?)$/iu
const FRONT_MATTER_BOILERPLATE_LINE = /(?:©|\(c\)|\bcopyright\s+(?:©|\(c\)|by\b|\d{4})|\ball rights reserved\b|\b(?:isbn|issn|lccn)\s*(?:-?(?:10|13))?\s*[:：#]?\s*[\dXx\-–—\s]{6,}|\bwork of fiction\b|\bany resemblance to actual\b|\bproduct of the author['’]s imagination\b|\bused fictitiously\b|\bno part of this (?:book|publication|work)\b|\b(?:without the (?:prior )?|prior )written permission\b|\ball characters appearing\b|\blibrary of congress\b|\bcataloging-in-publication\b|\b(?:lcsh|ddc|bisac)\s*[:：]|版权所有|著作权所有|翻印必究|侵权必究|违者必究|保留所有权利|虚构作品|如有雷同|图书在版编目|未经(?:(?:本书|本作品)?(?:作者|出版社|出版者|出版方|版权方|版权人|著作权人|权利人|本公司|本站|发行方)(?:[或及与和、/](?:作者|出版社|出版者|出版方|版权方|版权人|著作权人|权利人|本公司|本站|发行方))*的?)?(?:书面)?(?:许可|同意|授权)[^。！？!?\n]{0,20}(?:不得|禁止|严禁)[^。！？!?\n]{0,24}(?:转载|复制|翻印|传播|摘编|刊载|发行|影印|扫描|录制|改编|商业使用|用于商业|使用本书|使用本作品))/iu
const QUOTED_SPAN = /“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"/gu
const FRONT_MATTER_LABEL_LINE = /^(?:(?:copyright(?:\s+(?:notice|page))?|published\s+by|printed\s+in|(?:this\s+edition\s+)?first\s+(?:edition|printing|published)(?:$|\s*[:：,\-—–(]|\s+(?:in|by|of|\d{4})\b)|e-?book\s+edition|edited\s+by|typeset(?:ting)?(?:\s+(?:by|in)\b|\s*[:：]|$)|(?:cover|interior|jacket)\s+design(?:\s*(?:by\b|[:：])|$)|(?:isbn|issn|lccn|cip)\s*[:：]?|names\s*:|title\s*:|description\s*:|identifiers\s*:|subjects\s*:|classification\s*:|by\s+[\p{L}\s.'-]{1,40}$|(?:\d+\s+){4,}\d+$)|(?:[^。！？!?\n]{1,20}[·•]\s*)?(?:书名|作者|著|译者|编著|书号|出版社|出版发行|出版时间|出版日期|版次|印次|字数|定价|开本|印张|电子书制作|数字版(?:制作|发行)?|策划编辑|特约编辑|文字编辑|美术编辑|责任编辑|装帧(?:设计)?|封面设计|版权(?:信息|页|声明)?|著作权)(?:\s*[：:]|\s+[^，。！？!?\n]{1,30}$|$)|[\p{L}\p{N}\s·（）()-]{1,20}出版社(?:出版(?:发行)?)?$)/iu
const SHORT_METADATA_KV_LINE = /^[\p{L}\p{N}\s·/-]{1,20}[：:]\s*[^。！？!?\n]{1,40}$/u
const TOC_SCAFFOLD_LINE = /^(?:[-–—·•*]+|\d+[.)、．.]?|[ivxlcdm]+[.)]|[(（]\d+[)）]|目\s*录|contents|table\s+of\s+contents|共\s*\d+\s*章|total\s+\d+\s+chapters?|(?:第\s*[0-9０-９零〇一二两三四五六七八九十百千万]+\s*[卷部篇集册辑]|卷\s*[0-9０-９零〇一二两三四五六七八九十百千万]+|[上中下]卷|[前后外]篇|番外篇?|正文卷?|(?:volume|vol\.?|book|part|act|section)\s*[0-9ivxlcdm]+)(?:$|[\s:：·—–\-－][^。！？!?\n]{0,30}))$/iu
const NARRATIVE_SENTENCE_END = /[。！？!?](?:[\p{Pe}\p{Pf}"']|$|\s)|[.!?](?:\s|["'”’)\]]|$)/u

function findTagEndQuoteAware(html: string, start: number): number {
  let quote = ''
  for (let i = start; i < html.length; i++) {
    const char = html[i]
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return i
    }
  }
  return -1
}

function tagNameAt(html: string, start: number, end: number): string {
  let cursor = start + 1
  if (html[cursor] === '/') cursor++
  const begin = cursor
  while (cursor < end && /[A-Za-z0-9-]/u.test(html[cursor])) cursor++
  return html.slice(begin, cursor).toLowerCase()
}

function skipIgnoredMarkup(html: string, index: number): number | undefined {
  if (html.startsWith('<!--', index)) {
    const close = html.indexOf('-->', index + 4)
    return close === -1 ? html.length : close + 3
  }
  if (html[index + 1] === '/') return undefined
  const end = findTagEndQuoteAware(html, index + 1)
  if (end === -1) return undefined
  const tag = tagNameAt(html, index, end)
  if (tag !== 'script' && tag !== 'style') return undefined
  if (html.slice(index, end).trimEnd().endsWith('/')) return end + 1
  const pattern = tag === 'script' ? CLOSE_SCRIPT : CLOSE_STYLE
  pattern.lastIndex = end + 1
  const match = pattern.exec(html)
  if (!match) return html.length
  const closeEnd = html.indexOf('>', match.index + match[0].length)
  return closeEnd === -1 ? html.length : closeEnd + 1
}

function visibleMarkup(html: string): string {
  const parts: string[] = []
  let cursor = 0
  while (cursor < html.length) {
    const open = html.indexOf('<', cursor)
    if (open === -1) {
      parts.push(html.slice(cursor))
      break
    }
    const skipped = skipIgnoredMarkup(html, open)
    if (skipped === undefined) {
      parts.push(html.slice(cursor, open + 1))
      cursor = open + 1
    } else {
      if (open > cursor) parts.push(html.slice(cursor, open))
      cursor = skipped
    }
  }
  return parts.join('')
}

interface ExtractedHtmlHeading {
  title: string
  level: number
  offset: number
}

const MAX_HEADING_CLOSE_SCAN_CHARS = 512
const MAX_HEADING_INNER_BLOCKS = 2
const MAX_HEADING_INNER_PARAGRAPHS = 1
const HEADING_DISALLOWED_INNER_BLOCKS = new Set([
  'article', 'aside', 'blockquote', 'li', 'main', 'nav', 'ol', 'pre', 'section', 'table', 'tr', 'ul',
])

function findMatchingHeadingClose(html: string, from: number, level: number): number {
  const scanLimit = Math.min(html.length, from + MAX_HEADING_CLOSE_SCAN_CHARS)
  let cursor = from
  let hasText = false
  let blockOpens = 0
  let paragraphOpens = 0
  const openBlocks: string[] = []
  while (cursor < scanLimit) {
    const open = html.indexOf('<', cursor)
    if (open === -1 || open > scanLimit) return -1
    if (!hasText && html.slice(cursor, open).trim()) hasText = true
    const skipped = skipIgnoredMarkup(html, open)
    if (skipped !== undefined) { cursor = skipped; continue }
    const end = findTagEndQuoteAware(html, open + 1)
    if (end === -1) return -1
    const closing = html[open + 1] === '/'
    const selfClosing = !closing && html.slice(open, end).trimEnd().endsWith('/')
    const tag = tagNameAt(html, open, end)
    const hMatch = /^h([1-6])$/u.exec(tag)
    if (hMatch) {
      return closing && Number(hMatch[1]) === level ? open : -1
    }
    if (BLOCK_TAGS.has(tag)) {
      if (HEADING_DISALLOWED_INNER_BLOCKS.has(tag)) return -1
      if (closing) {
        const matchIndex = openBlocks.lastIndexOf(tag)
        if (matchIndex === -1) return -1
        openBlocks.length = matchIndex
      } else if (!selfClosing) {
        if (tag === 'p' && hasText) return -1
        blockOpens++
        if (tag === 'p') paragraphOpens++
        if (blockOpens > MAX_HEADING_INNER_BLOCKS || paragraphOpens > MAX_HEADING_INNER_PARAGRAPHS) return -1
        openBlocks.push(tag)
      }
    }
    cursor = end + 1
  }
  return -1
}

function htmlToTextWithHeadings(
  html: string,
  preserveIndent = false,
): { text: string; headings: ExtractedHtmlHeading[] } {
  const rawLines: Array<{ text: string; headingLevel: number; headingTitle?: string }> = [{ text: '', headingLevel: 0 }]
  const normalizeLine = (text: string) => (
    preserveIndent ? text.replace(/^[\t ]+$/u, '') : text.replace(/[\t ]+/gu, ' ').trim()
  )
  let cursor = 0
  let headingLevel = 0
  let headingLineStart = -1
  let headingHasMatchingClose = false
  const closeHeading = (matchedClose: boolean) => {
    if (headingLevel > 0 && headingLineStart >= 0) {
      let firstIdx = -1
      let lastIdx = -1
      for (let i = headingLineStart; i < rawLines.length; i++) {
        const line = rawLines[i]!
        if (line.headingLevel > 0 && line.text.trim()) {
          if (firstIdx === -1) firstIdx = i
          lastIdx = i
        }
      }
      if (firstIdx >= 0) {
        if (matchedClose && lastIdx > firstIdx) {
          const slice = rawLines.slice(firstIdx, lastIdx + 1).map(item => normalizeLine(item.text))
          const collapsed = slice.filter((text, index, arr) => text || (index > 0 && arr[index - 1]))
          rawLines[firstIdx]!.headingTitle = collapsed.join('\n')
        }
        for (let i = firstIdx + 1; i < rawLines.length; i++) {
          rawLines[i]!.headingLevel = 0
        }
      }
    }
    headingLevel = 0
    headingLineStart = -1
    headingHasMatchingClose = false
  }
  const append = (chunk: string, level: number) => {
    if (!chunk) return
    const parts = decodeEntities(chunk).replace(/\r\n?/gu, '\n').split('\n')
    const first = rawLines[rawLines.length - 1]!
    first.text += parts[0]!
    if (level > 0 && parts[0]!.trim()) first.headingLevel = level
    for (let i = 1; i < parts.length; i++) {
      rawLines.push({ text: parts[i]!, headingLevel: level > 0 && parts[i]!.trim() ? level : 0 })
    }
  }
  while (cursor < html.length) {
    const open = html.indexOf('<', cursor)
    if (open === -1) { append(html.slice(cursor), headingLevel); break }
    if (open > cursor) append(html.slice(cursor, open), headingLevel)
    const skipped = skipIgnoredMarkup(html, open)
    if (skipped !== undefined) { cursor = skipped; continue }
    const end = findTagEndQuoteAware(html, open + 1)
    if (end === -1) { append(html.slice(open), headingLevel); break }
    const closing = html[open + 1] === '/'
    const selfClosing = !closing && html.slice(open, end).trimEnd().endsWith('/')
    const tag = tagNameAt(html, open, end)
    const hMatch = /^h([1-6])$/u.exec(tag)
    if (hMatch) {
      if (!closing && !selfClosing) {
        closeHeading(false)
        append('\n\n', 0)
        headingLevel = Number(hMatch[1])
        headingLineStart = rawLines.length - 1
        headingHasMatchingClose = findMatchingHeadingClose(html, end + 1, headingLevel) !== -1
      } else {
        closeHeading(closing && Number(hMatch[1]) === headingLevel)
        append('\n\n', 0)
      }
    } else if (tag === 'br' && !closing) append('\n', headingLevel)
    else if (BLOCK_TAGS.has(tag)) {
      if (!headingHasMatchingClose) closeHeading(false)
      append('\n\n', 0)
    }
    cursor = end + 1
  }
  closeHeading(false)
  const mapped = rawLines.map(item => ({
    text: normalizeLine(item.text),
    headingLevel: item.headingLevel,
    headingTitle: item.headingTitle,
  }))
  const filtered = mapped.filter((item, index, arr) => item.text || (index > 0 && arr[index - 1]!.text))
  let start = 0
  let stop = filtered.length
  while (start < stop && !filtered[start]!.text) start++
  while (stop > start && !filtered[stop - 1]!.text) stop--
  const finalLines = filtered.slice(start, stop)
  const headings: ExtractedHtmlHeading[] = []
  let offset = 0
  for (const line of finalLines) {
    if (line.headingLevel > 0 && line.text) {
      headings.push({ title: line.headingTitle ?? line.text, level: line.headingLevel, offset })
    }
    offset += line.text.length + 1
  }
  return { text: finalLines.map(line => line.text).join('\n'), headings }
}

function htmlToText(html: string, preserveIndent = false): string {
  return htmlToTextWithHeadings(html, preserveIndent).text
}

function extractBody(document: string): string {
  return /<(?:[\w-]+:)?body\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?body>/iu.exec(document)?.[1]
    ?? document
}

function extractDocumentTitle(document: string) {
  const headings = htmlToTextWithHeadings(extractBody(document), true).headings
    .map(({ title, level }) => ({ title: title.trim(), level }))
    .filter(heading => heading.title)
  const title = /<(?:[\w-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?title>/iu.exec(document)?.[1]
  return { documentTitle: htmlToText(title ?? ''), headings }
}

function extractOpfBookTitle(opf: string): string {
  const raw = /<(?:[\w-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?title>/iu.exec(opf)?.[1]
  return raw ? htmlToText(raw) : ''
}

function extractGuideRoles(
  opf: string,
  packageDirectory: string,
): { frontMatterPaths: Set<string>; tocPaths: Set<string> } {
  const frontMatterPaths = new Set<string>()
  const tocPaths = new Set<string>()
  const guide = /<(?:[\w-]+:)?guide\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?guide\s*>/iu.exec(opf)?.[1]
  if (!guide) return { frontMatterPaths, tocPaths }
  for (const reference of allTagAttributes(guide, 'reference')) {
    const type = reference.type?.trim().toLowerCase()
    if (!type || !reference.href) continue
    try {
      const archivePath = resolveManifestArchivePath(packageDirectory, reference.href)
      if (type === 'toc') tocPaths.add(archivePath)
      else if (FRONT_MATTER_GUIDE_TYPES.has(type)) frontMatterPaths.add(archivePath)
    } catch {
      continue
    }
  }
  return { frontMatterPaths, tocPaths }
}

function splitTokens(raw?: string): string[] {
  return raw ? raw.toLowerCase().split(/\s+/u).filter(Boolean) : []
}

function localTagNameAt(html: string, start: number, end: number): string {
  let cursor = start + 1
  if (html[cursor] === '/') cursor++
  let begin = cursor
  while (cursor < end && /[A-Za-z0-9:-]/u.test(html[cursor])) {
    if (html[cursor] === ':') begin = cursor + 1
    cursor++
  }
  return html.slice(begin, cursor).toLowerCase()
}

function findMatchingElementEnd(html: string, openStart: number, targetTag: string): number {
  let depth = 0
  let cursor = openStart
  while (cursor < html.length) {
    const open = html.indexOf('<', cursor)
    if (open === -1) return -1
    const end = findTagEndQuoteAware(html, open + 1)
    if (end === -1) return -1
    const tag = localTagNameAt(html, open, end)
    if (tag === targetTag) {
      const closing = html[open + 1] === '/'
      const selfClosing = !closing && html.slice(open, end).trimEnd().endsWith('/')
      if (closing) {
        depth--
        if (depth === 0) return end + 1
      } else if (!selfClosing) {
        depth++
      } else if (depth === 0) {
        return end + 1
      }
    }
    cursor = end + 1
  }
  return -1
}

function classifyNestedTocDocument(bodyHtml: string): 'toc' | 'mixed' {
  const beforeParts: string[] = []
  const afterParts: string[] = []
  let seenToc = false
  let segmentStart = 0
  let cursor = 0
  while (cursor < bodyHtml.length) {
    const open = bodyHtml.indexOf('<', cursor)
    if (open === -1) break
    const skipped = skipIgnoredMarkup(bodyHtml, open)
    if (skipped !== undefined) { cursor = skipped; continue }
    const end = findTagEndQuoteAware(bodyHtml, open + 1)
    if (end === -1) break
    const closing = bodyHtml[open + 1] === '/'
    const tag = localTagNameAt(bodyHtml, open, end)
    if (!closing && tag) {
      const tokens = splitTokens(attributes(bodyHtml.slice(open + 1, end))['epub:type'])
      if (tokens.includes('toc')) {
        const closeEnd = findMatchingElementEnd(bodyHtml, open, tag)
        if (closeEnd === -1) return 'mixed'
        const target = seenToc ? afterParts : beforeParts
        target.push(bodyHtml.slice(segmentStart, open))
        seenToc = true
        segmentStart = closeEnd
        cursor = closeEnd
        continue
      }
    }
    cursor = end + 1
  }
  const tailTarget = seenToc ? afterParts : beforeParts
  tailTarget.push(bodyHtml.slice(segmentStart))
  if (!seenToc) return 'mixed'

  const isOutsideTocProseLine = (line: string) => (
    isChapterOrPrologueLine(line, true)
    || (!isFrontMatterMetaLine(line) && !TOC_SCAFFOLD_LINE.test(line))
  )
  const afterLines = htmlToText(afterParts.join(' '), false)
    .split(/\n+/u)
    .map(line => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
  if (afterLines.some(isOutsideTocProseLine)) return 'mixed'

  const { text: beforeText, headings: beforeHeadings } = htmlToTextWithHeadings(beforeParts.join(' '), false)
  if (beforeHeadings.some(heading => (
    Boolean(extractNumberedTitleSegment(heading.title)) || isChapterOrPrologueLine(heading.title, true)
  ))) {
    return 'mixed'
  }
  const beforeBodyLines = bodyLinesExcludingHeadings(beforeText, beforeHeadings)
  return beforeBodyLines.some(isOutsideTocProseLine) ? 'mixed' : 'toc'
}

function classifyEpubType(document: string, manifestProperties: string): 'none' | 'front' | 'toc' | 'mixed' {
  const bodyHtml = extractBody(document)
  let hasNestedToc = false
  for (let cursor = 0; cursor < bodyHtml.length;) {
    const open = bodyHtml.indexOf('<', cursor)
    if (open === -1) break
    const skipped = skipIgnoredMarkup(bodyHtml, open)
    if (skipped !== undefined) { cursor = skipped; continue }
    const end = findTagEndQuoteAware(bodyHtml, open + 1)
    if (end === -1) break
    if (bodyHtml[open + 1] !== '/') {
      const tokens = splitTokens(attributes(bodyHtml.slice(open + 1, end))['epub:type'])
      if (tokens.some(token => BODY_MATTER_EPUB_TYPES.has(token))) return 'mixed'
      if (tokens.includes('toc')) hasNestedToc = true
    }
    cursor = end + 1
  }
  const rootTokens = [
    ...splitTokens(manifestProperties),
    ...splitTokens(firstTagAttributes(document, 'body')?.['epub:type']),
  ]
  if (rootTokens.some(token => BODY_MATTER_EPUB_TYPES.has(token))) return 'mixed'
  if (rootTokens.includes('toc')) return 'toc'
  const rootIsFront = rootTokens.some(token => FRONT_MATTER_EPUB_TYPES.has(token))
  if (hasNestedToc) return classifyNestedTocDocument(bodyHtml)

  const trimmedBody = bodyHtml.trim()
  const leadingBlock = /^<(?:[\w-]+:)?(section|div|article|nav)\b([^>]*)>/iu.exec(trimmedBody)
  if (leadingBlock) {
    const blockTag = leadingBlock[1]!.toLowerCase()
    const blockTokens = splitTokens(attributes(leadingBlock[2]!)['epub:type'])
    const isFrontBlock = blockTokens.some(token => FRONT_MATTER_EPUB_TYPES.has(token))
    if (isFrontBlock) {
      const closeEnd = findMatchingElementEnd(trimmedBody, 0, blockTag)
      if (closeEnd === -1) return 'mixed'
      const trailingLines = htmlToText(trimmedBody.slice(closeEnd), false)
        .split(/\n+/u)
        .map(line => line.replace(/\s+/gu, ' ').trim())
        .filter(Boolean)
      if (trailingLines.length === 0) return 'front'
      if (
        rootIsFront
        && trailingLines.every(line => !isChapterOrPrologueLine(line, true) && isFrontMatterMetaLine(line))
      ) {
        return 'front'
      }
      return 'mixed'
    }
  }
  return rootIsFront ? 'front' : 'none'
}

function extractNumberedTitleSegment(label: string): {
  number: number
  markerText: string
  segment: string
  subtitle: string
  hasSubtitle: boolean
  rawAfterMarker: string
} | undefined {
  const searchable = label.replace(/[-—–－_·:：/|｜【】[\]《》〈〉（）()](?=chapter\s)/giu, ' ')
  const marker = findChapterMarker(searchable)
  if (!marker || label[marker.end] === '的') return undefined
  if (!Number.isSafeInteger(marker.number) || marker.number < 1) return undefined
  if (marker.index > 0 && !/[\s\-—–－_·:：/|｜【】[\]《》〈〉（）()]$/u.test(label.slice(0, marker.index))) {
    return undefined
  }
  const markerText = label.slice(marker.index, marker.end).trim()
  const segment = label.slice(marker.index).trim()
  const rawAfterMarker = label.slice(marker.end)
  const subtitle = rawAfterMarker.replace(/^[\s：:·—–\-_｜|]+/u, '').trim()
  return { number: marker.number, markerText, segment, subtitle, hasSubtitle: subtitle.length > 0, rawAfterMarker }
}

function isChapterOrPrologueLine(rawLine: string, includePrologue: boolean): boolean {
  const trimmed = rawLine.trim()
  if (!trimmed) return false
  if (includePrologue && isPrologueHeadingLine(trimmed)) return true
  return Boolean(parseReferenceHeadingLine(trimmed))
}

function documentHasChapterOrPrologue(
  body: string,
  titles: ReturnType<typeof extractDocumentTitle>,
): boolean {
  if (
    titles.documentTitle
    && (Boolean(extractNumberedTitleSegment(titles.documentTitle)) || isChapterOrPrologueLine(titles.documentTitle, true))
  ) {
    return true
  }
  if (titles.headings.some(heading => Boolean(extractNumberedTitleSegment(heading.title)) || isChapterOrPrologueLine(heading.title, true))) {
    return true
  }
  return body.split('\n').some(line => isChapterOrPrologueLine(line, true))
}

function bodyLinesExcludingHeadings(
  text: string,
  headings: ReadonlyArray<{ title: string; level: number }>,
): string[] {
  const headingTexts = new Set(headings.map(heading => heading.title.replace(/\s+/gu, ' ').trim()))
  return text.split(/\n+/u).map(part => part.replace(/\s+/gu, ' ').trim()).filter(part => part.length > 0 && !headingTexts.has(part))
}

function isFrontMatterMetaLine(line: string): boolean {
  let nonMetaUnits = 0
  const unquoted = line.replace(QUOTED_SPAN, (quoted) => {
    if (!FRONT_MATTER_BOILERPLATE_LINE.test(quoted)) nonMetaUnits += countDraftUnits(quoted)
    return ''
  })
  if (FRONT_MATTER_BOILERPLATE_LINE.test(unquoted)) {
    for (const sentence of unquoted.split(/(?<=[。！？!?])|(?<=[.!?])\s+/u)) {
      const trimmed = sentence.trim()
      if (trimmed && !FRONT_MATTER_BOILERPLATE_LINE.test(trimmed) && !FRONT_MATTER_LABEL_LINE.test(trimmed) && !SHORT_METADATA_KV_LINE.test(trimmed)) {
        nonMetaUnits += countDraftUnits(trimmed)
      }
    }
    return nonMetaUnits < 20
  }
  return FRONT_MATTER_LABEL_LINE.test(line) && countDraftUnits(line) <= 30
}

function hasSubstantiveProse(
  body: string,
  headings: ReadonlyArray<{ title: string; level: number }>,
  options: { allowTocScaffold?: boolean; allowMetadataKv?: boolean } = {},
): boolean {
  const rawLines = bodyLinesExcludingHeadings(body, headings)
  const hasMetaSignal = Boolean(options.allowMetadataKv) || rawLines.some(isFrontMatterMetaLine)
  const lines = rawLines.filter(part => (
    !isFrontMatterMetaLine(part)
    && (!options.allowTocScaffold || !TOC_SCAFFOLD_LINE.test(part))
    && (!hasMetaSignal || !SHORT_METADATA_KV_LINE.test(part))
  ))
  if (lines.length === 0) return false
  let maxLineUnits = 0
  let totalUnits = 0
  for (const line of lines) {
    const units = countDraftUnits(line)
    if (units > maxLineUnits) maxLineUnits = units
    totalUnits += units
  }
  if (maxLineUnits >= 35 || totalUnits >= 60) return true
  const hasNarrativeSentence = lines.some(part => NARRATIVE_SENTENCE_END.test(part) && countDraftUnits(part) >= 8)
  if (hasNarrativeSentence && (lines.length >= 2 || totalUnits >= 12)) return true
  if (hasMetaSignal || options.allowTocScaffold) return false
  return lines.length >= 3 && totalUnits >= 20
}

function anchorTagKind(html: string, open: number, end: number): 'open' | 'close' | 'self' | null {
  const closing = html[open + 1] === '/'
  if (tagNameAt(html, open, end) !== 'a') return null
  const afterName = open + (closing ? 3 : 2)
  if (afterName < end && !/[\s/]/u.test(html[afterName]!)) return null
  return closing ? 'close' : html.slice(open, end).trimEnd().endsWith('/') ? 'self' : 'open'
}

function findAnchorCloseEnd(html: string, from: number): number {
  for (let cursor = from; cursor < html.length;) {
    const open = html.indexOf('<', cursor)
    if (open === -1) return -1
    const end = findTagEndQuoteAware(html, open + 1)
    if (end === -1) return -1
    const kind = anchorTagKind(html, open, end)
    if (kind === 'close') return end + 1
    if (kind === 'open') return -1
    cursor = end + 1
  }
  return -1
}

function stripAnchorElements(html: string): { withoutAnchors: string; anchorCount: number } {
  const parts: string[] = []
  let anchorCount = 0
  for (let cursor = 0; cursor < html.length;) {
    const open = html.indexOf('<', cursor)
    const end = open === -1 ? -1 : findTagEndQuoteAware(html, open + 1)
    if (end === -1) { parts.push(html.slice(cursor)); break }
    const kind = anchorTagKind(html, open, end)
    if (!kind || kind === 'close') { parts.push(html.slice(cursor, end + 1)); cursor = end + 1; continue }
    if (open > cursor) parts.push(html.slice(cursor, open))
    const closeEnd = kind === 'open' && attributes(html.slice(open + 2, end)).href?.trim()
      ? findAnchorCloseEnd(html, end + 1)
      : -1
    if (closeEnd === -1) { cursor = end + 1; continue }
    parts.push(' ')
    anchorCount++
    cursor = closeEnd
  }
  return { withoutAnchors: parts.join(''), anchorCount }
}

function isTocFrontMatter(
  document: string,
  titles: ReturnType<typeof extractDocumentTitle>,
  hasExplicitTocMetadata: boolean,
): boolean {
  const { withoutAnchors, anchorCount } = stripAnchorElements(extractBody(document))
  const nonLinkText = htmlToText(withoutAnchors, false)
  const nonLinkHeadings = extractDocumentTitle(withoutAnchors).headings
  const nonLinkBody = bodyLinesExcludingHeadings(nonLinkText, nonLinkHeadings)
    .filter(part => !isFrontMatterMetaLine(part) && !TOC_SCAFFOLD_LINE.test(part))
  const hasNonLinkChapterHeading = Boolean(titles.documentTitle && (extractNumberedTitleSegment(titles.documentTitle) || isChapterOrPrologueLine(titles.documentTitle, true)))
    || nonLinkHeadings.some(heading => Boolean(extractNumberedTitleSegment(heading.title)) || isChapterOrPrologueLine(heading.title, true))
  const nonChapterBody = nonLinkBody.filter(line => !isChapterOrPrologueLine(line, true))
  const hasNonLinkChapterLine = nonLinkBody.some(line => isChapterOrPrologueLine(line, true))
  if ((hasNonLinkChapterHeading || hasNonLinkChapterLine) && nonChapterBody.length > 0) return false
  if (hasSubstantiveProse(nonChapterBody.join('\n\n'), nonLinkHeadings, { allowTocScaffold: true })) return false
  if (anchorCount >= 2) return true
  if (anchorCount === 1) return !hasNonLinkChapterHeading && !hasNonLinkChapterLine && nonLinkBody.length === 0
  return hasExplicitTocMetadata
}

function normalizeHeadingComparison(value: string): string {
  return value.replace(/\s+/gu, ' ').trim().toLowerCase()
}

function shiftHeadings(
  headings: ReadonlyArray<ExtractedHtmlHeading>,
  delta: number,
  minOffset = 0,
): ExtractedHtmlHeading[] {
  return headings
    .filter(heading => heading.offset >= minOffset)
    .map(heading => ({ ...heading, offset: heading.offset + delta }))
}

function remainingHasChapterWithBody(
  remaining: string,
  explicitHeadingOffsets: ReadonlySet<number>,
  docNumber: number,
): boolean {
  const lines = remaining.split('\n')
  let nextNonEmptyIndex = -1
  let offset = 0
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!
    const lineOffset = offset
    offset += rawLine.length + 1
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const isExplicitHeading = explicitHeadingOffsets.has(lineOffset)
    const parsed = parseReferenceHeadingLine(trimmed)
    let foundNumber: number | undefined
    if (parsed) {
      if ((!isExplicitHeading && parsed.weak) || parsed.number === undefined) continue
      foundNumber = parsed.number
    } else if (isExplicitHeading) {
      foundNumber = extractNumberedTitleSegment(trimmed)?.number
    }
    if (foundNumber === undefined) continue
    if (nextNonEmptyIndex <= index) {
      nextNonEmptyIndex = index + 1
      while (nextNonEmptyIndex < lines.length && !lines[nextNonEmptyIndex]!.trim()) {
        nextNonEmptyIndex++
      }
    }
    if (nextNonEmptyIndex >= lines.length) return false
    return foundNumber !== docNumber
  }
  return false
}

function resolveChapterTitleAndContent(
  body: string,
  bodyHeadings: ReadonlyArray<ExtractedHtmlHeading>,
  titles: ReturnType<typeof extractDocumentTitle>,
  author: boolean,
  bookTitle: string,
): { title: string; content: string; headings: ExtractedHtmlHeading[] } {
  const firstHeadingObj = titles.headings[0]
  const firstHeading = firstHeadingObj?.title ?? ''
  const docTitle = titles.documentTitle
  if (author || !docTitle) {
    return { title: firstHeading || docTitle, content: body, headings: [...bodyHeadings] }
  }
  const docNumbered = extractNumberedTitleSegment(docTitle)
  const firstHeadingNumbered = firstHeading ? extractNumberedTitleSegment(firstHeading) : undefined
  const firstHeadingAtStart = Boolean(bodyHeadings[0]) && body.slice(0, bodyHeadings[0]!.offset).trim() === ''
  if (firstHeadingNumbered && (firstHeadingAtStart || !docNumbered || firstHeadingNumbered.number === docNumbered.number)) {
    return { title: firstHeading, content: body, headings: [...bodyHeadings] }
  }
  if (!docNumbered) {
    return { title: firstHeading || docTitle, content: body, headings: [...bodyHeadings] }
  }
  if (!firstHeadingObj || firstHeadingObj.level > 1 || !firstHeadingAtStart) {
    const resolvedTitle = docNumbered.segment
    const hasMore = remainingHasChapterWithBody(body, new Set(bodyHeadings.map(heading => heading.offset)), docNumbered.number)
    return {
      title: resolvedTitle,
      content: hasMore ? `${resolvedTitle}\n\n${body}` : body,
      headings: hasMore
        ? [{ title: resolvedTitle, level: 1, offset: 0 }, ...shiftHeadings(bodyHeadings, resolvedTitle.length + 2)]
        : [...bodyHeadings],
    }
  }
  const normalizedHeading = firstHeading
    .split('\n')
    .map(line => line.replace(/[\t ]+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n')
  const h1Norm = normalizeHeadingComparison(normalizedHeading)
  const subNorm = normalizeHeadingComparison(docNumbered.subtitle)
  const bookNorm = bookTitle ? normalizeHeadingComparison(bookTitle) : ''
  const subtitleStartsWithH1Suffix = subNorm.startsWith(h1Norm)
    && /^\s*(?:[-—–_|｜·/:：]|[(（[《【])/u.test(subNorm.slice(h1Norm.length))
  const subtitleIsBookSuffix = /^\s+[-—–_|｜/]\s+/u.test(docNumbered.rawAfterMarker)
    || (Boolean(bookNorm) && subNorm === bookNorm)

  let resolvedTitle: string
  let h1RepresentedInTitle: boolean
  if (!docNumbered.hasSubtitle || subNorm === h1Norm || subtitleStartsWithH1Suffix || subtitleIsBookSuffix) {
    resolvedTitle = `${docNumbered.markerText} ${normalizedHeading}`
    h1RepresentedInTitle = true
  } else {
    resolvedTitle = docNumbered.segment
    h1RepresentedInTitle = false
  }

  const headingPrefix = `${normalizedHeading}\n\n`
  const strippedHeadingPrefix = h1RepresentedInTitle && body.startsWith(headingPrefix)
  const contentBody = strippedHeadingPrefix
    ? body.slice(headingPrefix.length)
    : body
  const contentHeadings = strippedHeadingPrefix
    ? shiftHeadings(bodyHeadings, -headingPrefix.length, headingPrefix.length)
    : [...bodyHeadings]
  const subsequentOffsets = new Set(
    (strippedHeadingPrefix ? contentHeadings : contentHeadings.filter(heading => heading.offset > 0))
      .map(heading => heading.offset),
  )
  const hasMore = remainingHasChapterWithBody(contentBody, subsequentOffsets, docNumbered.number)
  return {
    title: resolvedTitle,
    content: hasMore ? `${resolvedTitle}\n\n${contentBody}` : contentBody,
    headings: hasMore
      ? [{ title: resolvedTitle, level: 1, offset: 0 }, ...shiftHeadings(contentHeadings, resolvedTitle.length + 2)]
      : contentHeadings,
  }
}

function openArchive(buffer: Buffer): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, {
      autoClose: false,
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
      strictFileNames: true,
    }, (error, zip) => {
      if (error || !zip) reject(new EpubExtractionError('EPUB_INVALID_ARCHIVE'))
      else resolve(zip)
    })
  })
}

function indexEntries(zip: yauzl.ZipFile, limits: EpubExtractionLimits): Promise<Map<string, yauzl.Entry>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, yauzl.Entry>()
    const fail = (error: unknown) => {
      zip.close()
      reject(error instanceof EpubExtractionError ? error : new EpubExtractionError('EPUB_INVALID_ARCHIVE'))
    }
    zip.once('error', fail)
    zip.on('entry', (entry: yauzl.Entry) => {
      try {
        if (entries.size >= limits.maxEntries) {
          throw new EpubExtractionError('EPUB_EXPANSION_LIMIT')
        }
        const name = normalizeArchivePath(entry.fileName)
        if (entry.isEncrypted()) throw new EpubExtractionError('EPUB_DRM_UNSUPPORTED')
        if (entries.has(name)) invalidArchive()
        entries.set(name, entry)
        zip.readEntry()
      } catch (error) {
        fail(error)
      }
    })
    zip.once('end', () => resolve(entries))
    zip.readEntry()
  })
}

async function readEntry(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  limits: EpubExtractionLimits,
  consumed: { bytes: number },
): Promise<string> {
  if (entry.uncompressedSize > limits.maxEntryBytes
    || entry.uncompressedSize > limits.maxExtractedBytes - consumed.bytes) {
    throw new EpubExtractionError('EPUB_EXPANSION_LIMIT')
  }
  const stream = await new Promise<Readable>((resolve, reject) => {
    zip.openReadStream(entry, (error, opened) => {
      if (error || !opened) reject(new EpubExtractionError('EPUB_INVALID_ARCHIVE'))
      else resolve(opened)
    })
  })
  const chunks: Buffer[] = []
  let entryBytes = 0
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    entryBytes += bytes.length
    if (entryBytes > limits.maxEntryBytes || entryBytes > limits.maxExtractedBytes - consumed.bytes) {
      stream.destroy()
      throw new EpubExtractionError('EPUB_EXPANSION_LIMIT')
    }
    chunks.push(bytes)
  }
  consumed.bytes += entryBytes
  try {
    const content = Buffer.concat(chunks)
    if (content.length >= 2 && content[0] === 0xff && content[1] === 0xfe) {
      return new TextDecoder('utf-16le', { fatal: true }).decode(content)
    }
    if (content.length >= 2 && content[0] === 0xfe && content[1] === 0xff) {
      return new TextDecoder('utf-16be', { fatal: true }).decode(content)
    }
    if (content.length >= 4 && content[0] === 0x3c && content[1] === 0x00
      && content[2] === 0x3f && content[3] === 0x00) {
      return new TextDecoder('utf-16le', { fatal: true }).decode(content)
    }
    if (content.length >= 4 && content[0] === 0x00 && content[1] === 0x3c
      && content[2] === 0x00 && content[3] === 0x3f) {
      return new TextDecoder('utf-16be', { fatal: true }).decode(content)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    throw new EpubExtractionError('EPUB_INVALID_ARCHIVE')
  }
}

export async function extractEpubChapters(
  archive: Buffer,
  overrides: Partial<EpubExtractionLimits> = {},
  authorOrOptions: boolean | { author?: boolean; includeHeadings?: boolean } = false,
): Promise<EpubChapter[]> {
  const author = typeof authorOrOptions === 'boolean' ? authorOrOptions : Boolean(authorOrOptions.author)
  const includeHeadings = typeof authorOrOptions === 'boolean'
    ? authorOrOptions
    : Boolean(authorOrOptions.includeHeadings || author)
  const limits = { ...DEFAULT_LIMITS, ...overrides }
  if (!Buffer.isBuffer(archive) || archive.length === 0) invalidArchive()
  const zip = await openArchive(archive)
  try {
    const entries = await indexEntries(zip, limits)
    const containerEntry = entries.get('META-INF/container.xml')
    if (!containerEntry) invalidArchive()
    const consumed = { bytes: 0 }
    const container = await readEntry(zip, containerEntry, limits, consumed)
    const packagePath = firstTagAttributes(container, 'rootfile')?.['full-path']
    if (!packagePath) invalidArchive()
    const normalizedPackagePath = normalizeArchivePath(packagePath)
    const packageEntry = entries.get(normalizedPackagePath)
    if (!packageEntry) invalidArchive()
    const opf = await readEntry(zip, packageEntry, limits, consumed)
    const packageDirectory = path.posix.dirname(normalizedPackagePath)
    const manifest = new Map<string, ManifestItem>()
    const manifestByArchivePath = new Map<string, ManifestItem>()
    for (const item of allTagAttributes(opf, 'item')) {
      if (!item.id || !item.href || manifest.has(item.id)) invalidArchive()
      const manifestItem = {
        href: item.href,
        mediaType: item['media-type'] ?? '',
        properties: item.properties ?? '',
      }
      const archivePath = resolveManifestArchivePath(packageDirectory, manifestItem.href)
      if (manifestByArchivePath.has(archivePath)) invalidArchive()
      manifest.set(item.id, manifestItem)
      manifestByArchivePath.set(archivePath, manifestItem)
    }

    const encryptionEntry = entries.get('META-INF/encryption.xml')
    if (encryptionEntry) {
      const encryptionXml = await readEntry(zip, encryptionEntry, limits, consumed)
      assertSupportedEncryption(encryptionXml, manifestByArchivePath, entries)
    }

    const opfBookTitle = extractOpfBookTitle(opf)
    const guideRoles = extractGuideRoles(opf, packageDirectory)
    const extractedEntries: Array<{ chapter: EpubChapter; isFrontMatter: boolean }> = []
    for (const itemref of allTagAttributes(opf, 'itemref')) {
      if (itemref.linear?.toLowerCase() === 'no') continue
      const item = itemref.idref ? manifest.get(itemref.idref) : undefined
      if (!item) invalidArchive()
      if (!['application/xhtml+xml', 'text/html'].includes(item.mediaType.toLowerCase())) continue
      if (item.properties.split(/\s+/u).includes('nav')) continue
      const documentPath = resolveManifestArchivePath(packageDirectory, item.href)
      const documentEntry = entries.get(documentPath)
      if (!documentEntry) invalidArchive()
      const document = visibleMarkup(await readEntry(zip, documentEntry, limits, consumed))
      const { text: body, headings: bodyHeadings } = htmlToTextWithHeadings(extractBody(document), author)
      if (!body.trim()) continue
      const titles = extractDocumentTitle(document)
      const stem = path.posix.parse(documentPath).name
      let isFrontMatter = false
      if (!author) {
        const epubType = classifyEpubType(document, item.properties)
        if (epubType !== 'mixed') {
          const hasTocMeta = guideRoles.tocPaths.has(documentPath) || epubType === 'toc'
          const hasTocSignal = hasTocMeta
            || FRONT_MATTER_TOC_STEM.test(stem)
            || FRONT_MATTER_TOC_STEM.test(itemref.idref ?? '')
          if (hasTocSignal && isTocFrontMatter(document, titles, hasTocMeta)) {
            isFrontMatter = true
          } else {
            const hasExplicitFrontMeta = guideRoles.frontMatterPaths.has(documentPath) || epubType === 'front'
            const hasFrontSignal = hasExplicitFrontMeta
              || FRONT_MATTER_STEM.test(stem)
              || FRONT_MATTER_STEM.test(itemref.idref ?? '')
            isFrontMatter = hasFrontSignal
              && !documentHasChapterOrPrologue(body, titles)
              && !hasSubstantiveProse(body, titles.headings, { allowMetadataKv: hasExplicitFrontMeta })
          }
        }
      }
      const resolved = resolveChapterTitleAndContent(body, bodyHeadings, titles, author, opfBookTitle)
      const chapter: EpubChapter = resolved.title
        ? {
            title: resolved.title,
            content: resolved.content,
            ...(author
              ? titles
              : includeHeadings && resolved.headings.length > 0
                ? { headings: resolved.headings }
                : {}),
          }
        : { title: stem, titleFromPath: true, content: resolved.content }
      extractedEntries.push({ chapter, isFrontMatter })
    }
    const firstRealIndex = extractedEntries.findIndex(entry => !entry.isFrontMatter)
    const chapters = (firstRealIndex > 0 ? extractedEntries.slice(firstRealIndex) : extractedEntries)
      .map(entry => entry.chapter)
    if (chapters.length === 0) invalidArchive()
    return chapters
  } catch (error) {
    if (error instanceof EpubExtractionError) throw error
    throw new EpubExtractionError('EPUB_INVALID_ARCHIVE')
  } finally {
    zip.close()
  }
}
