import { describe, expect, it } from 'vitest'
import { findChapterMarker, parseChapterOrdinal } from '../chapter-ordinal'
import { titleIsOwnChapterNumber } from '../chapter-number-title'

describe('原稿、参考书和样章使用同一套章号', () => {
  it.each([
    ['二十', 20], ['一零一', 101], ['一零八', 108], ['一二三', 123], ['一零', 10],
    ['二零零', 200], ['二〇一', 201], ['两', 2], ['两百', 200], ['一万', 10000],
    ['两万', 20000], ['一万零十', 10010], ['一万零二', 10002], ['一万二千零五', 12005], ['１2３', 123],
  ] as const)('章号 %s 的标题和数字一致', (raw, expected) => {
    expect(parseChapterOrdinal(raw)).toBe(expected)
    expect(titleIsOwnChapterNumber(expected, '第 ' + raw + ' 章')).toBe(true)
    expect(titleIsOwnChapterNumber(expected, '第 ' + raw + ' 章 初雪')).toBe(false)
    expect(titleIsOwnChapterNumber(expected + 1, '第 ' + raw + ' 章')).toBe(false)
  })

  it.each(['', '十百', '一百十', '一百二', '一万二', '两十', '万', '万万', '1零1', '二三十'])('不把不确定的 %s 猜成有效章号', raw => {
    expect(parseChapterOrdinal(raw)).toBeNull()
  })

  it('超大号与未标号分开处理，不舍入为相邻章号', () => {
    expect(parseChapterOrdinal('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER)
    expect(parseChapterOrdinal('9007199254740993')).toBe(Infinity)
    expect(parseChapterOrdinal('九零零七一九九二五四七四零九九三')).toBe(Infinity)
  })

  it('文件名和标题的范围对应原字符串，保留零章与无标号的区别', () => {
    expect(findChapterMarker('书 第　１2３ 章 外传.txt')).toEqual({ number: 123, index: 2, end: 9 })
    expect(findChapterMarker('# 第一零一章 晚风')).toEqual({ number: 101, index: 2, end: 7 })
    expect(findChapterMarker('chapter ００ 摘要')).toEqual({ number: 0, index: 0, end: 10 })
    expect(findChapterMarker('第零章')?.number).toBe(0)
    expect(findChapterMarker('风起')).toBeUndefined()
    expect(findChapterMarker('第1零章 继续')).toBeUndefined()
    expect(findChapterMarker('Chapter 10a')).toBeUndefined()
  })
})
