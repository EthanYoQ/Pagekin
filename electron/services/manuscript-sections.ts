import { createHash } from 'node:crypto'
import type { AuthorImportChoice, AuthorImportDecision } from '../../src/shared/author-manuscript-import'
import { CHAPTER_MARKER, parseChapterOrdinal } from '../../src/shared/chapter-ordinal'
import { countDraftUnits } from '../../src/shared/draft-units'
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
}

const lineBreak = /\r\n|\r|\n/gu
const sentenceEnd = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*$/u
const prologue = /^(?:序章|序言|楔子|引子|前言|prologue)(?:$|[\s:：·、.－–—_｜《【「“"（(-])/iu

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

export function manuscriptSections(pages: ManuscriptPage[], legacy = false): Section[] {
  const result: Section[] = []
  let id = 0
  const scanned = pages.map(page => {
    const headings: Boundary[] = []
    for (const entry of boundaries(page)) {
      if (++id > MAX_IMPORT_CHAPTERS + MAX_IMPORT_SOURCE_FILES) throw new Error('IMPORT_CHAPTER_COUNT_EXCEEDED')
      headings.push(entry)
    }
    return { page, headings }
  })
  const numbered = scanned.some(({ headings, page }) => headings.some(h => h.number > 0) || (page.number ?? 0) > 0)
  let chapterCount = 0
  const withFront = new Set<number>()
  const withChapter = new Set<number>()
  id = 0
  for (const { page, headings } of scanned) {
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
    const embedded = headings.length === 1 && !first.level && first.number > 0 && prefix.trim().length > 0
      && (Boolean(page.number) || (first.weak && !/^(?:#\s+|《)/u.test(prefix)))
    const front = first ? !embedded && prefix.trim().length > 0
      : page.number === 0 || (unmarked && numbered && !chapterCount)
    if (front) {
      const zero = page.number === 0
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
      const entry: Section = { choice, source, title: h.title, body, fallback, prefix: embedded ? prefix : undefined }
      if (!zero && withFront.has(sourceIndex) && withChapter.has(sourceIndex)) {
        entry.start = { ...choice, id: ++id, kind: 'start', actions: ['start'], selected: undefined, problem: undefined }
      }
      if (!zero) {
        const separator = /(?:^|\r?\n)(?:\r?\n)?---[ \t]*(?:\r?\n)*$/u.exec(source.slice(body))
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
  let current: { title: string; parts: string[]; choice: AuthorImportChoice; keepSeparator: boolean; gap?: string; restored?: boolean } | undefined
  const finish = (beforeHeading: boolean) => {
    if (!current) return
    const { choice, parts, title, keepSeparator: currentSeparator } = current
    current = undefined
    const { sourceIndex, number } = choice
    let content = parts.join('')
    if (beforeHeading && !currentSeparator) content = content.replace(/(?:\r\n|\r|\n){1,2}$/u, '')
    if (!number || !Number.isSafeInteger(number) || title.length > 500) choice.problem ??= 'limit'
    else if (!content.trim()) choice.problem = 'empty'
    else if (seen.has(number)) choice.problem = 'duplicate'
    else if (chapters.length >= maxChapters) choice.problem = 'limit'
    else {
      seen.add(number)
      chapters.push({
        sourceIndex, sourceChapterNumber: number, number, title, content,
        contentFingerprint: '', contentSize: 0, wordCount: 0,
      })
    }
  }
  for (const { choice, title, source, body, separator, prefix, fallback } of entries) {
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
          current.keepSeparator = false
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
    const keepSeparator = separator?.selected === 'keep'
    if (kept) {
      choice.problem = undefined
      if (!current && fallback) {
        choice.number = fallback.number
        current = { choice, title: fallback.title, parts: [...nextPrefixes.splice(0), prefix ?? ''], keepSeparator, restored: true }
      }
      if (current) {
        current.parts.push(current.gap ?? '', raw)
        current.keepSeparator = keepSeparator
        current.gap = gap
      }
    } else {
      const parts = current?.restored ? [...current.parts, current.gap ?? ''] : []
      if (!current?.restored) finish(true)
      parts.push(...nextPrefixes.splice(0), prefix ?? '', raw.slice(body))
      current = { choice, title, parts, keepSeparator, gap }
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
