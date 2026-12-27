import { describe, expect, it } from 'vitest'
import { characterTimelinePromptLines, formatContinuityTimelineHighlights } from '../character-timeline-prompt'
import type { ContinuityNode } from '../character-continuity'
import { synopsisForDraftChapter } from '../synopsis-chapter-range'

const HASH = 'a'.repeat(64)

function derivedNode(
  aspect: 'keyItems' | 'powerLevel' | 'location' | 'physicalState' | 'mentalState' | 'recentEvents',
  chapter: number,
  value: string,
  quoteText: string,
  seq: number,
): ContinuityNode {
  return {
    eventId: `derived-${aspect}-${chapter}-${seq}`,
    subjectId: 'char-lin',
    subjectName: '林舟',
    aspect,
    value,
    effectiveChapter: chapter,
    provenance: {
      kind: 'derived',
      source: {
        draftId: chapter,
        finalizationId: `final-${chapter}`,
        chapterNumber: chapter,
        contentHash: HASH,
      },
    },
    draftId: chapter,
    seq,
    quote: { start: 0, end: quoteText.length, text: quoteText },
  }
}

function relationNode(targetId: string, targetName: string, value: string, chapter: number, seq: number): ContinuityNode {
  return {
    eventId: `rel-${targetId}-${seq}`,
    subjectId: 'char-lin',
    subjectName: '林舟',
    targetId,
    targetName,
    aspect: 'relation',
    value,
    effectiveChapter: chapter,
    provenance: { kind: 'author', operationId: `op-${seq}` },
    draftId: null,
    seq,
    quote: null,
    relationshipId: `r-${targetId}`,
  }
}

