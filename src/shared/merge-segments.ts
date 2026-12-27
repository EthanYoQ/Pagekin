export interface Hunk {
  index: number
  originalLines: string[]
  modifiedLines: string[]
}

export interface DiffSegment {
  type: 'same' | 'hunk'
  lines?: string[]
  hunk?: Hunk
}

export interface MergePlan {
  original: string
  modified: string
  segments: DiffSegment[]
  origLeading: string
  origTrailing: string
  modLeading: string
  modTrailing: string
  origParaCount: number
  modParaCount: number
  origSeparators: string[]
  modSeparators: string[]
  segmentOrigRange: Array<readonly [number, number] | null>
  segmentModRange: Array<readonly [number, number] | null>
}

interface ParagraphLayout {
  leading: string
  paras: string[]
  separators: string[]
  trailing: string
}

function extractParagraphLayout(text: string): ParagraphLayout {
  const lines = text.split('\n')
  const paras: string[] = []
  const separators: string[] = []
  let leadingLines: string[] | null = null
  let gapLines: string[] = []
  let buf: string[] = []

  for (const line of lines) {
    if (line.trim() === '') {
      if (buf.length > 0) {
        paras.push(buf.join('\n'))
        buf = []
        gapLines = [line]
      } else if (paras.length === 0) {
        if (leadingLines) leadingLines.push(line)
        else leadingLines = [line]
      } else {
        gapLines.push(line)
      }
    } else {
      if (paras.length > 0 && buf.length === 0) {
        separators.push(`\n${gapLines.join('\n')}\n`)
        gapLines = []
      }
      buf.push(line)
    }
  }
  if (buf.length > 0) paras.push(buf.join('\n'))
  if (paras.length === 0) {
    return { leading: text, paras: [], separators: [], trailing: '' }
  }
  const leading = leadingLines ? `${leadingLines.join('\n')}\n` : ''
  const trailing = gapLines.length > 0 ? `\n${gapLines.join('\n')}` : ''
  return { leading, paras, separators, trailing }
}

type CharFreq = Map<string, number>

function buildCharFreq(text: string): CharFreq {
  const freq: CharFreq = new Map()
  for (const c of text) freq.set(c, (freq.get(c) || 0) + 1)
  return freq
}

function mergeFreqs(...maps: CharFreq[]): CharFreq {
  const merged: CharFreq = new Map()
  for (const m of maps) for (const [c, n] of m) merged.set(c, (merged.get(c) || 0) + n)
  return merged
}

function simFromFreqs(fa: CharFreq, lenA: number, fb: CharFreq, lenB: number): number {
  if (lenA === 0 && lenB === 0) return 1
  if (lenA === 0 || lenB === 0) return 0
  if (lenA > lenB * 5 || lenB > lenA * 5) return 0
  let common = 0
  const [smaller, larger] = fa.size <= fb.size ? [fa, fb] : [fb, fa]
  for (const [c, n] of smaller) common += Math.min(n, larger.get(c) || 0)
  return (2 * common) / (lenA + lenB)
}

const enum AlignOp {
  MATCH, DELETE, INSERT, SPLIT_1_2, SPLIT_1_3, MERGE_2_1, MERGE_3_1,
}

interface AlignPair {
  origIdx: number[]
  modIdx: number[]
}

