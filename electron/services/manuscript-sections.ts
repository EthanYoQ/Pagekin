import { createHash } from 'node:crypto'
import type { AuthorImportChoice, AuthorImportDecision } from '../../src/shared/author-manuscript-import'
import { CHAPTER_MARKER, findChapterMarker, parseChapterOrdinal } from '../../src/shared/chapter-ordinal'
import { countDraftUnits, hasDraftUnits } from '../../src/shared/draft-units'
import { MAX_IMPORT_CHAPTERS, MAX_IMPORT_SOURCE_FILES } from '../../src/shared/import-limits'
import type { EpubChapter } from './epub-extraction-service'
import type { InspectedImportChapter } from './import-inspection-store'

export interface ManuscriptPage {
  sourceIndex: number
  page?: number
  title: string
  number?: number
  content: string
  headings?: EpubChapter['headings']
  titleFromPath?: true
}

interface Boundary {
  line: number
  offset: number
  body: number
  weak: boolean
  proseZero: boolean
  level: number
  number: number
  title: string
}

interface Section {
  choice: AuthorImportChoice
  source: string
  title: string
  body: number
  fallback?: { number: number; title: string }
  prefix?: string
  separator?: AuthorImportChoice
  start?: AuthorImportChoice
  pagekinTxtExport?: true
}