describe('百章角色状态提示词与大纲截取防泄漏回归', () => {
  it('derived 状态节点保留 node.value，且 6 条静态关系不会挤出 25 章前的 keyItems 与 powerLevel，keyItems 上限放宽至 400 字', () => {
    const longItems = Array.from({ length: 12 }, (_, index) => `法宝${index + 1}（玄铁铭文第${index + 1}阶）`).join('、')
    expect([...longItems].length).toBeGreaterThan(140)
    expect([...longItems].length).toBeLessThan(400)

    const nodes: ContinuityNode[] = [
      derivedNode('keyItems', 10, longItems, '林舟将新得法宝收入囊中。', 1),
      derivedNode('powerLevel', 12, '筑基后期（灵力充盈）', '丹田气旋再进一层。', 2),
      derivedNode('location', 35, '雾隐渡码头', '林舟在雾隐渡下了船。', 3),
      derivedNode('physicalState', 35, '左臂已愈', '纱布拆下后已无大碍。', 4),
      derivedNode('mentalState', 35, '警惕暗流', '他留神着栈桥尽头。', 5),
      derivedNode('recentEvents', 35, '与守塔人接头并拿到旧账册', '守塔人递来一本旧账册。', 6),
      relationNode('c-1', '苏晚', '盟友', 30, 7),
      relationNode('c-2', '周砚', '宿敌', 29, 8),
      relationNode('c-3', '陈九', '线人', 28, 9),
      relationNode('c-4', '沈砚', '师兄', 27, 10),
      relationNode('c-5', '顾城', '债主', 26, 11),
      relationNode('c-6', '老周', '旧识', 25, 12),
    ]

    const lines = characterTimelinePromptLines({
      nodes,
      chapter: 36,
      characterIds: ['char-lin', 'c-6'],
      currentNames: new Map([
        ['char-lin', '林舟'],
        ['c-1', '苏晚'],
        ['c-2', '周砚'],
        ['c-3', '陈九'],
        ['c-4', '沈砚'],
        ['c-5', '顾城'],
        ['c-6', '老周'],
      ]),
      language: 'zh-CN',
    })['char-lin'] ?? []

    const keyItemsLine = lines.find(line => line.includes('关键物品'))
    const powerLine = lines.find(line => line.includes('实力'))
    const relationLines = lines.filter(line => line.includes('关系'))

    expect(keyItemsLine).toBeDefined()
    expect(keyItemsLine).toContain(longItems)
    expect(keyItemsLine).toContain('林舟将新得法宝收入囊中。')
    expect(powerLine).toContain('筑基后期（灵力充盈）')
    expect(relationLines).toHaveLength(5)
    expect(relationLines.some(line => line.includes('老周'))).toBe(true)
  })

  it('synopsisForDraftChapter 命中中文幕/卷/篇区间标题，且未命中时不回退灌入第 61-100 章剧透', () => {
    const synopsis = [
      '# 全书总纲',
      '潮门只能由守钟人后代开启。',
      '',
      '## 第一幕：起势（第1-30章）',
      '第1至30章在旧港查明失船旧案。',
      '',
      '## 第二卷 破局（第31~60章）',
      '第31至60章深入北塔夺回铜钥。',
      '',
      '## 第三篇：终局（61至100章）',
      '第61至100章揭晓终极幕后黑手就是守塔人。',
    ].join('\n')

    const ch12 = synopsisForDraftChapter(synopsis, 12)
    expect(ch12).toContain('潮门只能由守钟人后代开启')
    expect(ch12).toContain('第一幕：起势')
    expect(ch12).not.toContain('深入北塔夺回铜钥')
    expect(ch12).not.toContain('终极幕后黑手就是守塔人')

    const ch45 = synopsisForDraftChapter(synopsis, 45)
    expect(ch45).toContain('第二卷 破局')
    expect(ch45).not.toContain('终极幕后黑手就是守塔人')

    const ch105 = synopsisForDraftChapter(synopsis, 105)
    expect(ch105).toContain('潮门只能由守钟人后代开启')
    expect(ch105).not.toContain('终极幕后黑手就是守塔人')

    const unstructuredLong = `# 总纲\n${'第一幕旧港往事。'.repeat(180)}\n终局剧透：幕后黑手是守塔人。`
    const projectedLong = synopsisForDraftChapter(unstructuredLong, 5)
    expect([...projectedLong].length).toBeLessThanOrEqual(1200)
    expect(projectedLong).not.toContain('终局剧透：幕后黑手是守塔人')
  })

  it('synopsisForDraftChapter 支持嵌套卷/幕与分章区间标题，不漏出未来章也不截断已命中的单章长纲', () => {
    const nestedActs = [
      '# 全书总纲（第1-100章）',
      '总纲背景：潮门由守钟人看守。',
      '',
      '## 第一幕（第1-30章）',
      '第一幕起势。',
      '',
      '## 第二幕（第31-60章）',
      '第二幕破局。',
      '',
      '## 第三幕（第61-100章）',
      '终极幕后黑手就是守塔人。',
    ].join('\n')
    const actCh12 = synopsisForDraftChapter(nestedActs, 12)
    expect(actCh12).toContain('总纲背景：潮门由守钟人看守')
    expect(actCh12).toContain('第一幕起势')
    expect(actCh12).not.toContain('终极幕后黑手就是守塔人')

    const volumeChapters = [
      '## 第一卷（第1-100章）',
      '卷前说明。',
      ...Array.from({ length: 100 }, (_, i) => `### 第${i + 1}章\n第${i + 1}章核心事件。`),
    ].join('\n')
    const ch95 = synopsisForDraftChapter(volumeChapters, 95)
    expect(ch95).toContain('卷前说明')
    expect(ch95).toContain('第95章核心事件')
    expect(ch95).not.toContain('第20章核心事件')

    const nestedTwoActs = [
      '# 第一幕（第1-30章）',
      '## 第1章：起点',
      '当前事实。',
      '# 第二幕（第31-60章）',
      '## 第31章：终局',
      '未来真相。',
    ].join('\n')
    const ch1 = synopsisForDraftChapter(nestedTwoActs, 1)
    expect(ch1).toContain('当前事实')
    expect(ch1).not.toContain('未来真相')

    const noOverviewUnmatched = [
      '## 第一幕（第1-30章）',
      '起势内容。',
      '## 第二幕（第31-60章）',
      '破局内容。',
    ].join('\n')
    expect(synopsisForDraftChapter(noOverviewUnmatched, 65)).toBe('')

    const longSingleChapter = `## 第1章：完整长章\n${'原事实。'.repeat(400)}尾部硬事实：归还钥匙。`
    expect(synopsisForDraftChapter(longSingleChapter, 1)).toContain('尾部硬事实：归还钥匙。')
  })

  it('synopsisForDraftChapter 要求英文词边界、识别空格分隔分章标题并把普通 Markdown 标题视作范围边界', () => {
    const marchOutline = '## March 2026\nThe harbor freezes before the bell rings.'
    expect(synopsisForDraftChapter(marchOutline, 1)).toBe(marchOutline)

    const englishActs = [
      '## Act I (Chapters 1-30)',
      'Harbor inquiry begins.',
      '## Act II (Chapters 31-60)',
      'Future spoiler about the lighthouse keeper.',
    ].join('\n')
    const enCh5 = synopsisForDraftChapter(englishActs, 5)
    expect(enCh5).toContain('Harbor inquiry begins.')
    expect(enCh5).not.toContain('Future spoiler')

    const spaceSeparatedZh = [
      '## 第一卷（第1-100章）',
      '总纲说明。',
      ...Array.from({ length: 100 }, (_, i) => `### 第${i + 1}章 ${i === 0 ? '起点' : i === 94 ? '决战' : `节点${i + 1}`}\n第${i + 1}章事件内容。`),
    ].join('\n')
    const zhCh95 = synopsisForDraftChapter(spaceSeparatedZh, 95)
    expect(zhCh95).toContain('总纲说明')
    expect(zhCh95).toContain('### 第95章 决战')
    expect(zhCh95).toContain('第95章事件内容')
    expect(zhCh95).not.toContain('第20章事件内容')
    expect(zhCh95).not.toContain('### 第1章 起点')

    const spaceSeparatedEn = [
      '## Part I (Chapters 1-10)',
      '### Chapter 1 Opening',
      'Opening beat.',
      '### Chapter 9 Climax',
      'Climax beat.',
    ].join('\n')
    const enCh9 = synopsisForDraftChapter(spaceSeparatedEn, 9)
    expect(enCh9).toContain('Climax beat.')
    expect(enCh9).not.toContain('Opening beat.')

    const nonRangedBoundary = [
      '# Part I (Chapters 1-10)',
      '## Chapter 1: Opening',
      'Opening details. '.repeat(120),
      '# Part II',
      '## Chapter 11: Return',
      'Chapter 11 return payload.',
    ].join('\n')
    const ch11 = synopsisForDraftChapter(nonRangedBoundary, 11)
    expect(ch11).toContain('# Part II')
    expect(ch11).toContain('## Chapter 11: Return')
    expect(ch11).toContain('Chapter 11 return payload.')
    expect(ch11).not.toContain('Opening details.')
  })

  it('formatContinuityTimelineHighlights sorts chronologically across characters before taking latest 24 and localizes state/relation labels with targetName', () => {
    const subjectSortedNodes: ContinuityNode[] = [
      ...Array.from({ length: 15 }, (_, index) => ({
        ...derivedNode('physicalState', 20 + index, `主角近况${index + 1}`, `引文${index + 1}`, index + 1),
        eventId: `ev-a-${index + 1}`,
        subjectId: 'char-a-protagonist',
        subjectName: '林岚',
      })),
      ...Array.from({ length: 25 }, (_, index) => ({
        ...derivedNode('location', index + 1, `旧港第${index + 1}区`, `地点${index + 1}`, 100 + index),
        eventId: `ev-z-${index + 1}`,
        subjectId: 'char-z-extra',
        subjectName: '配角甲',
      })),
      {
        ...relationNode('char-shen', '沈舟', '仇敌', 34, 200),
        eventId: 'ev-rel-lin-shen',
        subjectId: 'char-a-protagonist',
        subjectName: '林岚',
      },
      {
        ...derivedNode('keyItems', 40, '未来章物品', '不应进入35章前', 201),
        eventId: 'ev-future',
        subjectId: 'char-a-protagonist',
        subjectName: '林岚',
      },
    ]

    const zh = formatContinuityTimelineHighlights(subjectSortedNodes, {
      throughChapter: 35,
      writingLanguage: 'zh-CN',
      limit: 24,
    })
    expect(zh).toHaveLength(24)
    expect(zh.some(line => line.includes('林岚') && line.includes('身体状态：主角近况15'))).toBe(true)
    expect(zh.some(line => line.includes('第34章 林岚 与沈舟的关系：仇敌'))).toBe(true)
    expect(zh.some(line => line.includes('未来章物品'))).toBe(false)
    expect(zh.some(line => line.includes('physicalState') || line.includes('relation'))).toBe(false)
    expect(zh.some(line => line.includes('旧港第1区'))).toBe(false)

    const en = formatContinuityTimelineHighlights(subjectSortedNodes, {
      throughChapter: 35,
      writingLanguage: 'en-US',
      limit: 24,
    })
    expect(en).toHaveLength(24)
    expect(en.some(line => line.includes('Chapter 34 林岚 relationship with 沈舟: 仇敌'))).toBe(true)
    expect(en.some(line => line.includes('physical state: 主角近况15'))).toBe(true)
    expect(en.some(line => line.includes('physicalState'))).toBe(false)
  })
})