function alignParagraphs(origParas: string[], modParas: string[]): AlignPair[] {
  const n = origParas.length, m = modParas.length
  const SIM_THRESH = 0.15, GAP = -0.05

  const oFreqs = origParas.map(buildCharFreq)
  const mFreqs = modParas.map(buildCharFreq)
  const oLens = origParas.map(p => p.length)
  const mLens = modParas.map(p => p.length)

  const mPairFreqs: CharFreq[] = new Array(m)
  const mPairLens: number[] = new Array(m)
  for (let j = 1; j < m; j++) {
    mPairFreqs[j] = mergeFreqs(mFreqs[j - 1], mFreqs[j])
    mPairLens[j] = mLens[j - 1] + mLens[j]
  }
  const mTriFreqs: CharFreq[] = new Array(m)
  const mTriLens: number[] = new Array(m)
  for (let j = 2; j < m; j++) {
    mTriFreqs[j] = mergeFreqs(mFreqs[j - 2], mFreqs[j - 1], mFreqs[j])
    mTriLens[j] = mLens[j - 2] + mLens[j - 1] + mLens[j]
  }
  const oPairFreqs: CharFreq[] = new Array(n)
  const oPairLens: number[] = new Array(n)
  for (let i = 1; i < n; i++) {
    oPairFreqs[i] = mergeFreqs(oFreqs[i - 1], oFreqs[i])
    oPairLens[i] = oLens[i - 1] + oLens[i]
  }
  const oTriFreqs: CharFreq[] = new Array(n)
  const oTriLens: number[] = new Array(n)
  for (let i = 2; i < n; i++) {
    oTriFreqs[i] = mergeFreqs(oFreqs[i - 2], oFreqs[i - 1], oFreqs[i])
    oTriLens[i] = oLens[i - 2] + oLens[i - 1] + oLens[i]
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(-1e9))
  const op: AlignOp[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(AlignOp.MATCH))
  dp[0][0] = 0
  for (let i = 1; i <= n; i++) { dp[i][0] = i * GAP; op[i][0] = AlignOp.DELETE }
  for (let j = 1; j <= m; j++) { dp[0][j] = j * GAP; op[0][j] = AlignOp.INSERT }

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let best = -1e9, bestOp = AlignOp.MATCH

      const s11 = simFromFreqs(oFreqs[i - 1], oLens[i - 1], mFreqs[j - 1], mLens[j - 1])
      const v11 = dp[i - 1][j - 1] + (s11 >= SIM_THRESH ? s11 : s11 - 0.5)
      if (v11 > best) { best = v11; bestOp = AlignOp.MATCH }

      if (dp[i - 1][j] + GAP > best) { best = dp[i - 1][j] + GAP; bestOp = AlignOp.DELETE }
      if (dp[i][j - 1] + GAP > best) { best = dp[i][j - 1] + GAP; bestOp = AlignOp.INSERT }

      if (j >= 2) {
        const s = simFromFreqs(oFreqs[i - 1], oLens[i - 1], mPairFreqs[j - 1], mPairLens[j - 1])
        if (s >= SIM_THRESH) { const v = dp[i - 1][j - 2] + s * 0.95; if (v > best) { best = v; bestOp = AlignOp.SPLIT_1_2 } }
      }
      if (j >= 3) {
        const s = simFromFreqs(oFreqs[i - 1], oLens[i - 1], mTriFreqs[j - 1], mTriLens[j - 1])
        if (s >= SIM_THRESH) { const v = dp[i - 1][j - 3] + s * 0.9; if (v > best) { best = v; bestOp = AlignOp.SPLIT_1_3 } }
      }
      if (i >= 2) {
        const s = simFromFreqs(oPairFreqs[i - 1], oPairLens[i - 1], mFreqs[j - 1], mLens[j - 1])
        if (s >= SIM_THRESH) { const v = dp[i - 2][j - 1] + s * 0.95; if (v > best) { best = v; bestOp = AlignOp.MERGE_2_1 } }
      }
      if (i >= 3) {
        const s = simFromFreqs(oTriFreqs[i - 1], oTriLens[i - 1], mFreqs[j - 1], mLens[j - 1])
        if (s >= SIM_THRESH) { const v = dp[i - 3][j - 1] + s * 0.9; if (v > best) { best = v; bestOp = AlignOp.MERGE_3_1 } }
      }

      dp[i][j] = best; op[i][j] = bestOp
    }
  }

  const pairs: AlignPair[] = []
  let ci = n, cj = m
  while (ci > 0 || cj > 0) {
    if (ci === 0) { pairs.unshift({ origIdx: [], modIdx: [--cj] }); continue }
    if (cj === 0) { pairs.unshift({ origIdx: [--ci], modIdx: [] }); continue }
    switch (op[ci][cj]) {
      case AlignOp.MATCH:
        pairs.unshift({ origIdx: [ci - 1], modIdx: [cj - 1] }); ci--; cj--; break
      case AlignOp.DELETE:
        pairs.unshift({ origIdx: [ci - 1], modIdx: [] }); ci--; break
      case AlignOp.INSERT:
        pairs.unshift({ origIdx: [], modIdx: [cj - 1] }); cj--; break
      case AlignOp.SPLIT_1_2:
        pairs.unshift({ origIdx: [ci - 1], modIdx: [cj - 2, cj - 1] }); ci--; cj -= 2; break
      case AlignOp.SPLIT_1_3:
        pairs.unshift({ origIdx: [ci - 1], modIdx: [cj - 3, cj - 2, cj - 1] }); ci--; cj -= 3; break
      case AlignOp.MERGE_2_1:
        pairs.unshift({ origIdx: [ci - 2, ci - 1], modIdx: [cj - 1] }); ci -= 2; cj--; break
      case AlignOp.MERGE_3_1:
        pairs.unshift({ origIdx: [ci - 3, ci - 2, ci - 1], modIdx: [cj - 1] }); ci -= 3; cj--; break
    }
  }
  return pairs
}

