const SYNOPSIS_FALLBACK_MAX_CHARS = 1200

type ChapterHeading = Readonly<{
  lineIndex: number
  from: number
  to: number
  markdownLevel: number
}>

type OutlineHeading =
  | (ChapterHeading & { ranged: true })
  | Readonly<{
      lineIndex: number
      markdownLevel: number
      ranged: false
    }>

function clipSynopsisFallback(text: string): string {
  const trimmed = text.trim()
  const chars = [...trimmed]
  return chars.length <= SYNOPSIS_FALLBACK_MAX_CHARS
    ? trimmed
    : chars.slice(0, SYNOPSIS_FALLBACK_MAX_CHARS).join('').trimEnd()
}

function parseChapterHeading(line: string, lineIndex: number): ChapterHeading | null {
  const direct = /^\s*(?:(#{1,6})[\t ]+)?(?:第\s*([1-9]\d*)(?:\s*[–—~～至到-]\s*(?:第\s*)?([1-9]\d*))?\s*章|Chapters?[\t ]+([1-9]\d*)(?:[\t ]*(?:[–—~-]|to)[\t ]*([1-9]\d*))?)(?=[\t ]*(?:[:：.．—–\-（(]|$)|[\t ]+\S)/iu.exec(line)
  if (direct) {
    if (!direct[1] && !/^[\t ]*[:：]\s*\S/u.test(line.slice(direct[0].length))) return null
    const from = Number(direct[2] ?? direct[4])
    const to = Number(direct[3] ?? direct[5] ?? from)
    return {
      lineIndex,
      from,
      to,
      markdownLevel: direct[1]?.length ?? 0,
    }
  }

  const markdownHeading = /^\s*(#{1,6})[\t ]+(.+)$/u.exec(line)
  if (!markdownHeading) return null
  const headingText = markdownHeading[2]!
  const zhRange = /(?:第\s*)?([1-9]\d*)\s*(?:[-–—~～至到])\s*(?:第\s*)?([1-9]\d*)\s*章/u.exec(headingText)
  if (zhRange) {
    return {
      lineIndex,
      from: Number(zhRange[1]),
      to: Number(zhRange[2]),
      markdownLevel: markdownHeading[1]!.length,
    }
  }
  const zhParenSingle = /[（(]\s*第\s*([1-9]\d*)\s*章\s*[）)]/u.exec(headingText)
  if (zhParenSingle) {
    const chapter = Number(zhParenSingle[1])
    return {
      lineIndex,
      from: chapter,
      to: chapter,
      markdownLevel: markdownHeading[1]!.length,
    }
  }
  const enRange = /(?<![A-Za-z0-9])(?:Chapters?|Ch\.?)[\t ]+([1-9]\d*)(?:[\t ]*(?:[-–—~]|to)[\t ]*([1-9]\d*))?(?![A-Za-z0-9])/iu.exec(headingText)
  if (enRange) {
    const from = Number(enRange[1])
    const to = Number(enRange[2] ?? from)
    return {
      lineIndex,
      from,
      to,
      markdownLevel: markdownHeading[1]!.length,
    }
  }
  return null
}

function isValidHeadingHierarchy(
  headings: readonly ChapterHeading[],
  outlineHeadings: readonly OutlineHeading[],
): boolean {
  if (headings.some(heading => heading.from > heading.to)) return false
  const hasPlain = headings.some(heading => heading.markdownLevel === 0)
  if (hasPlain) {
    if (headings.some(heading => heading.markdownLevel !== 0)) return false
    return headings.every((heading, index) => index === 0 || heading.from > headings[index - 1]!.to)
  }

  const stack: Array<{ lineIndex: number; markdownLevel: number; range: Pick<ChapterHeading, 'from' | 'to'> | null }> = []
  const lastSiblingByParent = new Map<number, ChapterHeading>()
  for (const heading of outlineHeadings) {
    while (stack.length > 0 && stack[stack.length - 1]!.markdownLevel >= heading.markdownLevel) {
      stack.pop()
    }
    if (!heading.ranged) {
      stack.push({ lineIndex: heading.lineIndex, markdownLevel: heading.markdownLevel, range: null })
      continue
    }
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const ancestor = stack[index]!
      if (ancestor.range) {
        if (heading.from < ancestor.range.from || heading.to > ancestor.range.to) {
          return false
        }
        break
      }
    }
    const parent = stack.length > 0 ? stack[stack.length - 1]! : null
    const parentKey = parent ? parent.lineIndex : -1
    const previousSibling = lastSiblingByParent.get(parentKey)
    if (previousSibling) {
      if (previousSibling.markdownLevel !== heading.markdownLevel) return false
      if (heading.from <= previousSibling.to) return false
    }
    lastSiblingByParent.set(parentKey, heading)
    stack.push({ lineIndex: heading.lineIndex, markdownLevel: heading.markdownLevel, range: heading })
  }
  return true
}

export function synopsisForDraftChapter(synopsis: string, chapterNumber: number): string {
  const trimmed = synopsis.trim()
  if (/^\s*(?:`{3,}|~{3,})/mu.test(trimmed)) return clipSynopsisFallback(trimmed)
  const lines = trimmed.split(/\r?\n/u)
  const outlineHeadings: OutlineHeading[] = []
  const headings: ChapterHeading[] = []
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!
    const chapterHeading = parseChapterHeading(line, lineIndex)
    if (chapterHeading) {
      headings.push(chapterHeading)
      if (chapterHeading.markdownLevel > 0) {
        outlineHeadings.push({ ...chapterHeading, ranged: true })
      }
      continue
    }
    const markdownHeading = /^\s*(#{1,6})[\t ]+/u.exec(line)
    if (markdownHeading) {
      outlineHeadings.push({
        lineIndex,
        markdownLevel: markdownHeading[1]!.length,
        ranged: false,
      })
    }
  }
  if (headings.length === 0) return clipSynopsisFallback(trimmed)

  if (headings.length === 1) {
    const only = headings[0]!
    if (only.from > only.to) return clipSynopsisFallback(trimmed)
    if (only.from <= chapterNumber && chapterNumber <= only.to) return trimmed
    const overviewBeforeOnly = lines.slice(0, only.lineIndex).join('\n').trim()
    return clipSynopsisFallback(overviewBeforeOnly)
  }

  if (!isValidHeadingHierarchy(headings, outlineHeadings)) {
    return clipSynopsisFallback(trimmed)
  }

  const matchesTarget = headings.some(heading => heading.from <= chapterNumber && chapterNumber <= heading.to)
  if (!matchesTarget) {
    const overviewBeforeFirstHeading = lines.slice(0, headings[0]!.lineIndex).join('\n').trim()
    return clipSynopsisFallback(overviewBeforeFirstHeading)
  }

  const headingsByLine = new Map(headings.map(heading => [heading.lineIndex, heading]))
  const plainMode = headings[0]!.markdownLevel === 0
  const stack: Array<{ level: number; range: Pick<ChapterHeading, 'from' | 'to'> | null }> = []
  const projected: string[] = []

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!
    const chapterHeading = headingsByLine.get(lineIndex)
    if (chapterHeading) {
      if (plainMode) {
        stack.length = 0
        stack.push({ level: 0, range: chapterHeading })
      } else {
        while (stack.length > 0 && stack[stack.length - 1]!.level >= chapterHeading.markdownLevel) {
          stack.pop()
        }
        stack.push({ level: chapterHeading.markdownLevel, range: chapterHeading })
      }
    } else {
      const markdownHeading = /^\s*(#{1,6})[\t ]+/u.exec(line)
      if (markdownHeading) {
        const level = markdownHeading[1]!.length
        if (plainMode) {
          stack.length = 0
        } else {
          while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
            stack.pop()
          }
          stack.push({ level, range: null })
        }
      }
    }

    const included = stack.every(entry => (
      entry.range === null
      || (entry.range.from <= chapterNumber && chapterNumber <= entry.range.to)
    ))
    if (included) projected.push(line)
  }

  return projected.join('\n').trim()
}
