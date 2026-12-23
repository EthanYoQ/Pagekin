import { diff_match_patch, DIFF_DELETE, DIFF_EQUAL, DIFF_INSERT } from 'diff-match-patch'

export type DiffKind = 'same' | 'added' | 'removed'

export interface DiffSegment {
  kind: DiffKind
  text: string
}

export interface ProseDiff {
  paragraphs: DiffSegment[][]
  added: number
  removed: number
  changedParagraphCount: number
  addedUnits: number
  removedUnits: number
}

const KIND: Record<number, DiffKind> = { [DIFF_INSERT]: 'added', [DIFF_DELETE]: 'removed' }
const MAX_ENCODED_PARAGRAPHS = 0xd7ff
const DRAFT_UNIT_SPAN_PATTERN = /\p{Script=Han}|(?:(?!\p{Script=Han})\p{L})(?:(?!\p{Script=Han})[\p{L}\p{M}])*(?:['’](?:(?!\p{Script=Han})\p{L})(?:(?!\p{Script=Han})[\p{L}\p{M}])*)*|[^\s\p{P}\p{S}]/gu

interface EqualRun {
  oldStart: number
  oldEnd: number
  curStart: number
  curEnd: number
}

function splitNaturalParagraphs(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return []
  return normalized.split(/\n\s*\n+/).map(part => part.trim()).filter(Boolean)
}

function encodeParagraphs(
  paragraphs: readonly string[],
  table: Map<string, string>,
): string | null {
  let encoded = ''
  for (const paragraph of paragraphs) {
    let symbol = table.get(paragraph)
    if (symbol === undefined) {
      if (table.size >= MAX_ENCODED_PARAGRAPHS) return null
      symbol = String.fromCharCode(table.size + 1)
      table.set(paragraph, symbol)
    }
    encoded += symbol
  }
  return encoded
}

function countChangedParagraphs(older: string, current: string, engine: InstanceType<typeof diff_match_patch>): number {
  const oldParagraphs = splitNaturalParagraphs(older)
  const curParagraphs = splitNaturalParagraphs(current)
  let prefix = 0
  const minLength = Math.min(oldParagraphs.length, curParagraphs.length)
  while (prefix < minLength && oldParagraphs[prefix] === curParagraphs[prefix]) prefix += 1
  let oldEnd = oldParagraphs.length
  let curEnd = curParagraphs.length
  while (oldEnd > prefix && curEnd > prefix && oldParagraphs[oldEnd - 1] === curParagraphs[curEnd - 1]) {
    oldEnd -= 1
    curEnd -= 1
  }
  const oldMid = oldParagraphs.slice(prefix, oldEnd)
  const curMid = curParagraphs.slice(prefix, curEnd)
  if (oldMid.length === 0 || curMid.length === 0) return Math.max(oldMid.length, curMid.length)
  const table = new Map<string, string>()
  const oldEncoded = encodeParagraphs(oldMid, table)
  const curEncoded = encodeParagraphs(curMid, table)
  if (oldEncoded === null || curEncoded === null) return Math.max(oldMid.length, curMid.length)
  const ops = engine.diff_main(oldEncoded, curEncoded, false)
  let changed = 0
  let removedInHunk = 0
  let addedInHunk = 0
  for (const [operation, text] of ops) {
    if (operation === DIFF_EQUAL) {
      changed += Math.max(removedInHunk, addedInHunk)
      removedInHunk = 0
      addedInHunk = 0
    } else if (operation === DIFF_DELETE) {
      removedInHunk += text.length
    } else if (operation === DIFF_INSERT) {
      addedInHunk += text.length
    }
  }
  return changed + Math.max(removedInHunk, addedInHunk)
}

function collectDraftUnitSpans(normalizedText: string): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = []
  for (const match of normalizedText.matchAll(DRAFT_UNIT_SPAN_PATTERN)) {
    const start = match.index ?? 0
    spans.push([start, start + match[0].length])
  }
  return spans
}

function collectEqualRuns(diffs: ReadonlyArray<readonly [number, string]>): EqualRun[] {
  const runs: EqualRun[] = []
  let oldPos = 0
  let curPos = 0
  for (const [operation, text] of diffs) {
    const length = text.length
    if (length === 0) continue
    if (operation === DIFF_EQUAL) {
      const last = runs.at(-1)
      if (last && last.oldEnd === oldPos && last.curEnd === curPos) {
        last.oldEnd += length
        last.curEnd += length
      } else {
        runs.push({ oldStart: oldPos, oldEnd: oldPos + length, curStart: curPos, curEnd: curPos + length })
      }
      oldPos += length
      curPos += length
    } else if (operation === DIFF_DELETE) {
      oldPos += length
    } else if (operation === DIFF_INSERT) {
      curPos += length
    }
  }
  return runs
}

function countChangedUnits(
  older: string,
  current: string,
  diffs: ReadonlyArray<readonly [number, string]>,
  engine: InstanceType<typeof diff_match_patch>,
): { addedUnits: number; removedUnits: number } {
  const normalizedOlder = older.normalize('NFC')
  const normalizedCurrent = current.normalize('NFC')
  let unitDiffs = diffs
  if (normalizedOlder !== older || normalizedCurrent !== current) {
    const recomputed = engine.diff_main(normalizedOlder, normalizedCurrent)
    engine.diff_cleanupSemantic(recomputed)
    unitDiffs = recomputed
  }
  const equalRuns = collectEqualRuns(unitDiffs)
  const oldSpans = collectDraftUnitSpans(normalizedOlder)
  const curSpans = collectDraftUnitSpans(normalizedCurrent)
  let unchanged = 0
  let runIndex = 0
  let curIndex = 0
  for (const [oldStart, oldEnd] of oldSpans) {
    while (runIndex < equalRuns.length && equalRuns[runIndex]!.oldEnd <= oldStart) runIndex += 1
    const run = equalRuns[runIndex]
    if (!run || oldStart < run.oldStart || oldEnd > run.oldEnd) continue
    const mappedStart = run.curStart + (oldStart - run.oldStart)
    const mappedEnd = mappedStart + (oldEnd - oldStart)
    while (curIndex < curSpans.length && curSpans[curIndex]![0] < mappedStart) curIndex += 1
    const curSpan = curSpans[curIndex]
    if (curSpan && curSpan[0] === mappedStart && curSpan[1] === mappedEnd) {
      unchanged += 1
      curIndex += 1
    }
  }
  return {
    addedUnits: curSpans.length - unchanged,
    removedUnits: oldSpans.length - unchanged,
  }
}

export function diffProse(older: string, current: string): ProseDiff {
  const engine = new diff_match_patch()
  const diffs = engine.diff_main(older, current)
  engine.diff_cleanupSemantic(diffs)
  const paragraphs: DiffSegment[][] = [[]]
  let added = 0
  let removed = 0
  for (const [operation, text] of diffs) {
    const kind = KIND[operation] ?? 'same'
    if (kind === 'added') added += 1
    if (kind === 'removed') removed += 1
    text.split('\n').forEach((piece, index) => {
      if (index > 0) paragraphs.push([])
      if (piece) paragraphs[paragraphs.length - 1].push({ kind, text: piece })
    })
  }
  const hasChanges = added + removed > 0
  const changedParagraphCount = hasChanges ? countChangedParagraphs(older, current, engine) : 0
  const { addedUnits, removedUnits } = hasChanges
    ? countChangedUnits(older, current, diffs, engine)
    : { addedUnits: 0, removedUnits: 0 }
  return {
    paragraphs: paragraphs.filter(paragraph => paragraph.length > 0),
    added,
    removed,
    changedParagraphCount,
    addedUnits,
    removedUnits,
  }
}
