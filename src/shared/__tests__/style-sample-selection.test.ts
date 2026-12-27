import { describe, expect, it } from 'vitest'

import {
  isFrontOrBackMatterHeading,
  selectStyleSampleChapters,
  selectStyleSampleChaptersWithEndpoints,
} from '../style-sample-selection'

function makeChapter(number: number, title: string, units = 1500) {
  return {
    number,
    title,
    content: '风'.repeat(units),
  }
}

describe('style sample selection', () => {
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
})