function buildPlan(original: string, modified: string, orig: ParagraphLayout, mod: ParagraphLayout, pairs: AlignPair[]): MergePlan {
  const segments: DiffSegment[] = []
  const segmentOrigRange: Array<readonly [number, number] | null> = []
  const segmentModRange: Array<readonly [number, number] | null> = []
  let hunkIdx = 0

  const paraToLines = (para: string) => para.split('\n')

  const parasToLines = (paras: string[], separators: string[], indices: number[]) => {
    const lines: string[] = []
    indices.forEach((idx, i) => {
      if (i > 0) {
        const sep = separators[indices[i - 1]] ?? '\n\n'
        lines.push(...sep.slice(1, -1).split('\n'))
      }
      lines.push(...paraToLines(paras[idx]))
    })
    return lines
  }

  for (let p = 0; p < pairs.length; p++) {
    const pair = pairs[p]
    const origLines = pair.origIdx.length > 0 ? parasToLines(orig.paras, orig.separators, pair.origIdx) : []
    const modLines = pair.modIdx.length > 0 ? parasToLines(mod.paras, mod.separators, pair.modIdx) : []

    const isSame = origLines.length > 0 && modLines.length > 0 &&
      origLines.length === modLines.length &&
      origLines.every((l, i) => l === modLines[i])

    if (isSame) {
      segments.push({ type: 'same', lines: origLines })
    } else {
      segments.push({
        type: 'hunk',
        hunk: { index: hunkIdx++, originalLines: origLines, modifiedLines: modLines },
      })
    }
    segmentOrigRange.push(pair.origIdx.length > 0 ? [pair.origIdx[0], pair.origIdx[pair.origIdx.length - 1]] : null)
    segmentModRange.push(pair.modIdx.length > 0 ? [pair.modIdx[0], pair.modIdx[pair.modIdx.length - 1]] : null)

    if (p < pairs.length - 1) {
      segments.push({ type: 'same', lines: [''] })
      segmentOrigRange.push(null)
      segmentModRange.push(null)
    }
  }
  return {
    original,
    modified,
    segments,
    origLeading: orig.leading,
    origTrailing: orig.trailing,
    modLeading: mod.leading,
    modTrailing: mod.trailing,
    origParaCount: orig.paras.length,
    modParaCount: mod.paras.length,
    origSeparators: orig.separators,
    modSeparators: mod.separators,
    segmentOrigRange,
    segmentModRange,
  }
}

export function computeMergePlan(original: string, modified: string): MergePlan {
  const orig = extractParagraphLayout(original)
  const mod = extractParagraphLayout(modified)
  const pairs = alignParagraphs(orig.paras, mod.paras)
  return buildPlan(original, modified, orig, mod, pairs)
}

export function assembleMergedText(
  plan: MergePlan,
  picks: Readonly<Record<number, 'original' | 'revised' | 'edit'>>,
  segTexts: Readonly<Record<number, string>>,
  exactRevised = false,
): string {
  if (exactRevised) return plan.modified
  const allOriginal = plan.segments.every(segment => (
    segment.type !== 'hunk' || (picks[segment.hunk!.index] ?? 'original') === 'original'
  ))
  if (allOriginal) return plan.original

  const kept: number[] = []
  for (let i = 0; i < plan.segments.length; i += 1) {
    if ((segTexts[i] ?? '').trim()) kept.push(i)
  }
  if (kept.length === 0) return ''

  const firstIdx = kept[0]!
  const lastIdx = kept[kept.length - 1]!
  const leading = plan.segmentOrigRange[firstIdx]?.[0] === 0
    ? plan.origLeading
    : plan.segmentModRange[firstIdx]?.[0] === 0
      ? plan.modLeading
      : ''
  const trailing = plan.origParaCount > 0 && plan.segmentOrigRange[lastIdx]?.[1] === plan.origParaCount - 1
    ? plan.origTrailing
    : plan.modParaCount > 0 && plan.segmentModRange[lastIdx]?.[1] === plan.modParaCount - 1
      ? plan.modTrailing
      : ''

  let out = leading + (segTexts[firstIdx] ?? '')
  for (let k = 1; k < kept.length; k += 1) {
    const prevIdx = kept[k - 1]!
    const nextIdx = kept[k]!
    const prevOrigEnd = plan.segmentOrigRange[prevIdx]?.[1]
    const nextOrigStart = plan.segmentOrigRange[nextIdx]?.[0]
    const prevModEnd = plan.segmentModRange[prevIdx]?.[1]
    const nextModStart = plan.segmentModRange[nextIdx]?.[0]
    let sep = '\n\n'
    if (prevOrigEnd !== undefined && nextOrigStart !== undefined && nextOrigStart === prevOrigEnd + 1) {
      sep = plan.origSeparators[prevOrigEnd] ?? '\n\n'
    } else if (prevModEnd !== undefined && nextModStart !== undefined && nextModStart === prevModEnd + 1) {
      sep = plan.modSeparators[prevModEnd] ?? '\n\n'
    }
    out += sep + (segTexts[nextIdx] ?? '')
  }
  return out + trailing
}

export function computeSegments(original: string, modified: string): DiffSegment[] {
  return computeMergePlan(original, modified).segments
}