const lineBreak = /\r\n|\r|\n/gu
const sentenceEnd = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*$/u
const prologue = /^(?:序章|序言|楔子|引子|前言|prologue)(?:$|[\s:：·、.－–—_｜《【「“"（(-])/iu
const TRAILING_CHAPTER_SEPARATOR = /(?:^|\r?\n)(?:\r?\n)?---[ \t]*(?:\r?\n)*$/u
const RE_REF_CN_LEADING_PROSE_PUNCT = /^(?:[，；]|。(?!。*$))/u
const RE_REF_CN_PROSE_BODY_START = /^[\p{L}\p{N}\p{Pe}\p{Pf}]/u
const RE_REF_CN_PROSE_PERIOD_END = /。[\p{Pe}\p{Pf}"']*$/u
const PAGEKIN_TXT_BANNER = /^\ufeff?(?:[ \t]*\r?\n)*([^\r\n]+)\r?\n(={2,})[ \t]*\r?\n(?:[ \t]*\r?\n)+/u
const PAGEKIN_MD_HEADER = /^\ufeff?(?:[ \t]*\r?\n)*(#[ \t]+\S[^\r\n]*)\r?\n(?:[ \t]*\r?\n)+>[ \t]*[^\r\n]*·[^\r\n]*\r?\n(?:[ \t]*\r?\n)+---[ \t]*(?:\r?\n(?:[ \t]*\r?\n)*|$)/u
const OUTLINE_HEADING_PREFIX = /^#{1,3}[ \t]+(?:(?:情节大纲|故事大纲|剧情大纲|章节大纲|大纲|故事梗概|剧情梗概|内容梗概|梗概|故事简介|剧情简介|内容简介|plot[ \t]+outline|story[ \t]+outline|chapter[ \t]+outline|outline|story[ \t]+synopsis|synopsis|(?:story|plot)[ \t]+summary|プロットアウトライン|あらすじ)(?:$|\s|[:：])|(?:简介|summary)(?:$|[ \t]*[:：]))/iu
const PLAIN_OUTLINE_HEADING = /^(?:(?:情节大纲|故事大纲|剧情大纲|章节大纲|大纲|故事梗概|剧情梗概|内容梗概|梗概|故事简介|剧情简介|内容简介|plot[ \t]+outline|story[ \t]+outline|chapter[ \t]+outline|outline|story[ \t]+synopsis|synopsis|(?:story|plot)[ \t]+summary|プロットアウトライン|あらすじ)(?:$|[\s:：])|(?:简介|summary)(?:$|[ \t]*[:：]))/iu
const VOLUME_HEADING = /^(?:第[一二三四五六七八九十百千万零〇\d]+[卷部篇册辑季]|卷[一二三四五六七八九十百千万零〇\d]+|[上中下前后终外番][卷部篇]|(?:(?:volume|part|book|act)\s+|vol\.?\s*)(?:[ivxlcdm]+|\d+|one|two|three|four|five|six|seven|eight|nine|ten))(?:$|[\s:：·—–\-－（(])/iu

function closedFences(content: string) {
  const tokens = Array.from(content.matchAll(/^[\t ]*(~{3,}|\x60{3,})([^\r\n]*)/gmu), match => ({
    delimiter: match[1],
    suffix: match[2],
    offset: match.index,
    end: match.index + match[0].length,
  }))
  const maxCloseAfter = new Array<{ '~': number; '\x60': number }>(tokens.length)
  let maxTilde = 0
  let maxTick = 0
  for (let i = tokens.length - 1; i >= 0; i--) {
    maxCloseAfter[i] = { '~': maxTilde, '\x60': maxTick }
    const token = tokens[i]
    if (!token.suffix.trim()) {
      if (token.delimiter[0] === '~') maxTilde = Math.max(maxTilde, token.delimiter.length)
      else maxTick = Math.max(maxTick, token.delimiter.length)
    }
  }
  const fences = new Map<number, number>()
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i]
    const kind = open.delimiter[0] === '~' ? '~' : '\x60'
    if (open.suffix.includes(kind) || open.delimiter.length > maxCloseAfter[i][kind]) continue
    for (let j = i + 1; j < tokens.length; j++) {
      const candidate = tokens[j]
      if (candidate.delimiter[0] === kind && candidate.delimiter.length >= open.delimiter.length && !candidate.suffix.trim()) {
        fences.set(open.offset, candidate.end)
        i = j
        break
      }
    }
  }
  return fences
}

function* boundaries(page: ManuscriptPage) {
  const fences = closedFences(page.content)
  let consumed = 0
  let numbered = false
  let line = 0
  let headingIndex = 0
  for (const match of page.content.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)) {
    line++
    consumed = fences.get(match.index) ?? consumed
    if (match.index < consumed) continue
    const label = match[0].trim()
    if (!label) continue
    const heading = page.headings?.[headingIndex]
    const visible = heading && (heading.title === label || (heading.title.startsWith(label + '\n') && page.content.startsWith(heading.title, match.index)))
    if (visible) {
      headingIndex++
      consumed = match.index + heading.title.length
    }
    const level = visible ? heading.level : /^(#{1,6})\s+/u.exec(label)?.[1].length ?? 0
    const text = visible ? heading.title.replace(/\n+/gu, ' ') : label.slice(level).trimStart()
    const marker = CHAPTER_MARKER.exec(text)
    if (marker?.index === 0 && text[marker[0].length] === '的') continue
    const number = marker?.index === 0
      ? parseChapterOrdinal(marker[1] ?? marker[2]) ?? NaN
      : prologue.test(text) ? 0 : visible && line === 1 ? page.number : undefined
    if (number === undefined || (number === 0 && numbered)) continue
    if (!level && marker?.index === 0 && /^\s*(?:[,，；;]|。(?!。*$))/u.test(text.slice(marker[0].length))) continue
    if (number > 0) numbered = true
    const title = marker?.index === 0 ? text.slice(marker[0].length).replace(/^[\s：:·—-]+/u, '') || text : text
    const offset = match.index
    const after = visible && heading.title.includes('\n')
      ? consumed + (page.content[consumed] === '\n' ? 1 : 0)
      : offset + match[0].length
    const gap = /^(?:\r\n|\n|\r)/u.exec(page.content.slice(after))?.[0] ?? ''
    const suffix = marker?.index === 0 ? text.slice(marker[0].length) : ''
    const weak = !visible && !level && /^\s*[\p{L}\p{N}]/u.test(suffix) && sentenceEnd.test(text)
    const proseZero = Boolean(marker?.index === 0 && number === 0 && weak && (!/^\s/u.test(suffix) || /^\s+[a-z]/u.test(suffix)))
    yield { line, offset, body: after + gap.length, weak, proseZero, level, number, title }
  }
}

function lines(text: string) {
  let count = 0
  const matches = text.matchAll(lineBreak)
  while (!matches.next().done) count++
  return /[\r\n]$/u.test(text) ? count : count + 1
}

function excerpt(text: string) {
  return text.length <= 220 ? text : text.slice(0, 160) + '…' + text.slice(-55)
}

function matchesPagekinBannerRule(equals: string, bookTitle: string, rawTitle: string): boolean {
  return equals.length === bookTitle.length * 2 || equals.length === rawTitle.length * 2
}

function inspectPagekinTxtExport(page: ManuscriptPage): { isExport: boolean; outlineEnd?: number } {
  if (page.page !== undefined || page.headings?.length) return { isExport: false }
  const txtBanner = PAGEKIN_TXT_BANNER.exec(page.content)
  if (!txtBanner) return { isExport: false }
  const rawTitle = txtBanner[1]!
  const bookTitle = rawTitle.trim()
  const equals = txtBanner[2]!
  if (!bookTitle || /^=+$/u.test(bookTitle)) return { isExport: false }
  if (!matchesPagekinBannerRule(equals, bookTitle, rawTitle)) {
    return { isExport: false }
  }
  const afterBanner = page.content.slice(txtBanner[0].length)
  const headerHeading = parseReferenceHeadingLine(bookTitle)
  const afterOutline = stripPagekinTxtOutline(afterBanner, equals, bookTitle, rawTitle, headerHeading)
  if (afterOutline !== undefined) {
    return { isExport: true, outlineEnd: page.content.length - afterOutline.length }
  }
  const direct = inspectPlainChapterStart(afterBanner)
  return { isExport: direct.valid && direct.secondLine === '' }
}

export function manuscriptSections(pages: ManuscriptPage[], legacy = false): Section[] {
  const result: Section[] = []
  let id = 0
  const scanned = pages.map(page => {
    const headings: Boundary[] = []
    const pagekinTxt = inspectPagekinTxtExport(page)
    if (pagekinTxt.outlineEnd !== undefined) {
      const prefixLines = lines(page.content.slice(0, pagekinTxt.outlineEnd))
      for (const entry of boundaries({ ...page, content: page.content.slice(pagekinTxt.outlineEnd) })) {
        if (++id > MAX_IMPORT_CHAPTERS + MAX_IMPORT_SOURCE_FILES) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
        headings.push({
          ...entry,
          line: entry.line + prefixLines,
          offset: entry.offset + pagekinTxt.outlineEnd,
          body: entry.body + pagekinTxt.outlineEnd,
        })
      }
      if (headings.length > 0) return { page, headings, isPagekinTxtExport: true }
    }
    for (const entry of boundaries(page)) {
      if (++id > MAX_IMPORT_CHAPTERS + MAX_IMPORT_SOURCE_FILES) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
      headings.push(entry)
    }
    return { page, headings, isPagekinTxtExport: pagekinTxt.outlineEnd === undefined && pagekinTxt.isExport }
  })
  const numbered = scanned.some(({ headings, page }) => headings.some(h => h.number > 0) || (page.number ?? 0) > 0)
  let chapterCount = 0
  const withFront = new Set<number>()
  const withChapter = new Set<number>()
  id = 0
  for (const { page, headings, isPagekinTxtExport } of scanned) {
    const { sourceIndex, content, title } = page
    const position = { sourceIndex, ...(page.page && { page: page.page }) }
    const fallback = {
      number: page.number && Number.isSafeInteger(page.number) ? page.number : chapterCount + 1,
      title,
    }
    const lead = headings[0]
    const beforeLead = lead ? content.slice(0, lead.offset).trim() : ''
    const hasPrecedingProse = Boolean(beforeLead && sentenceEnd.test(beforeLead))
    const uncertainOpening = !legacy && lead && lead.number === 0 && !lead.level && page.number === undefined
      && headings.length === 1 && (lead.proseZero || (hasPrecedingProse && lead.weak) || /^prologue(?:\s+\p{L}|-\p{L})/iu.test(lead.title)
        || (/^(?:序章|序言|楔子|引子|前言)(?:\s+|[-－—–])/u.test(lead.title) && (hasPrecedingProse || sentenceEnd.test(lead.title))))
    if (uncertainOpening) headings.length = 0
    if (lead && !lead.level && lead.number === 0 && page.number !== 0
      && headings.slice(1).every(h => !content.slice(h.body).trim())
      && ((hasPrecedingProse && lead.weak) || (prologue.test(lead.title)
        && (page.number || (legacy && (sentenceEnd.test(lead.title) || headings.length > 1)))))) {
      headings.length = 0
    }
    const first = headings[0]
    const prefix = content.slice(0, first?.offset)
    const unmarked = !first && !lead && page.number === undefined
    const embedded = !isPagekinTxtExport && headings.length === 1 && !first.level && first.number > 0 && prefix.trim().length > 0
      && (Boolean(page.number) || (first.weak && !/^(?:#\s+|《)/u.test(prefix)))
    const front = first ? !embedded && prefix.trim().length > 0
      : page.number === 0 || (unmarked && numbered && !chapterCount)
    if (front) {
      const zero = !isPagekinTxtExport && page.number === 0
      if (zero) withChapter.delete(sourceIndex)
      else withFront.add(sourceIndex)
      const attachTo = !zero && chapterCount > 0
        ? (page.page && withChapter.has(sourceIndex) ? 'previous' as const : 'next' as const)
        : undefined
      const choice: AuthorImportChoice = {
        ...position, id: ++id, line: 1, endLine: lines(prefix), excerpt: excerpt(prefix),
        kind: zero ? 'zero' : 'front', actions: zero ? ['append', 'material'] : ['keep', 'material', 'skip'],
        ...(attachTo && { attachTo }),
      }
      result.push({ choice, source: prefix, title, body: 0 })
    }
    if (!first && !front) {
      chapterCount++
      const number = page.number ?? fallback.number
      const invalid = !Number.isSafeInteger(number)
      const ambiguous = uncertainOpening || (unmarked && ((!page.titleFromPath && prologue.test(title)) || (!legacy && numbered && !page.page)))
      const continuation = page.page && page.page > 1 && unmarked && !page.headings?.length
      const choice: AuthorImportChoice = {
        ...position, id: ++id, line: 1, endLine: lines(content), number: invalid ? undefined : number,
        excerpt: excerpt(ambiguous && page.page ? title + '\n' + content : content),
        kind: ambiguous ? 'front' : 'heading', actions: ambiguous ? ['keep', 'material'] : invalid || continuation ? ['split', 'keep'] : ['split'],
        selected: ambiguous ? undefined : 'split',
      }
      if (invalid) choice.problem = Number.isNaN(number) ? 'invalid' : 'limit'
      if (!ambiguous) withChapter.add(sourceIndex)
      const heading = page.headings?.[0]?.title
      const body = heading && content.startsWith(heading + '\n\n') ? heading.length + 2 : 0
      result.push({ choice, source: content, title, body, fallback })
    }
    const firstLevel = headings.find(h => h.number > 0)?.level ?? 0
    const primary = headings.reduce((level, heading) =>
      heading.number > 0 && heading.level && heading.level < level ? heading.level : level, firstLevel)
    const hasBody = headings.some((heading, i) => heading.number > 0 && content.slice(heading.body, headings[i + 1]?.offset).trim())
    const suggested = new Set<number>()
    for (let index = 0; index < headings.length; index++) {
      const current = headings[index]
      if (!current.weak) continue
      const left = index - 1
      while (headings[index + 1]?.weak) index++
      const right = index + 1
      const before = headings[left]
      const after = headings[right]
      if (!before || !after || after.number - before.number !== right - left) continue
      if (index > left + 1 && headings[left - 1]?.number !== before.number - 1) continue
      for (let item = left + 1; item < right; item++) {
        if (headings[item].number === before.number + item - left) suggested.add(item)
      }
    }
    let previous: Boundary | undefined
    for (const [i, h] of headings.entries()) {
      const next = headings[i + 1]
      const source = content.slice(h.offset, next?.offset)
      const body = Math.min(source.length, h.body - h.offset)
      const zero = h.number === 0
      const empty = !source.slice(body).trim()
      const subordinate = primary > 0 && h.level !== primary
      const repeated = next?.number === h.number && h.weak
      const suggestedKeep = Boolean(subordinate || embedded || (!h.level && previous
        && ((hasBody && empty) || repeated || (h.weak && !suggested.has(i)))))
      const choice: AuthorImportChoice = {
        ...position, id: ++id, line: h.line, endLine: h.line + lines(source) - 1,
        excerpt: excerpt(source), number: Number.isSafeInteger(h.number) ? h.number : undefined,
        kind: zero ? 'zero' : 'heading', actions: zero ? ['append', 'material'] : ['split', 'keep'],
        selected: zero ? undefined : suggestedKeep ? 'keep' : 'split',
      }
      if (!Number.isSafeInteger(h.number)) choice.problem = Number.isNaN(h.number) ? 'invalid' : 'limit'
      const entry: Section = {
        choice, source, title: h.title, body, fallback,
        prefix: embedded ? prefix : undefined,
        ...(isPagekinTxtExport && { pagekinTxtExport: true as const }),
      }
      if (!zero && withFront.has(sourceIndex) && withChapter.has(sourceIndex)) {
        entry.start = { ...choice, id: ++id, kind: 'start', actions: ['start'], selected: undefined, problem: undefined }
      }
      if (!zero) {
        const separator = TRAILING_CHAPTER_SEPARATOR.exec(source.slice(body))
        if (separator) {
          const line = h.line + lines(source.slice(0, source.indexOf('---', body + separator.index)))
          entry.separator = {
            ...position, id: ++id, kind: 'separator', line, endLine: choice.endLine,
            actions: ['keep', 'skip'], selected: 'keep', excerpt: separator[0],
          }
        }
        if (empty && page.page) withFront.add(sourceIndex)
        withChapter.add(sourceIndex)
        if (!suggestedKeep) previous = h
        if (!suggestedKeep || embedded) chapterCount++
      }
      result.push(entry)
    }
  }
  return result
}

export function composeManuscript(
  sections: Section[], decisions: AuthorImportDecision[] = [],
  { prependToFirst = false, maxChapters = Infinity } = {},
) {
  const selected = new Map(decisions.map(({ id, action }) => [id, action]))
  if (selected.size !== decisions.length) throw new Error('IMPORT_INSPECTION_INVALID')
  const choices: AuthorImportChoice[] = []
  const materials = new Map<number, string>()
  const prefixes: string[] = []
  const nextPrefixes: string[] = []
  const chapters: InspectedImportChapter[] = []
  const seen = new Set<number>()
  const select = (choice: AuthorImportChoice): AuthorImportChoice => {
    const action = selected.get(choice.id)
    if (selected.has(choice.id)) {
      if (!action || !choice.actions.includes(action)) throw new Error('IMPORT_INSPECTION_INVALID')
      selected.delete(choice.id)
    }
    const result = { ...choice, selected: action ?? choice.selected }
    choices.push(result)
    return result
  }
  const entries = sections.map(section => ({
    ...section,
    choice: select(section.choice),
    start: section.start && select(section.start),
    separator: section.separator && select(section.separator),
  }))
  if (selected.size) throw new Error('IMPORT_INSPECTION_INVALID')
  const restored = new Set(decisions.filter(item => item.action === 'keep').map(item => item.id))
  const starts = new Map<number, number>()
  for (const { start, choice } of entries) {
    if (!start?.selected) continue
    if (starts.has(start.sourceIndex)) throw new Error('IMPORT_INSPECTION_INVALID')
    starts.set(start.sourceIndex, choice.id)
    choice.selected = 'split'
  }
  let current: {
    title: string
    parts: string[]
    choice: AuthorImportChoice
    preserveSeparatorEnd: boolean
    gap?: string
    restored?: boolean
    shouldTrimExportTail?: boolean
  } | undefined
  const pagesWithChapter = new Set<string>()
  const pageTag = (choice: Pick<AuthorImportChoice, 'sourceIndex' | 'page'>) => `${choice.sourceIndex}:${choice.page ?? ''}`
  const trackPageChapterSplit = (choice: Pick<AuthorImportChoice, 'sourceIndex' | 'page'>) => {
    pagesWithChapter.add(pageTag(choice))
  }
  const finish = (beforeHeading: boolean) => {
    if (!current) return
    const { choice, parts, title, preserveSeparatorEnd, shouldTrimExportTail } = current
    current = undefined
    const { sourceIndex, number } = choice
    let content = parts.join('')
    if ((beforeHeading || shouldTrimExportTail) && !preserveSeparatorEnd) content = content.replace(/(?:\r\n|\r|\n){1,2}$/u, '')
    if (!number || !Number.isSafeInteger(number) || title.length > 500) choice.problem ??= 'limit'
    else if (!content.trim()) choice.problem = 'empty'
    else if (seen.has(number)) choice.problem = 'duplicate'
    else if (chapters.length >= maxChapters) choice.problem = 'limit'
    else {
      seen.add(number)
      trackPageChapterSplit(choice)
      chapters.push({
        sourceIndex, sourceChapterNumber: number, number, title, content,
        contentFingerprint: '', contentSize: 0, wordCount: 0,
      })
    }
  }
  for (const { choice, title, source, body, separator, prefix, fallback, pagekinTxtExport } of entries) {
    const start = starts.get(choice.sourceIndex)
    const same = current && current.choice.sourceIndex === choice.sourceIndex && current.choice.page === choice.page
    const appendPrevious = Boolean(current && choice.attachTo === 'previous' && current.choice.sourceIndex === choice.sourceIndex)
    if (!same && current && !appendPrevious) {
      const joined = current.choice.kind === 'heading' && choice.kind === 'heading'
        && (restored.has(choice.id) || (current.restored && restored.has(current.choice.id)))
      if (!joined) finish(false)
      else if (current.parts.some(Boolean) && !/[\r\n]$/u.test(current.parts.at(-1) ?? '')) current.parts.push('\n')
    }
    if (choice.kind !== 'heading' && !(choice.number && choice.selected === 'keep')) {
      if (start && choice.id < start && choice.attachTo === 'previous') {
        choice.requiresDecision = false
        continue
      }
      if (!appendPrevious) finish(true)
      choice.requiresDecision = !choice.selected
      if (choice.selected === 'material') materials.set(choice.id, source)
      if (choice.selected === 'append' || choice.selected === 'keep') {
        if (appendPrevious && current) {
          if (current.parts.some(Boolean) && !/[\r\n]$/u.test(current.parts.at(-1) ?? '')) current.parts.push('\n')
          current.parts.push(source.replace(/(?:\r\n|\r|\n){1,2}$/u, ''))
          current.preserveSeparatorEnd = false
          current.gap = undefined
        } else if (choice.attachTo) {
          nextPrefixes.push(source, /[\r\n]$/u.test(source) ? '' : '\n')
        } else {
          prefixes.push(source, /[\r\n]$/u.test(source) ? '' : '\n')
        }
      }
      continue
    }
    if (start && choice.id < start) {
      choice.problem = undefined
      continue
    }
    const kept = choice.selected === 'keep'
    const skipped = separator?.selected === 'skip' ? separator.excerpt : ''
    const raw = skipped ? source.slice(0, -skipped.length) : source
    const gap = skipped.split('---', 1)[0]
    const preserveSeparatorEnd = Boolean(separator?.selected === 'keep' || skipped)
    if (kept) {
      choice.problem = undefined
      if (!current && fallback) {
        choice.number = fallback.number
        current = {
          choice, title: fallback.title,
          parts: [...nextPrefixes.splice(0), prefix ?? ''],
          preserveSeparatorEnd, restored: true, shouldTrimExportTail: false,
        }
      }
      if (current) {
        current.parts.push(current.gap ?? '', raw)
        current.preserveSeparatorEnd = preserveSeparatorEnd
        current.gap = gap
        if (restored.has(choice.id) || preserveSeparatorEnd) current.shouldTrimExportTail = false
      }
    } else {
      const parts = current?.restored ? [...current.parts, current.gap ?? ''] : []
      if (!current?.restored) finish(true)
      parts.push(...nextPrefixes.splice(0), prefix ?? '', raw.slice(body))
      current = {
        choice, title, parts, preserveSeparatorEnd, gap,
        shouldTrimExportTail: !preserveSeparatorEnd && Boolean(pagekinTxtExport || pagesWithChapter.has(pageTag(choice))),
      }
    }
  }
  finish(false)
  for (const chapter of chapters) {
    if (prependToFirst ? chapter === chapters[0] : chapter.number === 1) chapter.content = prefixes.join('') + chapter.content
    chapter.contentFingerprint = createHash('sha256').update(chapter.content).digest('hex')
    chapter.contentSize = Buffer.byteLength(chapter.content, 'utf8')
    chapter.wordCount = countDraftUnits(chapter.content)
  }
  return { chapters, choices, materials }
}

export interface ReferenceParsedChapter {
  number: number
  title: string
  content: string
  wordCount: number
}

export interface ReferenceHeadingLine {
  level: number
  number?: number
  title: string
  isZero: boolean
  weak: boolean
  separated: boolean
}

interface ReferenceHeadingMatch extends Omit<ReferenceHeadingLine, 'isZero'> {
  offset: number
  bodyOffset: number
}

const mdHeadingLevel = (trimmed: string) => (trimmed.startsWith('#') ? /^(#{1,6})[ \t]+\S/u.exec(trimmed)?.[1].length ?? 0 : 0)

export function isPrologueHeadingLine(trimmed: string): boolean {
  if (!trimmed) return false
  const label = trimmed.replace(/^#{1,6}\s+/u, '')
  return prologue.test(label)
}

export function parseReferenceHeadingLine(trimmed: string): ReferenceHeadingLine | undefined {
  if (!trimmed) return undefined
  const level = /^(#{1,6})\s+/u.exec(trimmed)?.[1].length ?? 0
  const label = level ? trimmed.slice(level).trimStart() : trimmed
  const marker = CHAPTER_MARKER.exec(label)
  if (!marker || marker.index !== 0 || label[marker[0].length] === '的') return undefined
  const ordinal = parseChapterOrdinal(marker[1] ?? marker[2]!)
  if (ordinal === null) return undefined
  const rest = label.slice(marker[0].length)
  if (!level) {
    if (!label.startsWith('第')) {
      if (/^\s*[,;]/u.test(rest)) return undefined
    } else {
      if (RE_REF_CN_LEADING_PROSE_PUNCT.test(rest)) return undefined
      if (RE_REF_CN_PROSE_BODY_START.test(rest) && RE_REF_CN_PROSE_PERIOD_END.test(rest)) return undefined
    }
  }
  const separated = /^[\s：:·—-]/u.test(rest)
  const title = rest.replace(/^[\s：:·—-]+/u, '') || label
  const number = ordinal > 0 && Number.isSafeInteger(ordinal) ? ordinal : undefined
  const weak = !level && /^\s*[\p{L}\p{N}\p{Pe}\p{Pf}]/u.test(rest) && sentenceEnd.test(label)
  return { level, number, title, isZero: ordinal === 0, weak, separated }
}

function referenceChapterNumberFromTitle(label: string): number | undefined {
  const marker = findChapterMarker(label)
  if (!marker || label[marker.end] === '的') return undefined
  return marker.number && Number.isSafeInteger(marker.number) ? marker.number : undefined
}

function extractReferenceTitleFromLabel(label: string): string {
  const trimmed = label.trim()
  const plain = trimmed.replace(/^#{1,6}\s+/u, '')
  const marker = findChapterMarker(plain)
  if (!marker || marker.index !== 0 || plain[marker.end] === '的') return trimmed
  return plain.slice(marker.end).replace(/^[\s：:·—-]+/u, '') || plain
}

function ruleSeparatorStart(text: string, start: number, end: number): number {
  let cursor = end
  let sawNewline = false
  while (cursor > start) {
    const ch = text[cursor - 1]
    if (ch === '\n' || ch === '\r') { sawNewline = true; cursor-- }
    else if (ch === ' ' || ch === '\t') cursor--
    else break
  }
  if (!sawNewline || cursor - start < 3 || text.slice(cursor - 3, cursor) !== '---') return -1
  const lineStart = cursor - 3
  return lineStart === start || text[lineStart - 1] === '\n' || text[lineStart - 1] === '\r' ? lineStart : -1
}

function hasBlankLineBefore(text: string, offset: number): boolean {
  let cursor = offset
  let newlines = 0
  while (cursor > 0) {
    const ch = text[cursor - 1]
    if (ch === '\n' || ch === '\r') {
      cursor--
      if (ch === '\n' && cursor > 0 && text[cursor - 1] === '\r') cursor--
      if (++newlines >= 2) return true
    } else if (ch === ' ' || ch === '\t') cursor--
    else return false
  }
  return true
}

function hasBlankLineAfter(text: string, bodyOffset: number): boolean {
  for (let cursor = bodyOffset; cursor < text.length; cursor++) {
    const ch = text[cursor]
    if (ch === '\n' || ch === '\r') return true
    if (ch !== ' ' && ch !== '\t') return false
  }
  return false
}

function nextNonEmptyLine(text: string, from: number): string {
  let cursor = from
  while (cursor < text.length) {
    let end = cursor
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end++
    const line = text.slice(cursor, end).trim()
    if (line) return line
    cursor = end + (text[end] === '\r' && text[end + 1] === '\n' ? 2 : 1)
  }
  return ''
}

function createFenceSkipper(content: string): (lineOffset: number, lineText: string) => boolean {
  const closeRe = /^[\t ]*(~{3,}|\x60{3,})([^\r\n]*)/gmu
  const unclosedFloor: Record<'~' | '\x60', number> = { '~': Infinity, '\x60': Infinity }
  let consumed = 0
  let fullBase = 0
  let fullFences: Map<number, number> | undefined
  return (lineOffset, lineText) => {
    if (lineOffset < consumed) return true
    if (fullFences) {
      const end = fullFences.get(lineOffset - fullBase)
      if (end === undefined) return false
      consumed = fullBase + end
      return true
    }
    const open = /^[\t ]*(~{3,}|\x60{3,})([^\r\n]*)/u.exec(lineText)
    if (!open) return false
    const delimiter = open[1]!
    const kind: '~' | '\x60' = delimiter[0] === '~' ? '~' : '\x60'
    if (open[2]!.includes(kind) || delimiter.length >= unclosedFloor[kind]) return false
    closeRe.lastIndex = lineOffset + lineText.length
    let maxSeen = 0
    for (let close = closeRe.exec(content); close; close = closeRe.exec(content)) {
      if (close[1]![0] !== kind || close[2]!.trim()) continue
      if (close[1]!.length >= delimiter.length) {
        consumed = close.index + close[0].length
        return true
      }
      if (close[1]!.length > maxSeen) maxSeen = close[1]!.length
    }
    if (unclosedFloor[kind] !== Infinity) {
      fullBase = lineOffset
      fullFences = closedFences(content.slice(lineOffset))
    } else {
      unclosedFloor[kind] = maxSeen + 1
    }
    return false
  }
}

function* scanReferenceHeadingMatches(
  content: string,
  markdownOnly = false,
  explicitHeadingOffsets?: ReadonlySet<number>,
): Generator<ReferenceHeadingMatch> {
  const inFence = createFenceSkipper(content)
  for (const match of content.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)) {
    if (!match[0] && match.index === content.length) break
    if (inFence(match.index, match[0])) continue
    const trimmed = match[0].trim()
    if (!trimmed) continue
    if (markdownOnly && !trimmed.startsWith('#')) continue
    const parsed = parseReferenceHeadingLine(trimmed)
    if (!parsed) continue
    if (markdownOnly && parsed.level === 0) continue
    const { level, number, title, weak, separated } = parsed
    yield { offset: match.index, bodyOffset: match.index + match[0].length, level, number, title, weak: explicitHeadingOffsets?.has(match.index) ? false : weak, separated }
  }
}

function isCustomExportOutline(segment: string, firstH1Number: number): boolean {
  const inFence = createFenceSkipper(segment)
  let sawNonEmpty = false
  let firstLineIsH1 = false
  let hasHeading = false
  let h1Count = 0
  let sawMatchingSubChapter = false
  for (const match of segment.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)) {
    if (!match[0] && match.index === segment.length) break
    if (inFence(match.index, match[0])) continue
    const trimmed = match[0].trim()
    if (!trimmed) continue
    if (trimmed === '---') return false
    const mdLevel = mdHeadingLevel(trimmed)
    if (!sawNonEmpty) {
      sawNonEmpty = true
      firstLineIsH1 = mdLevel === 1
      if (firstLineIsH1 && VOLUME_HEADING.test(trimmed.slice(1).trimStart())) return false
    }
    if (isPrologueHeadingLine(trimmed)) return false
    const parsed = parseReferenceHeadingLine(trimmed)
    if (parsed?.isZero) return false
    if (mdLevel === 0) {
      if (parsed) return false
      continue
    }
    hasHeading = true
    if (mdLevel === 1) {
      if (++h1Count > 1 || !firstLineIsH1) return false
    } else if (parsed?.number === firstH1Number) {
      sawMatchingSubChapter = true
    }
  }
  return !hasHeading || (firstLineIsH1 && sawMatchingSubChapter)
}

function hasContentBeforeRule(text: string, start: number, end: number): boolean {
  let cursor = end
  for (let cut = ruleSeparatorStart(text, start, cursor); cut !== -1; cut = ruleSeparatorStart(text, start, cursor)) {
    cursor = cut
  }
  return text.slice(start, cursor).trim().length > 0
}

function findOutlineEndOffset(
  afterHeader: string,
): { offset: number; firstNumber: number } | undefined {
  const maxH1Scan = MAX_IMPORT_CHAPTERS * 2 + 2
  const firstBreak = afterHeader.search(/\r|\n/u)
  const afterFirstLine = firstBreak === -1 ? afterHeader.length : firstBreak + 1
  let scannedH1 = 0
  let sawOutlineH1 = false
  let outlineCompact = false
  let outlineHasUnruledPair = false
  let fallback: { offset: number; firstNumber: number; blankAfter: boolean; afterOutlineH1: boolean; trailingRule: boolean } | undefined
  let candidate: { offset: number; firstNumber: number; run: number; prevNum: number; repeated: boolean; broken: boolean } | undefined
  let prevNum = -1
  const inFence = createFenceSkipper(afterHeader)
  for (const match of afterHeader.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)) {
    if (!match[0] && match.index === afterHeader.length) break
    if (inFence(match.index, match[0]) || match.index === 0) continue
    const trimmed = match[0].trim()
    const level = mdHeadingLevel(trimmed)
    if (level === 0) continue
    const parsed = parseReferenceHeadingLine(trimmed)
    const isPrologueOrZero = Boolean(isPrologueHeadingLine(trimmed) || parsed?.isZero)
    if (level > 1 && !isPrologueOrZero) continue
    const entryNum = parsed?.number ?? (isPrologueOrZero ? 0 : undefined)
    if (entryNum === undefined) continue
    const hasRuleBefore = ruleSeparatorStart(afterHeader, 0, match.index) !== -1
    if (level > 1 && !hasRuleBefore) continue
    const blankAfter = hasBlankLineAfter(afterHeader, match.index + match[0].length)
    scannedH1++
    if (!hasRuleBefore) {
      if (level === 1 && entryNum > 0) {
        if (!sawOutlineH1) { sawOutlineH1 = true; outlineCompact = !blankAfter; prevNum = entryNum }
        else if (!candidate && entryNum > prevNum) { fallback = undefined; outlineHasUnruledPair = true; prevNum = entryNum }
        else if (candidate && candidate.run === 1 && entryNum > candidate.prevNum) {
          fallback = undefined; candidate = undefined; outlineHasUnruledPair = true; prevNum = entryNum
        }
      }
    } else if (!sawOutlineH1) {
      if (hasContentBeforeRule(afterHeader, afterFirstLine, match.index)) {
        return { offset: match.index, firstNumber: entryNum }
      }
      sawOutlineH1 = true
      outlineCompact = !blankAfter
      fallback = { offset: match.index, firstNumber: entryNum, blankAfter, afterOutlineH1: false, trailingRule: false }
      prevNum = entryNum
    } else if (!candidate) {
      if (fallback && entryNum !== prevNum && ruleSeparatorStart(afterHeader, fallback.offset, match.index) !== -1) {
        fallback.trailingRule = true
      }
      fallback ??= { offset: match.index, firstNumber: entryNum, blankAfter, afterOutlineH1: true, trailingRule: false }
      if (entryNum <= prevNum) {
        candidate = { offset: match.index, firstNumber: entryNum, run: 1, prevNum: entryNum, repeated: entryNum === prevNum, broken: false }
        prevNum = entryNum
      } else if (entryNum > prevNum + 1) break
      else prevNum = entryNum
    } else if (entryNum === candidate.prevNum + 1) {
      candidate.run++
      candidate.prevNum = entryNum
      prevNum = entryNum
      if (candidate.run >= 2) break
    } else if (candidate.run === 1 && entryNum === candidate.prevNum) {
      candidate = { offset: match.index, firstNumber: entryNum, run: 1, prevNum: entryNum, repeated: true, broken: false }
      prevNum = entryNum
    } else {
      candidate.broken = true
      break
    }
    if (scannedH1 >= maxH1Scan) break
  }
  const keepFlashbackFallback = Boolean(
    fallback?.afterOutlineH1 && fallback.blankAfter && (outlineCompact || candidate?.broken || (outlineHasUnruledPair && fallback.trailingRule)),
  )
  const chosen = candidate && (candidate.repeated || !keepFlashbackFallback || (candidate.run >= 2 && !fallback?.trailingRule))
    ? candidate
    : fallback
  return chosen ? { offset: chosen.offset, firstNumber: chosen.firstNumber } : undefined
}

function inspectPlainChapterStart(
  segment: string,
): { valid: boolean; secondLine: string; weak: boolean } {
  const [rawFirstLine = '', rawSecondLine = ''] = segment.split(/\r\n|\r|\n/u, 2)
  const firstLine = rawFirstLine.trim()
  const secondLine = rawSecondLine.trim()
  const firstLineHeading = parseReferenceHeadingLine(firstLine)
  const valid = firstLineHeading !== undefined
    && firstLineHeading.level === 0
    && firstLineHeading.number !== undefined
    && !/^={2,}$/u.test(secondLine)
  return { valid, secondLine, weak: firstLineHeading?.weak ?? false }
}

function stripPagekinTxtOutline(
  afterBanner: string,
  equals: string,
  bookTitle: string,
  rawTitle: string,
  headerHeading: ReferenceHeadingLine | undefined,
): string | undefined {
  if (!matchesPagekinBannerRule(equals, bookTitle, rawTitle)) {
    return undefined
  }
  const firstBreak = afterBanner.search(/\r|\n/u)
  if (firstBreak === -1) return undefined
  const firstLine = afterBanner.slice(0, firstBreak).trim()
  if (!PLAIN_OUTLINE_HEADING.test(firstLine) || sentenceEnd.test(firstLine)) return undefined

  let cursor = firstBreak
  while (cursor < afterBanner.length) {
    const hit = afterBanner.indexOf(equals, cursor)
    if (hit === -1) return undefined
    cursor = hit + equals.length
    const atLineStart = hit === 0 || afterBanner[hit - 1] === '\n' || afterBanner[hit - 1] === '\r'
    if (!atLineStart) continue
    if (afterBanner[cursor] === '=') {
      while (cursor < afterBanner.length && afterBanner[cursor] === '=') cursor++
      continue
    }
    let lineEnd = cursor
    while (lineEnd < afterBanner.length && (afterBanner[lineEnd] === ' ' || afterBanner[lineEnd] === '\t')) lineEnd++
    if (lineEnd >= afterBanner.length || (afterBanner[lineEnd] !== '\n' && afterBanner[lineEnd] !== '\r')) continue
    if (!hasBlankLineBefore(afterBanner, hit)) continue
    let nextStart = lineEnd + (afterBanner[lineEnd] === '\r' && afterBanner[lineEnd + 1] === '\n' ? 2 : 1)
    let sawBlankAfter = false
    while (nextStart < afterBanner.length) {
      let probeEnd = nextStart
      while (probeEnd < afterBanner.length && (afterBanner[probeEnd] === ' ' || afterBanner[probeEnd] === '\t')) probeEnd++
      if (probeEnd < afterBanner.length && (afterBanner[probeEnd] === '\n' || afterBanner[probeEnd] === '\r')) {
        sawBlankAfter = true
        nextStart = probeEnd + (afterBanner[probeEnd] === '\r' && afterBanner[probeEnd + 1] === '\n' ? 2 : 1)
      } else {
        break
      }
    }
    if (!sawBlankAfter || nextStart >= afterBanner.length) continue
    const candidate = afterBanner.slice(nextStart)
    const after = inspectPlainChapterStart(candidate)
    if (!after.valid) return undefined
    if ((headerHeading !== undefined || after.weak) && after.secondLine !== '') return undefined
    return candidate
  }
  return undefined
}

function stripPagekinExportFrontMatter(
  raw: string,
): { content: string; matchedMergedMdExport: boolean } {
  const txtBanner = PAGEKIN_TXT_BANNER.exec(raw)
  if (txtBanner) {
    const rawTitle = txtBanner[1]!
    const bookTitle = rawTitle.trim()
    const equals = txtBanner[2]!
    const afterBanner = raw.slice(txtBanner[0].length)
    const headerHeading = parseReferenceHeadingLine(bookTitle)
    if (bookTitle && !/^=+$/u.test(bookTitle)) {
      const direct = inspectPlainChapterStart(afterBanner)
      const allowedHeader = headerHeading === undefined
        || (matchesPagekinBannerRule(equals, bookTitle, rawTitle) && direct.secondLine === '')
      if (direct.valid && allowedHeader) {
        return { content: afterBanner, matchedMergedMdExport: false }
      }
      const afterOutline = stripPagekinTxtOutline(afterBanner, equals, bookTitle, rawTitle, headerHeading)
      if (afterOutline !== undefined) {
        return { content: afterOutline, matchedMergedMdExport: false }
      }
    }
  }
  const mdHeader = PAGEKIN_MD_HEADER.exec(raw)
  if (!mdHeader) return { content: raw, matchedMergedMdExport: false }
  const headerHeading = parseReferenceHeadingLine(mdHeader[1]!.trim())
  const afterHeader = raw.slice(mdHeader[0].length)
  const endsWithExportRule = TRAILING_CHAPTER_SEPARATOR.test(afterHeader)
  const startsWithOutline = OUTLINE_HEADING_PREFIX.test(afterHeader)

  if (!startsWithOutline) {
    let firstH1: { offset: number; number: number } | undefined
    for (const heading of scanReferenceHeadingMatches(afterHeader, true)) {
      if (heading.level === 1 && heading.number !== undefined) {
        firstH1 = { offset: heading.offset, number: heading.number }
        break
      }
    }
    if (!firstH1) return { content: raw, matchedMergedMdExport: false }
    if (firstH1.offset === 0) {
      if (headerHeading !== undefined) {
        if (!endsWithExportRule || headerHeading.number === undefined || firstH1.number > headerHeading.number) {
          return { content: raw, matchedMergedMdExport: false }
        }
      }
      return { content: afterHeader, matchedMergedMdExport: endsWithExportRule }
    }
    if (headerHeading !== undefined) return { content: raw, matchedMergedMdExport: false }
    const ruleStart = ruleSeparatorStart(afterHeader, 0, firstH1.offset)
    if (
      endsWithExportRule
      && ruleStart !== -1
      && isCustomExportOutline(afterHeader.slice(0, ruleStart), firstH1.number)
    ) {
      return { content: afterHeader.slice(firstH1.offset), matchedMergedMdExport: true }
    }
    return { content: raw, matchedMergedMdExport: false }
  }

  if (!endsWithExportRule) return { content: raw, matchedMergedMdExport: false }
  const outlineEnd = findOutlineEndOffset(afterHeader)
  if (!outlineEnd) return { content: raw, matchedMergedMdExport: false }
  if (headerHeading !== undefined) {
    const outlinePart = afterHeader.slice(0, outlineEnd.offset)
    const strictOutlineHeading = /^#[ \t]+(?:情节大纲|plot[ \t]+outline|プロットアウトライン)(?:$|\s|[:：])/iu.test(afterHeader)
    const firstBreak = outlinePart.search(/\r|\n/u)
    const outlineAfterFirstLine = firstBreak === -1 ? '' : outlinePart.slice(firstBreak + 1)
    const outlineHasSubChapter = Boolean(
      scanReferenceHeadingMatches(outlineAfterFirstLine, true).next().value,
    )
    const numberedTitleValid = (headerHeading.number !== undefined && outlineEnd.firstNumber <= headerHeading.number)
      || strictOutlineHeading
      || outlineHasSubChapter
    if (!numberedTitleValid) return { content: raw, matchedMergedMdExport: false }
  }
  return { content: afterHeader.slice(outlineEnd.offset), matchedMergedMdExport: true }
}

function splitReferenceStream(
  normalized: string,
  maxChapters: number,
  stripTrailingRule: boolean,
  epubOwnedWeakHeading?: { number: number; title: string },
  explicitHeadingOffsets?: ReadonlySet<number>,
): { hasHeadings: boolean; chapters: ReferenceParsedChapter[] } {
  const chapters: ReferenceParsedChapter[] = []
  let current: ReferenceHeadingMatch | undefined
  let firstHeadingOffset = 0
  let hasHeadings = false
  let autoNumber = 0
  let markdownCount = 0
  let markdownUsesBlankLines = false
  let plainUsesBlankBefore = false
  let plainUsesBlankAfter = false

  const finish = (end: number) => {
    if (!current) return
    autoNumber++
    const rawBody = normalized.slice(current.bodyOffset, end)
    const cleanedBody = stripTrailingRule ? rawBody.replace(TRAILING_CHAPTER_SEPARATOR, '') : rawBody
    if (!cleanedBody.trim()) return
    if (chapters.length >= maxChapters) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
    let preamble = ''
    if (chapters.length === 0 && firstHeadingOffset > 0) {
      const before = normalized.slice(0, firstHeadingOffset)
      if (hasDraftUnits(before)) {
        preamble = before.endsWith('\n') || before.endsWith('\r') ? before : `${before}\n`
      }
    }
    const text = (preamble + cleanedBody).trim()
    chapters.push({
      number: current.number ?? autoNumber,
      title: current.title,
      content: text,
      wordCount: countDraftUnits(text),
    })
  }

  const hasProseAfter = (bodyOffset: number, blankAfter: boolean) => {
    const nextLine = nextNonEmptyLine(normalized, bodyOffset)
    const nextParsed = nextLine ? parseReferenceHeadingLine(nextLine) : undefined
    return Boolean(nextLine && (!nextParsed || (nextParsed.weak && blankAfter)))
  }
  const iterator = scanReferenceHeadingMatches(normalized, false, explicitHeadingOffsets)
  let buffered: ReferenceHeadingMatch | undefined
  const pull = () => { const step = iterator.next(); return step.done ? undefined : step.value }
  const nextMatch = () => { const item = buffered ?? pull(); buffered = undefined; return item }
  const peekMatch = () => (buffered ??= pull())

  for (let heading = nextMatch(); heading; heading = nextMatch()) {
    if (heading.level > 0) {
      markdownCount++
      if ((heading.offset > 0 && hasBlankLineBefore(normalized, heading.offset)) || hasBlankLineAfter(normalized, heading.bodyOffset)) {
        markdownUsesBlankLines = true
      }
    } else if (heading.weak) {
      const blankBefore = hasBlankLineBefore(normalized, heading.offset)
      const blankAfter = hasBlankLineAfter(normalized, heading.bodyOffset)
      if (epubOwnedWeakHeading) {
        const ownsStart = heading.offset === 0
          && heading.number === epubOwnedWeakHeading.number
          && heading.title === epubOwnedWeakHeading.title
        const paragraphSequential = current?.number !== undefined
          && !explicitHeadingOffsets?.has(current.offset)
          && heading.number === current.number + 1
          && blankBefore && blankAfter && heading.separated
        if (!ownsStart && !paragraphSequential) continue
      }
      if (!hasProseAfter(heading.bodyOffset, blankAfter)) continue
      if (current && !blankAfter && !normalized.slice(current.bodyOffset, heading.offset).trim()) continue
      const nextHeading = peekMatch()
      if (nextHeading && !nextHeading.weak && heading.number !== undefined && nextHeading.number === heading.number) continue
      if (
        current?.number !== undefined
        && nextHeading && !nextHeading.weak
        && nextHeading.number === current.number + 1
        && heading.number !== current.number + 1
      ) continue
      const chained = current?.number !== undefined && heading.number === current.number + 1 && nextHeading?.number === heading.number + 1
      const terminalSequential = current?.number !== undefined && heading.number === current.number + 1 && !nextHeading && blankAfter && heading.separated
      if (markdownCount > 0) {
        const nextValid = chained && nextHeading !== undefined
          && (!nextHeading.weak || (blankAfter && (!markdownUsesBlankLines || hasBlankLineBefore(normalized, nextHeading.offset))))
        if (
          current?.number === undefined
          || heading.number !== current.number + 1
          || (!nextValid && (nextHeading || !blankBefore || !blankAfter))
          || (markdownUsesBlankLines && !blankBefore)
        ) continue
      } else if (
        !chained && !terminalSequential
        && ((plainUsesBlankBefore && !blankBefore) || (plainUsesBlankAfter && !blankBefore && !blankAfter))
      ) continue
      if (heading.offset > 0 && blankBefore) plainUsesBlankBefore = true
      if (blankAfter) plainUsesBlankAfter = true
    } else if (markdownCount > 0) {
      const blankBefore = hasBlankLineBefore(normalized, heading.offset)
      const nextHeading = peekMatch()
      const sequentialSeparated = current?.number !== undefined
        && heading.number === current.number + 1
        && heading.separated
        && !(nextHeading && nextHeading.level > 0 && nextHeading.number === heading.number)
      if (
        (markdownUsesBlankLines && !blankBefore && !sequentialSeparated)
        || !hasProseAfter(heading.bodyOffset, hasBlankLineAfter(normalized, heading.bodyOffset))
      ) continue
    } else {
      if (heading.offset > 0 && hasBlankLineBefore(normalized, heading.offset)) plainUsesBlankBefore = true
      if (hasBlankLineAfter(normalized, heading.bodyOffset)) plainUsesBlankAfter = true
    }
    if (!hasHeadings) {
      hasHeadings = true
      firstHeadingOffset = heading.offset
      current = heading
      continue
    }
    finish(heading.offset)
    current = heading
  }
  finish(normalized.length)
  return { hasHeadings, chapters }
}

export function splitReferenceText(
  content: string,
  maxChapters: number,
  stripExportEnvelope = true,
  epubOwnedWeakHeading?: { number: number; title: string },
  explicitHeadingOffsets?: ReadonlySet<number>,
): { hasHeadings: boolean; chapters: ReferenceParsedChapter[] } {
  const { content: normalized, matchedMergedMdExport } = stripExportEnvelope
    ? stripPagekinExportFrontMatter(content)
    : { content, matchedMergedMdExport: false }
  return splitReferenceStream(normalized, maxChapters, matchedMergedMdExport, epubOwnedWeakHeading, explicitHeadingOffsets)
}

export function parseReferenceChapters(
  content: string,
  title: string,
  maxChapters: number,
  options: {
    sourceKind: 'text' | 'epub'
    pageNumber?: number
    titleFromPath?: boolean
    headings?: EpubChapter['headings']
  },
): ReferenceParsedChapter[] {
  const epubTitleNumber = options.sourceKind === 'epub' && !options.titleFromPath ? referenceChapterNumberFromTitle(title) : undefined
  const epubDisplayTitle = options.sourceKind === 'epub' ? (options.titleFromPath ? title : extractReferenceTitleFromLabel(title)) : title
  const epubOwnedWeakHeading = epubTitleNumber !== undefined ? { number: epubTitleNumber, title: epubDisplayTitle } : undefined
  const explicitHeadingOffsets = options.headings?.length
    ? new Set(options.headings.map(heading => heading.offset).filter((offset): offset is number => offset !== undefined))
    : undefined
  const { hasHeadings, chapters } = splitReferenceText(
    content, maxChapters, options.sourceKind === 'text', epubOwnedWeakHeading, explicitHeadingOffsets?.size ? explicitHeadingOffsets : undefined,
  )
  if (hasHeadings) return chapters
  if (maxChapters <= 0) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
  const number = (options.sourceKind === 'epub' ? epubTitleNumber : referenceChapterNumberFromTitle(title)) ?? options.pageNumber ?? 1
  return [{ number, title: epubDisplayTitle, content, wordCount: countDraftUnits(content) }]
}
