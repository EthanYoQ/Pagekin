import { describe, expect, it } from 'vitest'

import {
  STYLE_PROMPT_TEMPLATE_BASE_TOKENS,
  estimateStyleAnalysisTokens,
  estimateStylePromptTemplateBaseTokens,
  estimateTextTokens,
  isFrontOrBackMatterHeading,
  selectStyleSampleChapterNumbers,
  selectStyleSampleChapters,
  selectStyleSampleChaptersReport,
  selectStyleSampleChaptersWithEndpoints,
  summarizeStyleSampleFromCounts,
} from '../style-sample-selection'
import { getBuiltinPromptTemplate } from '../../services/builtin-prompt-templates'

function makeChapter(number: number, title: string, units = 1500) {
  return {
    number,
    title,
    content: '风'.repeat(units),
  }
}

describe('style sample selection', () => {
  it.each([10, 1002])('抽取 %i 字的样章时保留逆序和重号的来源顺序', units => {
    const chapters = [
      makeChapter(101, '晚风', units),
      makeChapter(20, '初雪', units),
      makeChapter(101, '第二卷', units),
    ]
    const metadata = chapters.map(({ number }) => ({ number, nonEmpty: true, qualified: units >= 1000 }))
    expect(selectStyleSampleChapterNumbers(metadata)).toEqual([101, 20, 101])
    expect(selectStyleSampleChapters(chapters)).toEqual(chapters)
    expect(selectStyleSampleChaptersReport(chapters).selected).toEqual(chapters)
    expect(selectStyleSampleChaptersWithEndpoints(chapters).chapters).toEqual(chapters)
  })

  it('按原书位置取样，计字预览也使用同一批章节', () => {
    const chapters = Array.from({ length: 20 }, (_, i) => makeChapter(20 - i, '雨', 1000 + i))
    const counts = chapters.map(({ number, title, content }) => ({ number, title, wordCount: content.length }))
    const result = selectStyleSampleChaptersReport(chapters)
    expect(result.selected.map(({ number }) => number)).toEqual([18, 15, 11, 7, 3])
    expect(summarizeStyleSampleFromCounts(counts).sampledDraftUnits).toBe(result.stats.sampledDraftUnits)
  })

  it('recognizes Chinese and English front/back-matter headings', () => {
    expect(isFrontOrBackMatterHeading('序言')).toBe(true)
    expect(isFrontOrBackMatterHeading('序章 雨夜')).toBe(true)
    expect(isFrontOrBackMatterHeading('楔子：启程')).toBe(true)
    expect(isFrontOrBackMatterHeading('上架感言')).toBe(true)
    expect(isFrontOrBackMatterHeading('完本感言')).toBe(true)
    expect(isFrontOrBackMatterHeading('后记')).toBe(true)
    expect(isFrontOrBackMatterHeading('番外一 旧梦')).toBe(true)
    expect(isFrontOrBackMatterHeading('Prologue')).toBe(true)
    expect(isFrontOrBackMatterHeading("Author's Note")).toBe(true)
    expect(isFrontOrBackMatterHeading('Epilogue: Dawn')).toBe(true)
    expect(isFrontOrBackMatterHeading('第一章 雾起长街')).toBe(false)
    expect(isFrontOrBackMatterHeading('通知书')).toBe(false)
    expect(isFrontOrBackMatterHeading('通知：请假一天')).toBe(true)
    expect(isFrontOrBackMatterHeading('请假条')).toBe(true)
    expect(isFrontOrBackMatterHeading('请假一天')).toBe(true)
    expect(isFrontOrBackMatterHeading('Extraordinary Journey')).toBe(false)
  })

  it('keeps quantile chapters separate from endpoint chapters in selectStyleSampleChaptersWithEndpoints', () => {
    const chapters = Array.from({ length: 20 }, (_, index) => makeChapter(index + 1, `第${index + 1}章 正文`, 1800))
    const picked = selectStyleSampleChaptersWithEndpoints(chapters, 5)
    expect(picked.quantileChapters.map(chapter => chapter.number)).toEqual([3, 6, 10, 14, 18])
    expect(picked.chapters.map(chapter => chapter.number)).toEqual([1, 3, 6, 10, 14, 18, 20])
  })

  it('filters short chapters and front/back matter, then picks 5 quantile chapters ascending', () => {
    const chapters = [
      makeChapter(1, '序章', 2000),
      makeChapter(2, '短通知', 200),
      ...Array.from({ length: 20 }, (_, index) => makeChapter(index + 3, `第${index + 1}章 正文`, 1800)),
      makeChapter(23, '完本感言', 2000),
    ]

    const picked = selectStyleSampleChapters(chapters, 5)
    expect(picked.map(chapter => chapter.number)).toEqual([5, 8, 12, 16, 20])
  })

  it('deduplicates collisions cleanly when qualified pool is just above count', () => {
    const chapters = Array.from({ length: 6 }, (_, index) => makeChapter(index + 1, `第${index + 1}章 正文`, 1200))
    const picked = selectStyleSampleChapters(chapters, 5)
    expect(picked).toHaveLength(5)
    expect(new Set(picked.map(chapter => chapter.number)).size).toBe(5)
    expect(picked.map(chapter => chapter.number)).toEqual([...picked.map(chapter => chapter.number)].sort((a, b) => a - b))
  })

  it('falls back to non-empty chapters when fewer than one chapter meets the threshold', () => {
    const chapters = [
      makeChapter(1, '序章', 400),
      makeChapter(2, '后记', 500),
      { number: 3, title: '空白章', content: '   ' },
    ]
    const picked = selectStyleSampleChapters(chapters, 5)
    expect(picked.map(chapter => chapter.number)).toEqual([1, 2])
  })

  it('preserves chapter identity across multi-volume files with repeated chapter numbers', () => {
    const vol1Ch1 = { number: 1, title: '第一卷 第1章 雾港', content: '雾'.repeat(1400) }
    const vol2Ch1 = { number: 1, title: '第二卷 第1章 归航', content: '航'.repeat(1400) }
    const both = selectStyleSampleChapters([vol1Ch1, vol2Ch1], 5)
    expect(both).toHaveLength(2)
    expect(both[0]).toBe(vol1Ch1)
    expect(both[1]).toBe(vol2Ch1)

    const vol2Short = { number: 1, title: '第二卷 第1章 楔子短章', content: '短'.repeat(200) }
    const onlyVol1 = selectStyleSampleChapters([vol1Ch1, vol2Short], 5)
    expect(onlyVol1).toHaveLength(1)
    expect(onlyVol1[0]).toBe(vol1Ch1)

    const withEndpoints = selectStyleSampleChaptersWithEndpoints([vol1Ch1, vol2Ch1], 5)
    expect(withEndpoints.chapters).toEqual([vol1Ch1, vol2Ch1])
  })

  it('reports actual qualified count, skipped short chapters, front-matter skips, and short fallback dynamically', () => {
    const mixed = [
      makeChapter(1, '序章', 1800),
      makeChapter(2, '第一章 正文甲', 1800),
      makeChapter(3, '第二章 过渡短章', 320),
      makeChapter(4, '第三章 正文乙', 2200),
      makeChapter(5, '第四章 短间章', 410),
      makeChapter(6, '第五章 正文丙', 1600),
    ]
    const mixedReport = selectStyleSampleChaptersReport(mixed, 5)
    expect(mixedReport.selected.map(ch => ch.number)).toEqual([2, 4, 6])
    expect(mixedReport.stats).toMatchObject({
      totalChapters: 6,
      nonEmptyChapters: 6,
      qualifiedChapters: 3,
      selectedCount: 3,
      skippedShortChapters: 2,
      skippedFrontOrBackMatter: 1,
      usedShortFallback: false,
    })

    const allShort = [
      makeChapter(1, '第一章 短章一', 260),
      makeChapter(2, '第二章 短章二', 340),
    ]
    const fallbackReport = selectStyleSampleChaptersReport(allShort, 5)
    expect(fallbackReport.selected.map(ch => ch.number)).toEqual([1, 2])
    expect(fallbackReport.stats).toMatchObject({
      qualifiedChapters: 0,
      selectedCount: 2,
      skippedShortChapters: 2,
      usedShortFallback: true,
    })

    const fiveFull = Array.from({ length: 5 }, (_, idx) => makeChapter(idx + 1, `第${idx + 1}章 正文`, 2500))
    const fiveFullReport = selectStyleSampleChaptersReport(fiveFull, 5)

    const fallbackTokens = estimateStyleAnalysisTokens({ styleSample: fallbackReport.stats })
    const mixedTokens = estimateStyleAnalysisTokens({ styleSample: mixedReport.stats })
    const fiveFullTokens = estimateStyleAnalysisTokens({ styleSample: fiveFullReport.stats })
    expect(fallbackTokens).toBeLessThan(mixedTokens)
    expect(mixedTokens).toBeLessThan(fiveFullTokens)
    expect(fiveFullTokens).toBeGreaterThan(4_000)
  })

  it('derives prompt template base tokens dynamically from the builtin analyze_writing_style template', () => {
    const zhTemplate = getBuiltinPromptTemplate('analyze_writing_style', 'zh-CN')!
    const expectedZhBase = estimateTextTokens([
      zhTemplate.systemRole ?? '',
      zhTemplate.systemSuffix ?? '',
      zhTemplate.taskGuidance ?? '',
      zhTemplate.content.replace(/\{\{\s*sample_text\s*\}\}/gu, ''),
    ].filter(Boolean).join('\n'))

    expect(estimateStylePromptTemplateBaseTokens('zh-CN')).toBe(expectedZhBase)
    expect(STYLE_PROMPT_TEMPLATE_BASE_TOKENS).toBe(expectedZhBase)
    expect(estimateStylePromptTemplateBaseTokens('en-US')).toBeGreaterThan(0)
    expect(estimateStyleAnalysisTokens({ styleSample: { sampledTokens: 500 }, writingLanguage: 'zh-CN' }))
      .toBe(Math.ceil((expectedZhBase + 500) / 100) * 100)
  })

  it('distinguishes heading-only fallback on full-length front matter from short-chapter fallback', () => {
    const prologueOnly = [makeChapter(1, 'Prologue', 2000)]
    const report = selectStyleSampleChaptersReport(prologueOnly, 5)
    expect(report.selected.map(ch => ch.number)).toEqual([1])
    expect(report.stats).toMatchObject({
      totalChapters: 1,
      nonEmptyChapters: 1,
      qualifiedChapters: 0,
      selectedCount: 1,
      skippedShortChapters: 0,
      skippedFrontOrBackMatter: 1,
      usedShortFallback: false,
      usedHeadingFallback: true,
    })

    const counted = summarizeStyleSampleFromCounts([{ number: 1, title: 'Prologue', wordCount: 2000 }], 5)
    expect(counted).toMatchObject({
      qualifiedChapters: 0,
      selectedCount: 1,
      skippedShortChapters: 0,
      skippedFrontOrBackMatter: 1,
      usedShortFallback: false,
      usedHeadingFallback: true,
    })
  })
})
