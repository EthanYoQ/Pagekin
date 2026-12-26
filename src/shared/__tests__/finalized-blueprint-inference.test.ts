import { describe, expect, it } from 'vitest'
import { IMPORT_RUN_BLUEPRINT_BATCH_SIZE } from '../import-run'
import {
  latestFinalizedDraftPerChapter,
  missingFinalizedBlueprintChapterNumbers,
  planBlueprintInferenceBatches,
  utf8ByteLength,
} from '../finalized-blueprint-inference'

describe('blueprint inference batching & finalized chapter domain rules', () => {
  it('unifies IMPORT_RUN_BLUEPRINT_BATCH_SIZE at 3', () => {
    expect(IMPORT_RUN_BLUEPRINT_BATCH_SIZE).toBe(3)
  })

  it('splits contiguous chapters up to 3 per batch and breaks across non-contiguous gaps', () => {
    const chapters = [1, 2, 3, 4, 6, 7].map(chapterNumber => ({
      chapterNumber,
      contentBytes: utf8ByteLength('短章正文。'.repeat(200)),
    }))
    const plan = planBlueprintInferenceBatches(chapters, { contextWindowTokens: 65_536 })
    expect(plan.oversizedChapters).toEqual([])
    expect(plan.batches.map(batch => batch.map(item => item.chapterNumber))).toEqual([
      [1, 2, 3],
      [4],
      [6, 7],
    ])
  })

  it('dynamically shrinks batches from 3 -> 2 -> 1 as contextWindowTokens tightens', () => {
    const chapters = [1, 2, 3].map(chapterNumber => ({
      chapterNumber,
      contentBytes: utf8ByteLength('雾港潮汐'.repeat(2250)),
    }))

    expect(planBlueprintInferenceBatches(chapters, { contextWindowTokens: 131_072 }).batches.map(b => b.length))
      .toEqual([3])
    expect(planBlueprintInferenceBatches(chapters, { contextWindowTokens: 32_768 }).batches.map(b => b.length))
      .toEqual([2, 1])
    expect(planBlueprintInferenceBatches(chapters, { contextWindowTokens: 16_384 }).batches.map(b => b.length))
      .toEqual([1, 1, 1])
  })

  it('flags oversized single chapters without dropping or truncating them when a single chapter exceeds model input budget', () => {
    const chapters = [
      { chapterNumber: 1, contentBytes: utf8ByteLength('短章。'.repeat(200)) },
      { chapterNumber: 2, contentBytes: utf8ByteLength('超长章正文'.repeat(3200)) },
    ]
    const plan = planBlueprintInferenceBatches(chapters, { contextWindowTokens: 16_384 })
    expect(plan.oversizedChapters.map(item => item.chapterNumber)).toEqual([2])
  })

  it('shrinks batches and flags oversized chapters when extraPromptBytes consumes context budget', () => {
    const chapters = [1, 2, 3].map(chapterNumber => ({
      chapterNumber,
      contentBytes: utf8ByteLength('雾港潮汐'.repeat(700)),
    }))
    const baseline = planBlueprintInferenceBatches(chapters, { contextWindowTokens: 16_384 })
    expect(baseline.batches.map(batch => batch.length)).toEqual([3])
    expect(baseline.oversizedChapters).toEqual([])

    const tightened = planBlueprintInferenceBatches(chapters, {
      contextWindowTokens: 16_384,
      extraPromptBytes: 18_000,
    })
    expect(tightened.batches.map(batch => batch.length)).toEqual([1, 1, 1])
    expect(tightened.oversizedChapters).toEqual([])

    const oversized = planBlueprintInferenceBatches(chapters, {
      contextWindowTokens: 16_384,
      extraPromptBytes: 30_000,
    })
    expect(oversized.oversizedChapters.map(item => item.chapterNumber)).toEqual([1, 2, 3])
    expect(oversized.maxSingleChapterInputTokens).toBeLessThan(baseline.maxSingleChapterInputTokens)

    for (const ignored of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(planBlueprintInferenceBatches(chapters, {
        contextWindowTokens: 16_384,
        extraPromptBytes: ignored,
      })).toEqual(baseline)
    }
  })

  it('evaluates extraPromptBytesForBatch per chapter/batch so later overhead does not penalize earlier chapters', () => {
    const chapters = [
      { chapterNumber: 1, contentBytes: utf8ByteLength('雾港潮汐'.repeat(1500)) },
      { chapterNumber: 50, contentBytes: utf8ByteLength('雾港潮汐'.repeat(1500)) },
    ]
    const plan = planBlueprintInferenceBatches(chapters, {
      contextWindowTokens: 16_384,
      extraPromptBytesForBatch: firstChapterNumber => (firstChapterNumber >= 50 ? 28_000 : 0),
    })
    expect(plan.oversizedChapters.map(item => item.chapterNumber)).toEqual([50])
    expect(plan.batches.map(batch => batch.map(item => item.chapterNumber))).toEqual([[1], [50]])
  })

  it('scales chapter byte weight when chapterByteMultiplier > 1 and ignores non-positive/non-finite multipliers', () => {
    const chapters = [1, 2].map(chapterNumber => ({
      chapterNumber,
      contentBytes: utf8ByteLength('雾港潮汐'.repeat(1600)),
    }))
    const baseline = planBlueprintInferenceBatches(chapters, { contextWindowTokens: 16_384 })
    expect(baseline.oversizedChapters).toEqual([])
    expect(baseline.batches.map(batch => batch.length)).toEqual([1, 1])

    const doubled = planBlueprintInferenceBatches(chapters, {
      contextWindowTokens: 16_384,
      chapterByteMultiplier: 2,
    })
    expect(doubled.oversizedChapters.map(item => item.chapterNumber)).toEqual([1, 2])

    for (const ignored of [0, -2, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(planBlueprintInferenceBatches(chapters, {
        contextWindowTokens: 16_384,
        chapterByteMultiplier: ignored,
      })).toEqual(baseline)
    }
  })

  it('deduplicates multiple historical finalized drafts per chapter keeping only the latest (version, id)', () => {
    expect(latestFinalizedDraftPerChapter([])).toEqual([])
    const latest = latestFinalizedDraftPerChapter([
      { id: 10, chapterNumber: 2, version: 1, status: 'finalized', chapterTitle: '旧港初稿' },
      { id: 11, chapterNumber: 2, version: 2, status: 'finalized', chapterTitle: '旧港重定稿' },
      { id: 12, chapterNumber: 2, version: 3, status: 'revising', chapterTitle: '未定稿修稿' },
      { id: 5, chapterNumber: 1, version: 1, status: 'finalized', chapterTitle: '雾钟' },
      { id: 6, chapterNumber: 1, version: 1, status: 'finalized', chapterTitle: '雾钟同版新ID' },
    ])
    expect(latest.map(item => ({ id: item.id, chapterNumber: item.chapterNumber, title: item.chapterTitle }))).toEqual([
      { id: 6, chapterNumber: 1, title: '雾钟同版新ID' },
      { id: 11, chapterNumber: 2, title: '旧港重定稿' },
    ])
  })

  it('derives missing finalized blueprint chapter numbers from nextWriteChapter, gaps, and saved blueprints', () => {
    expect(missingFinalizedBlueprintChapterNumbers({
      nextWriteChapter: 1,
      chapterGaps: [],
      savedBlueprintChapterNumbers: new Set(),
    })).toEqual([])

    expect(missingFinalizedBlueprintChapterNumbers({
      nextWriteChapter: 7,
      chapterGaps: [{ from: 3, to: 4, cause: 'deleted' }],
      savedBlueprintChapterNumbers: new Set([1, 5]),
    })).toEqual([2, 6])
  })
})
