import { describe, expect, it } from 'vitest'
import { validPlotOutlineEntry, plotOutlineConfirmedPrefix, plotOutlineRangeEffect, renderPlotOutlineRange, renderPlotOutlineSynopsis, validPlotOutlineAuthorPrefix, isPlotOutlineCoverageNote,
  plotOutlineNextChapter, plotOutlineLastChapter, plotOutlineRequestContract, derivePlotOutlineCursor, plotOutlineRecoveryDraft, PLOT_OUTLINE_CONTENT, PLOT_OUTLINE_PROTOCOL } from '../plot-outline-contract'
import { outlineProgress } from '../plot-outline-checkpoint'
import type { ProjectCoreSynopsisExpected } from '../../../electron/repositories/project-core-repository'
import { synopsisForDraftChapter } from '../../services/workflows/commands/generate-draft.command'

describe('chapter Markdown outline contract', () => {
  it('作者手动调过章节顺序（1、5、2、3、4）时按范围重写会丢掉第 2 章：判无效，开跑与写回都拒绝', () => {
    const source = { synopsis: `# 情节大纲\n\n${[1, 5, 2, 3, 4].map(n => `## 第${n}章：第${n}夜\n这一夜的事。`).join('\n\n')}`, totalChapters: 12, writingLanguage: 'zh-CN' as const }
    expect(plotOutlineRangeEffect(source, { from: 3, to: 5 })).toEqual({ kind: 'invalid', lastChapter: 5, hasEntries: true, orderIssue: { kind: 'unordered' } })
    expect(() => plotOutlineConfirmedPrefix(source, { from: 3, to: 5 })).toThrow('GENERATION_PLOT_OUTLINE_PREFIX_INVALID')
    expect(() => renderPlotOutlineRange('## 第3章：新\n新事。\n\n## 第4章：新\n新事。\n\n## 第5章：新\n新事。', { from: 3, to: 5 }, source))
      .toThrow('GENERATION_PLOT_OUTLINE_PREFIX_INVALID')
  })

  it('同一章号出现两次（1、2、3、2）时判无效并指出重复的是第 2 章', () => {
    const source = { synopsis: `# 情节大纲\n\n${[1, 2, 3, 2].map(n => `## 第${n}章：第${n}夜\n这一夜的事。`).join('\n\n')}`, totalChapters: 12, writingLanguage: 'zh-CN' as const }
    expect(plotOutlineRangeEffect(source, { from: 4, to: 5 })).toEqual({ kind: 'invalid', lastChapter: 3, hasEntries: true, orderIssue: { kind: 'duplicate', chapter: 2 } })
  })

  it.each(['第0章', '第零章', '第〇章', 'Chapter 0'])('带「%s」序章的大纲从第 1 章起重写：有效并保留序章；序章真重复时仍拒绝', prologue => {
    const synopsis = `# 情节大纲\n\n## ${prologue}：序章\n灯塔熄灭前夜。\n\n${[1, 2].map(n => `## 第${n}章：第${n}夜\n这一夜的事。`).join('\n\n')}`
    const source = { synopsis, totalChapters: 2, writingLanguage: 'zh-CN' as const }
    expect(plotOutlineRangeEffect(source, { from: 1, to: 2 })).toEqual({ kind: 'overwrite', whole: false, from: 1, to: 2, lastChapter: 2, prologue: true })
    expect(plotOutlineRangeEffect(source, { from: 3, to: 4 }).kind).toBe('invalid')
    expect(renderPlotOutlineRange('## 第1章：新\n新事。\n\n## 第2章：新\n新事。', { from: 1, to: 2 }, source))
      .toBe(`# 情节大纲\n\n## ${prologue}：序章\n灯塔熄灭前夜。\n\n## 第1章：新\n新事。\n\n## 第2章：新\n新事。`)
    const repeated = { ...source, synopsis: synopsis.replace('## 第1章', `## ${prologue}：又一个序章\n重复。\n\n## 第1章`) }
    expect(plotOutlineRangeEffect(repeated, { from: 1, to: 2 })).toEqual({ kind: 'invalid', lastChapter: 2, hasEntries: true, orderIssue: { kind: 'duplicate', chapter: 0 } })
  })

  it.each([
    ['只有序章', 'zh-CN', '# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。', '## 第1章：新\n新事。\n\n## 第2章：新\n新事。',
      '# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。\n\n## 第1章：新\n新事。\n\n## 第2章：新\n新事。\n\n> 本大纲已覆盖至第 2 章（全书 5 章），其余章节将在后续批次继续生成。'],
    ['only a prologue', 'en-US', '# Plot Outline\n\n## Chapter 0: Prologue\nThe night before the lighthouse went dark.', '## Chapter 1: New\nNew event.\n\n## Chapter 2: New\nNew event.',
      '# Plot Outline\n\n## Chapter 0: Prologue\nThe night before the lighthouse went dark.\n\n## Chapter 1: New\nNew event.\n\n## Chapter 2: New\nNew event.\n\n> This outline covers chapters 1-2 of 5; the remaining chapters will be generated in later batches.'],
    ['序章加非章节说明文字', 'zh-CN', '# 情节大纲\n\n全书基调：冷。\n\n## 第0章：序章\n灯塔熄灭前夜。\n\n> 作者备注：序章不改。', '## 第1章：新\n新事。\n\n## 第2章：新\n新事。',
      '# 情节大纲\n\n全书基调：冷。\n\n## 第0章：序章\n灯塔熄灭前夜。\n\n> 作者备注：序章不改。\n\n## 第1章：新\n新事。\n\n## 第2章：新\n新事。\n\n> 本大纲已覆盖至第 2 章（全书 5 章），其余章节将在后续批次继续生成。'],
    ['a prologue with notes', 'en-US', '# Plot Outline\n\nTone: cold.\n\n## Chapter 0: Prologue\nThe night before.\n\nNote: keep the prologue.', '## Chapter 1: New\nNew event.\n\n## Chapter 2: New\nNew event.',
      '# Plot Outline\n\nTone: cold.\n\n## Chapter 0: Prologue\nThe night before.\n\nNote: keep the prologue.\n\n## Chapter 1: New\nNew event.\n\n## Chapter 2: New\nNew event.\n\n> This outline covers chapters 1-2 of 5; the remaining chapters will be generated in later batches.'],
    ['序章后有第 3 章', 'zh-CN', '# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。\n\n## 第3章：旧\n旧事。', '## 第1章：新\n新事。\n\n## 第2章：新\n新事。',
      '# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。\n\n## 第1章：新\n新事。\n\n## 第2章：新\n新事。\n\n## 第3章：旧\n旧事。'],
    ['a prologue followed by chapter 3', 'en-US', '# Plot Outline\n\n## Chapter 0: Prologue\nThe night before.\n\n## Chapter 3: Old\nOld event.', '## Chapter 1: New\nNew event.\n\n## Chapter 2: New\nNew event.',
      '# Plot Outline\n\n## Chapter 0: Prologue\nThe night before.\n\n## Chapter 1: New\nNew event.\n\n## Chapter 2: New\nNew event.\n\n## Chapter 3: Old\nOld event.'],
  ] as const)('生成第 1–2 章时序章原样保留在最前面（%s）', (_, writingLanguage, synopsis, body, saved) => {
    const expected: ProjectCoreSynopsisExpected = { synopsis, premise: '前提', charactersArch: '角色', worldbuilding: '世界',
      genre: '悬疑', totalChapters: 5, wordsPerChapter: 2000, writingLanguage, plotStructure: 'three_act', narrativePov: 'third_limited', globalGuidance: '' }
    const range = { from: 1, to: 2 }
    expect(renderPlotOutlineRange(body, range, expected)).toBe(saved)
    expect(validPlotOutlineAuthorPrefix(saved, { range, sourceExpected: expected, confirmedPrefix: '' }, range)).toBe(true)
  })

  const prologueBook = (language: 'zh-CN' | 'en-US', prologue: string) => {
    const zh = language === 'zh-CN'
    const chapter = (n: number, title: string, body: string) => zh ? `## 第${n}章：${title}\n${body}` : `## Chapter ${n}: ${title}\n${body}`
    const chapters: Record<number, string> = zh
      ? { 1: chapter(1, '雨夜', '找到信件。'), 2: chapter(2, '码头', '追到码头。'), 3: chapter(3, '灯塔', '登上灯塔。'), 4: chapter(4, '钟声', '听见钟声。'), 5: chapter(5, '天亮', '守塔人离开。') }
      : { 1: chapter(1, 'Rain', 'A letter.'), 2: chapter(2, 'Dock', 'The chase.'), 3: chapter(3, 'Lighthouse', 'The climb.'), 4: chapter(4, 'Bell', 'The bell.'), 5: chapter(5, 'Dawn', 'The keeper leaves.') }
    const tail = (n: number) => zh ? `> 本大纲已覆盖至第 ${n} 章（全书 24 章），其余章节将在后续批次继续生成。` : `> This outline covers chapters 1-${n} of 24; the remaining chapters will be generated in later batches.`
    const title = zh ? '# 情节大纲' : '# Plot Outline'
    const head = zh ? `${title}\n\n## ${prologue}：序章\n灯塔熄灭前夜。` : `${title}\n\n## ${prologue}: Prologue\nThe night before.`
    const expected = (synopsis: string): ProjectCoreSynopsisExpected => ({ synopsis, premise: '前提', charactersArch: '角色', worldbuilding: '世界',
      genre: '悬疑', totalChapters: 24, wordsPerChapter: 2000, writingLanguage: language, plotStructure: 'three_act', narrativePov: 'third_limited', globalGuidance: '' })
    const join = (...numbers: number[]) => numbers.map(n => chapters[n]).join('\n\n')
    return { head, tail, expected, join, chapters }
  }

  it.each([
    ['zh-CN', '第0章'], ['zh-CN', '第零章'], ['zh-CN', '第〇章'], ['en-US', 'Chapter 0'],
  ] as const)('只有「%s / %s」序章的作品生成第 1–2 章后：部分完成 2 / 24、下一批从第 3 章续写，续写与恢复都保留序章', (language, prologue) => {
    const { head, tail, expected, join } = prologueBook(language, prologue)
    const afterFirst = `${head}\n\n${join(1, 2)}\n\n${tail(2)}`
    expect(renderPlotOutlineRange(join(1, 2), { from: 1, to: 2 }, expected(head))).toBe(afterFirst)

    const source = expected(afterFirst)
    expect(outlineProgress(afterFirst, null, language, 24)).toEqual({ kind: 'partial', coveredTo: 2, total: 24 })
    expect(plotOutlineNextChapter(source)).toBe(3)
    expect(plotOutlineRangeEffect(source, { from: 3, to: 4 })).toEqual({ kind: 'continue', after: 2 })
    const confirmedPrefix = `${head.slice(head.indexOf('## '))}\n\n${join(1, 2)}`
    expect(plotOutlineConfirmedPrefix(source, { from: 3, to: 4 })).toBe(confirmedPrefix)
    expect(derivePlotOutlineCursor({ from: 3, to: 4 }, 0, [])).toEqual({ kind: 'request', chapterNumber: 3, attempt: 'normal' })

    const afterSecond = `${head}\n\n${join(1, 2, 3, 4)}\n\n${tail(4)}`
    expect(renderPlotOutlineRange(join(3, 4), { from: 3, to: 4 }, source)).toBe(afterSecond)
    expect(outlineProgress(afterSecond, null, language, 24)).toEqual({ kind: 'partial', coveredTo: 4, total: 24 })
    const progress = { range: { from: 3, to: 4 }, sourceExpected: source, confirmedPrefix }
    expect(validPlotOutlineAuthorPrefix(afterSecond, progress, { from: 3, to: 4 })).toBe(true)
    expect(validPlotOutlineAuthorPrefix(`${head}\n\n${join(1, 2, 3)}\n\n${tail(3)}`, progress, { from: 3, to: 3 })).toBe(true)

    const recovery = plotOutlineRecoveryDraft({ ...progress, protocol: PLOT_OUTLINE_PROTOCOL, content: PLOT_OUTLINE_CONTENT, targetUnits: 600,
      cursor: { kind: 'stopped', chapterNumber: 3, reason: 'attempts-exhausted' }, composition: null })
    expect(recovery).toBe(`${head}\n\n${join(1, 2)}\n\n${language === 'zh-CN' ? '## 第3章：' : '## Chapter 3:'}\n\n${tail(3)}`)
  })

  it.each([
    ['没有顶层标题', 'zh-CN', '## 第0章：序章\n灯塔熄灭前夜。'],
    ['no top-level title', 'en-US', '## Chapter 0: Prologue\nThe night before.'],
    ['自定义顶层标题', 'zh-CN', '# 灯塔纪事\n\n## 第0章：序章\n灯塔熄灭前夜。'],
    ['a custom top-level title', 'en-US', '# The Lighthouse\n\n## Chapter 0: Prologue\nThe night before.'],
  ] as const)('只有序章、%s的作品生成第 1–2 章后补上标准标题，能从第 3 章续写，序章与第 1–2 章逐字不变', (_, language, authored) => {
    const { tail, expected, join } = prologueBook(language, '')
    const title = language === 'zh-CN' ? '# 情节大纲' : '# Plot Outline'
    const afterFirst = `${title}\n\n${authored}\n\n${join(1, 2)}\n\n${tail(2)}`
    expect(renderPlotOutlineRange(join(1, 2), { from: 1, to: 2 }, expected(authored))).toBe(afterFirst)
    expect(validPlotOutlineAuthorPrefix(afterFirst, { range: { from: 1, to: 2 }, sourceExpected: expected(authored), confirmedPrefix: '' }, { from: 1, to: 2 })).toBe(true)

    const source = expected(afterFirst)
    expect(outlineProgress(afterFirst, null, language, 24)).toEqual({ kind: 'partial', coveredTo: 2, total: 24 })
    expect(plotOutlineNextChapter(source)).toBe(3)
    expect(plotOutlineRangeEffect(source, { from: 3, to: 4 })).toEqual({ kind: 'continue', after: 2 })
    expect(renderPlotOutlineRange(join(3, 4), { from: 3, to: 4 }, source)).toBe(`${title}\n\n${authored}\n\n${join(1, 2, 3, 4)}\n\n${tail(4)}`)
  })

  it.each([
    ['zh-CN', '# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。', '> 本大纲已覆盖至第 2 章（全书 30 章），其余章节将在后续批次继续生成。'],
    ['zh-CN', '## 第0章：序章\n灯塔熄灭前夜。', '> 本大纲已覆盖至第 5 章（全书 24 章），其余章节将在后续批次继续生成。'],
    ['en-US', '# Plot Outline\n\n## Chapter 0: Prologue\nThe night before.', '> This outline covers chapters 1-2 of 30; the remaining chapters will be generated in later batches.'],
  ] as const)('只有序章、末尾还留着旧覆盖说明（%s）：生成第 1–2 章后旧说明去掉，新说明只在最后一行', (language, prologueText, staleTail) => {
    const { tail, expected, join } = prologueBook(language, '')
    const title = language === 'zh-CN' ? '# 情节大纲' : '# Plot Outline'
    const saved = renderPlotOutlineRange(join(1, 2), { from: 1, to: 2 }, expected(`${prologueText}\n\n${staleTail}`))
    expect(saved).toBe(`${title}\n\n${prologueText.replace(`${title}\n\n`, '')}\n\n${join(1, 2)}\n\n${tail(2)}`)
    expect(saved.split('\n').filter(line => line.startsWith('> ')).length).toBe(1)
    expect(saved.split('\n').at(-1)).toBe(tail(2))
  })

  it.each([['zh-CN', '第0章'], ['en-US', 'Chapter 0']] as const)('序章加第 1–5 章（%s）从第 3 章重写第 3–5 章：有效，序章与第 1–2 章原样保留', (language, prologue) => {
    const { head, tail, expected, join } = prologueBook(language, prologue)
    const source = expected(`${head}\n\n${join(1, 2, 3, 4, 5)}\n\n${tail(5)}`)
    expect(plotOutlineRangeEffect(source, { from: 3, to: 5 })).toEqual({ kind: 'overwrite', whole: false, from: 3, to: 5, lastChapter: 5, prologue: true })
    const rewritten = language === 'zh-CN' ? '## 第3章：新\n新事。\n\n## 第4章：新\n新事。\n\n## 第5章：新\n新事。' : '## Chapter 3: New\nNew.\n\n## Chapter 4: New\nNew.\n\n## Chapter 5: New\nNew.'
    expect(renderPlotOutlineRange(rewritten, { from: 3, to: 5 }, source)).toBe(`${head}\n\n${join(1, 2)}\n\n${rewritten}\n\n${tail(5)}`)
  })

  it.each([
    ['第 0 章出现两次（0、1、2、0）', [0, 1, 2, 0], { kind: 'duplicate', chapter: 0 }],
    ['第 0 章不在最前（1、0、2）', [1, 0, 2], { kind: 'unordered' }],
  ] as const)('%s：续写第 3–4 章仍判无效并给出对应原因', (_, order, orderIssue) => {
    const synopsis = `# 情节大纲\n\n${order.map(n => `## 第${n}章：第${n}夜\n这一夜的事。`).join('\n\n')}\n\n> 本大纲已覆盖至第 2 章（全书 24 章），其余章节将在后续批次继续生成。`
    const source = { synopsis, totalChapters: 24, writingLanguage: 'zh-CN' as const }
    expect(plotOutlineRangeEffect(source, { from: 3, to: 4 })).toEqual({ kind: 'invalid', lastChapter: 2, hasEntries: true, orderIssue })
    expect(() => plotOutlineConfirmedPrefix(source, { from: 3, to: 4 })).toThrow('GENERATION_PLOT_OUTLINE_PREFIX_INVALID')
    expect(plotOutlineNextChapter(source)).toBe(1)
  })

  it.each([
    ['## 第一章：起点\n当前章事实。', '## 第二章：后续\n后续章事实。'],
    ['- 第1章：起点\n当前章事实。', '- 第2章：后续\n后续章事实。'],
    ['# 第1章：起点\n当前章事实。', '## 第2章：后续\n后续章事实。'],
  ])('rejects chapter styles whose real draft consumer would retain the whole outline', (first, second) => {
    const synopsis = `${first}\n\n${second}`
    expect(synopsisForDraftChapter(synopsis, 1)).toBe(synopsis)
    expect([first, second].every((entry, index) => validPlotOutlineEntry(entry, index + 1))).toBe(false)
  })
  const MASTER_EXTRA_CHAPTER_LINE = /^[\t ]*(?:#{1,6}[\t ]+|(?:[-*+][\t ]+)?(?:第[^\r\n]*章|Chapters?\b))/imu
  const ORDINAL_TIMES_PROSE = ['第一次见面时，她正在修改一篇文章。', '- 第一次见面时，她正在修改一篇文章。', '第一次读完这篇文章。', '第一次读第二章，她发现了秘密。', '第一次读完那篇文章，她哭了。', '第 8 次读完这篇文章。', '第8 次读第二章，她发现了秘密。', '- 第 8次见面时，她正在修改一篇文章。', '第　8　次读第二章。', '第 8 次读第二章。', '第 8 次读第二章。']
  const MASTER_ACCEPTED_PROSE = ['她第一次读第八和第九章。', '他翻开第三章，', 'She reread chapter three, then slept.', 'In chapter 3, she wept.']
  const MASTER_REJECTED_LINES = [
    '第7章：重复章', '## 第8章：下一章', '- 第8章：下一章', '第8章：下一章', '第8章 追逐',
    '第8至9章：合并章', '第八、九章：合并章', '第8/9章：合并章', '第八／九章：合并章', '第八和第九章：追逐与逃亡', '第八与第九章：追逐与逃亡', '第8到9章：追逐与逃亡', '第8~9章：追逐与逃亡', '第8，9章：合并章', '第8及9章：追逐与逃亡', '第8以及9章：合并章',
    '第8至第9章：后续分章', '第８章：下一章', '第八～第九章：合并章', '第廿八章：下一章', '第壹章：另一章',
    '第貳章：追逐', '第參章：逃亡', '第陸章：真相', '第兩章：合併', '第壹萬章：終章', '第一万章：终章', '第8.5章：下一章', '第8&9章：合并章', '第8/9章：', '第八、九章：', '第8和第9两个章节：合并章',
    '第2卷第8章：下一章', '- 第二部 第八章：下一章', '第三集第9章：下一章', '第壹篇第八至九章：合并章', '第二册第八章：下一章', '第一幕第八章：',
    '第二卷：第八章：下一章', '第二卷·第八章：下一章', '第二卷，第八章：下一章', '### 第八章', '- 第八章：',
    '第 八 章：下一章', '第 8–9 章：章组', '第八-九章：章组', '第8 — 9章：章组',
    '## 第二章：下一章', '第2章', '第8-9章：合并章', '第8　章：下一章',
    '## 章外概览', 'Chapter 8: Next', 'Chapter 8:', '- Chapters 8-9: Group', 'Chapters 8 and 9: The escape', 'Chapter VIII: The escape', 'Chapter Eight: The escape',
    '第三章的结尾让她落泪。', '第一，她不信任他；第二，她要读完第三章。', '第一部小说的第二章，她读完了。', '第三天，他重读了第二章的笔记。', '第一天读第二章，她发现了秘密。',
  ]
  const entryWithBodyLine = (line: string) => `## 第7章：标题\n行动和结果。\n\n${line}\n后续内容。`
  it.each([...ORDINAL_TIMES_PROSE, ...MASTER_ACCEPTED_PROSE])('accepts ordinary prose without requesting a compact retry: %s', prose => {
    const text = `## 第7章：标题\n\n${prose}`
    expect(validPlotOutlineEntry(text, 7)).toBe(true)
    expect(derivePlotOutlineCursor({ from: 1, to: 8 }, 6, [{
      purpose: 'plot-outline:chapter:7:normal', status: 'settled', finishReason: 'stop',
      artifact: { artifactId: 'normal-7', text, revision: 1, textHash: 'a'.repeat(64) },
    }])).toEqual({ kind: 'accept', chapterNumber: 7, artifactIds: ['normal-7'], text })
  })
  it.each(ORDINAL_TIMES_PROSE)('#613: a 第N次 prose line that master took for another chapter is accepted: %s', line => {
    const text = entryWithBodyLine(line)
    expect(MASTER_EXTRA_CHAPTER_LINE.test(text.slice(text.indexOf('\n')))).toBe(true)
    expect(validPlotOutlineEntry(text, 7)).toBe(true)
  })
  it.each([...MASTER_REJECTED_LINES, ...MASTER_ACCEPTED_PROSE, ...ORDINAL_TIMES_PROSE])('accepts a body line only where master accepts it or it is listed 第N次 prose: %s', line => {
    const text = entryWithBodyLine(line)
    if (validPlotOutlineEntry(text, 7)) expect(!MASTER_EXTRA_CHAPTER_LINE.test(text.slice(text.indexOf('\n'))) || ORDINAL_TIMES_PROSE.includes(line)).toBe(true)
  })
  it.each([...MASTER_REJECTED_LINES, '> 后续概览：下一章', '```\n围栏内容\n```'])('rejects an extra heading or forbidden marker after a valid first heading: %s', line => {
    expect(validPlotOutlineEntry(entryWithBodyLine(line), 7)).toBe(false)
  })
  it('still rejects a later chapter line after an accepted 第N次 prose line', () => {
    expect(validPlotOutlineEntry('## 第7章：标题\n第一次读完那篇文章。\n第8章 追逐\n后续内容。', 7)).toBe(false)
  })
  it('returns within 200ms for a body line of 16000 repetitions of 第八、', () => {
    const run = '第八、'.repeat(16000)
    const started = performance.now()
    expect(validPlotOutlineEntry(`## 第7章：标题\n\n${run}`, 7)).toBe(true)
    expect(validPlotOutlineEntry(`## 第7章：标题\n\n${run}章`, 7)).toBe(false)
    expect(performance.now() - started).toBeLessThan(200)
  })
  it('counts the full entry in Unicode code points without truncating a 1201 point entry', () => {
    const heading = '## 第1章：标题\n'
    const maximum = heading + '😀'.repeat(1200 - [...heading].length)
    expect([...maximum]).toHaveLength(1200)
    expect(maximum.length).toBeGreaterThan(1200)
    expect(validPlotOutlineEntry(maximum, 1)).toBe(true)
    expect(validPlotOutlineEntry(`${maximum}尾`, 1)).toBe(true)
  })
  it.each([
    '第1–2章：组\n正文', 'Chapters 1-2: Group\nBody', 'Chapters 1: Group\nBody',
    '前言\n第1章：题\n正文', '第1章：题\n正文\nChapter 2: Other\nBody',
    '第1章：题\n正文\n## 章外概览\n正文', '第1章：题', '第2章：错章\n正文',
    '第1章：题\n正文\n> 后续概览：第二章', '```\n第1章：题\n正文\n```',
  ])('refuses a structurally ambiguous or extra-chapter entry: %s', text => {
    expect(validPlotOutlineEntry(text, 1)).toBe(false)
  })
  it.each(['## 第1章：起点\n行动和结果。', '## Chapter 1: Beginning\nAction and result.'])('accepts a uniform single chapter heading: %s', text => {
    expect(validPlotOutlineEntry(text, 1)).toBe(true)
  })
  it('retains a confirmed prefix and the untouched tail when replacing an earlier chapter', () => {
    const expected: ProjectCoreSynopsisExpected = { synopsis: '', premise: '前提', charactersArch: '角色', worldbuilding: '世界',
      genre: '悬疑', totalChapters: 3, wordsPerChapter: 2000, writingLanguage: 'zh-CN', plotStructure: 'three_act', narrativePov: 'third_limited', globalGuidance: '' }
    const prefix = '## 第1章：作者已确认\n原事实必须保留。'
    expected.synopsis = renderPlotOutlineSynopsis(prefix, 1, expected)
    expect(plotOutlineConfirmedPrefix(expected, { from: 2, to: 3 })).toBe(prefix)
    expect(() => plotOutlineConfirmedPrefix(expected, { from: 3, to: 3 })).toThrow('GENERATION_PLOT_OUTLINE_PREFIX_INVALID')
    expected.synopsis = renderPlotOutlineSynopsis(`${prefix}\n\n## 第2章：确认尾部\n不能丢失。`, 2, expected)
    expect(plotOutlineConfirmedPrefix(expected, { from: 1, to: 1 })).toBe('')
    const replacement = renderPlotOutlineRange('## 第1章：新章\n替换首章。', { from: 1, to: 1 }, expected)
    expect(replacement.slice(replacement.indexOf('## 第2章'))).toBe(expected.synopsis.slice(expected.synopsis.indexOf('## 第2章')))
  })
  it('accepts only a complete continuous author prefix within the original selection and keeps prior author chapters exact', () => {
    const expected: ProjectCoreSynopsisExpected = { synopsis: '', premise: '前提', charactersArch: '角色', worldbuilding: '世界',
      genre: '悬疑', totalChapters: 4, wordsPerChapter: 2000, writingLanguage: 'zh-CN', plotStructure: 'three_act', narrativePov: 'third_limited', globalGuidance: '' }
    const confirmedPrefix = '## 第1章：已确认\n保留原章。'
    expected.synopsis = renderPlotOutlineSynopsis(confirmedPrefix, 1, expected)
    const progress = { range: { from: 2, to: 3 }, sourceExpected: expected, confirmedPrefix }
    const authored = '## 第2章：补齐\n完整作者内容。'
    expect(validPlotOutlineAuthorPrefix(renderPlotOutlineSynopsis(`${confirmedPrefix}\n\n${authored}`, 2, expected), progress, { from: 2, to: 2 })).toBe(true)
    for (const body of [authored, `${confirmedPrefix}\n\n## 第2章：\n`, `${confirmedPrefix}\n\n## 第3章：跳章\n完整作者内容。`,
      `${confirmedPrefix.replace('保留原章', '替换原章')}\n\n${authored}`, `${confirmedPrefix}\n\n${authored}\n\n## 第4章：越界\n未来。`]) {
      expect(validPlotOutlineAuthorPrefix(renderPlotOutlineSynopsis(body, 2, expected), progress, { from: 2, to: 2 })).toBe(false)
    }
  })

  describe('只有序章时开头的标准标题与末尾旧覆盖说明（#418）', () => {
    const expected = (synopsis: string) => ({ synopsis, totalChapters: 24, writingLanguage: 'zh-CN' as const })
    const zhNote = (n: number) => `> 本大纲已覆盖至第 ${n} 章（全书 24 章），其余章节将在后续批次继续生成。`
    const body = '## 第1章：新\n新事。\n\n## 第2章：新\n新事。'
    const saved = (authored: string) => `# 情节大纲\n\n${authored}\n\n${body}\n\n${zhNote(2)}`

    it('夹着十万行空白时清理旧说明仍是线性耗时', () => {
      for (const filler of ['\n', '\n \t']) {
        const synopsis = `# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。${filler.repeat(100_000)}\n备注`
        const started = performance.now()
        const result = renderPlotOutlineRange(body, { from: 1, to: 2 }, expected(synopsis))
        expect(performance.now() - started).toBeLessThan(1_000)
        expect(result.startsWith('# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。')).toBe(true)
        expect(result.endsWith(`备注\n\n${body}\n\n${zhNote(2)}`)).toBe(true)
      }
    })

    it('CRLF 换行的大纲生成后开头只有一行标准标题，旧覆盖说明（可连续多条）都去掉', () => {
      const crlf = (text: string) => text.replaceAll('\n', '\r\n')
      const synopsis = crlf(`# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。\n\n${zhNote(3)}\n\n${zhNote(5)}`)
      const result = renderPlotOutlineRange(body, { from: 1, to: 2 }, expected(synopsis))
      expect(result.match(/# 情节大纲/gu)).toHaveLength(1)
      expect(result).toBe(saved('## 第0章：序章\r\n灯塔熄灭前夜。'))
    })

    it('前言写在标准标题之前时，生成后也只有一行标准标题，前言原样保留', () => {
      const result = renderPlotOutlineRange(body, { from: 1, to: 2 }, expected('全书基调：冷。\n\n# 情节大纲\n\n## 第0章：序章\n灯塔熄灭前夜。'))
      expect(result).toBe(saved('全书基调：冷。\n\n## 第0章：序章\n灯塔熄灭前夜。'))
    })

    it('与覆盖说明只差几个字的作者末行不当作旧说明删掉', () => {
      const authored = `## 第0章：序章\n灯塔熄灭前夜。\n\n${zhNote(3).replace('继续生成', '慢慢生成')}`
      expect(renderPlotOutlineRange(body, { from: 1, to: 2 }, expected(`# 情节大纲\n\n${authored}`))).toBe(saved(authored))
    })

    it('写入的覆盖说明能被同一来源认出：中英文、任意章数', () => {
      for (const language of ['zh-CN', 'en-US'] as const) {
        const tail = renderPlotOutlineSynopsis('', 7, { totalChapters: 30, writingLanguage: language }).split('\n').at(-1)!
        expect(isPlotOutlineCoverageNote(tail)).toBe(true)
        expect(isPlotOutlineCoverageNote(`${tail} `)).toBe(false)
      }
    })
  })

  describe('只有序章的大纲（#417）', () => {
    const prologueOnly = (language: 'zh-CN' | 'en-US') => language === 'zh-CN'
      ? `# 情节大纲\n\n## 第0章：序章\n${'守塔人听见第十三声钟，灯塔在那一夜熄灭。'.repeat(4)}`
      : `# Plot Outline\n\n## Chapter 0: Prologue\n${'The keeper hears the thirteenth bell and the lighthouse goes dark. '.repeat(2)}`

    it.each(['zh-CN', 'en-US'] as const)('超过 50 字也算还没开始生成（%s），不是已完成', language => {
      expect(outlineProgress(prologueOnly(language), null, language, 24)).toEqual({ kind: 'empty' })
    })

    it('没有按章标题的整份大纲仍算已完成', () => {
      expect(outlineProgress(`# 情节大纲\n\n${'全书分三幕，林舟追查失踪者。'.repeat(6)}`, null, 'zh-CN', 24)).toEqual({ kind: 'complete' })
    })

    it('从第 1 章起写是接在序章之后续写；重写中间几章时说明序章也保留', () => {
      const source = { synopsis: prologueOnly('zh-CN'), totalChapters: 24, writingLanguage: 'zh-CN' as const }
      expect(plotOutlineRangeEffect(source, { from: 1, to: 5 })).toEqual({ kind: 'continue', after: 0 })
      expect(plotOutlineNextChapter(source)).toBe(1)
      const withChapters = { ...source, synopsis: `${source.synopsis}\n\n${[1, 2, 3, 4, 5].map(n => `## 第${n}章：第${n}夜\n这一夜的事。`).join('\n\n')}` }
      expect(plotOutlineRangeEffect(withChapters, { from: 3, to: 5 })).toEqual({ kind: 'overwrite', whole: false, from: 3, to: 5, lastChapter: 5, prologue: true })
    })
  })

  describe('从第 1 章起生成时发给模型的已接受前缀（#417）', () => {
    const request = (synopsis: string) => {
      const sourceExpected: ProjectCoreSynopsisExpected = { synopsis, premise: '前提', charactersArch: '角色', worldbuilding: '世界',
        genre: '悬疑', totalChapters: 24, wordsPerChapter: 2000, writingLanguage: 'zh-CN', plotStructure: 'three_act', narrativePov: 'third_limited', globalGuidance: '' }
      const range = { from: 1, to: 2 }
      const prompt = plotOutlineRequestContract({ protocol: PLOT_OUTLINE_PROTOCOL, range, content: PLOT_OUTLINE_CONTENT, targetUnits: 600,
        cursor: { kind: 'request', chapterNumber: 1, attempt: 'normal' }, sourceExpected, confirmedPrefix: plotOutlineConfirmedPrefix(sourceExpected, range), composition: null }, 1, 'normal')
      return prompt.slice(prompt.indexOf('【已接受大纲前缀】'), prompt.indexOf('【已接受大纲前缀结束】') + '【已接受大纲前缀结束】'.length)
    }
    const PROLOGUE = '## 第0章：序章\n守塔人听见第十三声钟。'

    it('有序章时模型写第 1 章能看到作者的序章，看不到被替换的旧章与覆盖说明', () => {
      expect(request(`# 情节大纲\n\n${PROLOGUE}\n\n> 本大纲已覆盖至第 2 章（全书 24 章），其余章节将在后续批次继续生成。`))
        .toBe(`【已接受大纲前缀】\n${PROLOGUE}\n【已接受大纲前缀结束】`)
      expect(request(`# 情节大纲\n\n${PROLOGUE}\n\n## 第1章：旧\n旧事。\n\n## 第3章：留\n留下。`))
        .toBe(`【已接受大纲前缀】\n${PROLOGUE}\n【已接受大纲前缀结束】`)
    })

    it('没有序章时前缀仍为空', () => {
      expect(request('# 情节大纲\n\n## 第1章：旧\n旧事。')).toBe('【已接受大纲前缀】\n\n【已接受大纲前缀结束】')
      expect(request('')).toBe('【已接受大纲前缀】\n\n【已接受大纲前缀结束】')
    })
  })

  describe('AI 分批生成后作者在末尾手写后续章节（#1140）', () => {
    const book = (language: 'zh-CN' | 'en-US') => {
      const zh = language === 'zh-CN'
      const entry = (n: number, who: string) => zh ? `## 第${n}章：${who}${n}\n${who}写的第${n}章。` : `## Chapter ${n}: ${who} ${n}\n${who} wrote chapter ${n}.`
      const ai = (...numbers: number[]) => numbers.map(n => entry(n, zh ? 'AI' : 'Model')).join('\n\n')
      const author = (...numbers: number[]) => numbers.map(n => entry(n, zh ? '作者' : 'Author')).join('\n\n')
      const note = (n: number) => zh ? `> 本大纲已覆盖至第 ${n} 章（全书 24 章），其余章节将在后续批次继续生成。` : `> This outline covers chapters 1-${n} of 24; the remaining chapters will be generated in later batches.`
      const title = zh ? '# 情节大纲' : '# Plot Outline'
      const expected = (synopsis: string): ProjectCoreSynopsisExpected => ({ synopsis, premise: '前提', charactersArch: '角色', worldbuilding: '世界',
        genre: '悬疑', totalChapters: 24, wordsPerChapter: 2000, writingLanguage: language, plotStructure: 'three_act', narrativePov: 'third_limited', globalGuidance: '' })
      const generated = renderPlotOutlineRange(ai(1, 2, 3), { from: 1, to: 3 }, expected(''))
      return { ai, author, note, title, expected, generated }
    }
    const shapes = (language: 'zh-CN' | 'en-US') => {
      const { author, note, generated } = book(language)
      return {
        '手写章接在分批说明之后': `${generated}\n\n${author(4, 5)}`,
        '手写章插在分批说明之前': generated.replace(`\n\n${note(3)}`, `\n\n${author(4, 5)}\n\n${note(3)}`),
      }
    }
    const cases = (['zh-CN', 'en-US'] as const).flatMap(language => Object.entries(shapes(language)).map(([shape, synopsis]) => [language, shape, synopsis] as const))

    it.each(cases)('%s，%s：默认从第 6 章续写，大纲算写到第 5 章，不报切开章节或说明对不上', (language, _shape, synopsis) => {
      const { generated, note } = book(language)
      expect(generated.endsWith(note(3))).toBe(true)
      const source = { synopsis, totalChapters: 24, writingLanguage: language }
      expect(plotOutlineNextChapter(source)).toBe(6)
      expect(outlineProgress(synopsis, null, language, 24)).toEqual({ kind: 'partial', coveredTo: 5, total: 24 })
      expect(plotOutlineRangeEffect(source, { from: 6, to: 8 })).toEqual({ kind: 'continue', after: 5 })
    })

    it.each(cases)('%s，%s：续写第 6–8 章后手写章逐字保留，旧说明换成唯一一条新说明，下一批从第 9 章起', (language, _shape, synopsis) => {
      const { ai, author, note, title, expected } = book(language)
      const source = expected(synopsis)
      expect(plotOutlineConfirmedPrefix(source, { from: 6, to: 8 })).toBe(`${ai(1, 2, 3)}\n\n${author(4, 5)}`)
      const saved = renderPlotOutlineRange(ai(6, 7, 8), { from: 6, to: 8 }, source)
      expect(saved).toBe(`${title}\n\n${ai(1, 2, 3)}\n\n${author(4, 5)}\n\n${ai(6, 7, 8)}\n\n${note(8)}`)
      expect(validPlotOutlineAuthorPrefix(saved, { range: { from: 6, to: 8 }, sourceExpected: source, confirmedPrefix: plotOutlineConfirmedPrefix(source, { from: 6, to: 8 }) }, { from: 6, to: 8 })).toBe(true)
      expect(plotOutlineNextChapter({ synopsis: saved, totalChapters: 24, writingLanguage: language })).toBe(9)
    })

    it.each(Object.keys(shapes('zh-CN')) as (keyof ReturnType<typeof shapes>)[])('%s，照提示重写 AI 写的第 3 章：重写后仍能从第 6 章续写，不再循环要求重写', shape => {
      const { ai, author, expected } = book('zh-CN')
      const synopsis = shapes('zh-CN')[shape]
      const rewritten = renderPlotOutlineRange('## 第3章：重写\n重写的第3章。', { from: 3, to: 3 }, expected(synopsis))
      expect(rewritten).toContain(author(4, 5))
      expect(rewritten).toContain(ai(1, 2))
      expect(plotOutlineNextChapter({ synopsis: rewritten, totalChapters: 24, writingLanguage: 'zh-CN' })).toBe(6)
      expect(outlineProgress(rewritten, null, 'zh-CN', 24)).toEqual({ kind: 'partial', coveredTo: 5, total: 24 })
    })

    it.each(cases)('%s，%s：重写前面几章后旧说明不留在正文里，末尾只有一条说明，仍能从第 6 章续写', (language, _shape, synopsis) => {
      const { ai, author, note, title, expected } = book(language)
      const source = expected(synopsis)
      expect(plotOutlineConfirmedPrefix(source, { from: 4, to: 4 })).toBe(ai(1, 2, 3))
      for (const [range, body, saved] of [
        [{ from: 3, to: 3 }, ai(3), `${title}\n\n${ai(1, 2, 3)}\n\n${author(4, 5)}\n\n${note(5)}`],
        [{ from: 4, to: 4 }, ai(4), `${title}\n\n${ai(1, 2, 3, 4)}\n\n${author(5)}\n\n${note(5)}`],
        [{ from: 5, to: 5 }, ai(5), `${title}\n\n${ai(1, 2, 3)}\n\n${author(4)}\n\n${ai(5)}\n\n${note(5)}`],
      ] as const) {
        const rewritten = renderPlotOutlineRange(body, range, source)
        expect(rewritten).toBe(saved)
        expect(plotOutlineNextChapter({ synopsis: rewritten, totalChapters: 24, writingLanguage: language })).toBe(6)
      }
    })

    it('作者紧贴着说明下一行手写章节：去掉旧说明后上一章与手写章之间仍隔一个空行', () => {
      const { ai, author, note, title, generated, expected } = book('zh-CN')
      const source = expected(`${generated}\n${author(4, 5)}`)
      expect(renderPlotOutlineRange(ai(6), { from: 6, to: 6 }, source)).toBe(`${title}\n\n${ai(1, 2, 3)}\n\n${author(4, 5)}\n\n${ai(6)}\n\n${note(6)}`)
    })

    describe('说明形态全集：每条说明都逐字是应用写的原文、全书章数对、不超过已有最后一章、下一行是章节标题或说明或文末，才放行续写', () => {
      const s = book('zh-CN')
      const total30 = (n: number) => s.note(n).replace('全书 24 章', '全书 30 章')
      const fenced = (line: string) => `\`\`\`\n${line}\n\`\`\``
      const edited = '> 本大纲已覆盖至第 9 章（全书 24 章）。'
      const ok = 6, invalid = 1
      it.each([
        ['末尾一条当前说明', [s.author(4, 5), s.note(5)], ok],
        ['过期说明在手写章之前', [s.note(3), s.author(4, 5)], ok],
        ['过期说明在末尾', [s.author(4, 5), s.note(3)], ok],
        ['中间过期说明 + 末尾当前说明', [s.note(3), s.author(4, 5), s.note(5)], ok],
        ['代码块里抄了多写章数的说明 + 末尾当前说明', [s.author(4, 5), fenced(s.note(9)), s.note(5)], invalid],
        ['代码块里抄了过期说明 + 末尾当前说明', [s.author(4, 5), fenced(s.note(3)), s.note(5)], invalid],
        ['中间多写章数的说明 + 末尾当前说明', [s.note(9), s.author(4, 5), s.note(5)], invalid],
        ['末尾多写章数的说明', [s.author(4, 5), s.note(9)], invalid],
        ['过期说明 + 多写章数的说明', [s.note(3), s.author(4, 5), s.note(9)], invalid],
        ['末尾说明全书章数不同', [s.author(4, 5), total30(5)], invalid],
        ['过期说明 + 全书章数不同的过期说明', [s.note(3), s.author(4, 5), total30(3)], invalid],
        ['中间全书章数不同的说明 + 末尾当前说明', [total30(3), s.author(4, 5), s.note(5)], invalid],
        ['中间当前说明 + 末尾全书章数不同的说明', [s.note(5), s.author(4, 5), total30(5)], invalid],
        ['四个反引号的代码块里含 ``` 行和多写章数的说明 + 末尾当前说明', [s.author(4, 5), `\`\`\`\`\n\`\`\`\n${s.note(9)}\n\`\`\`\``, s.note(5)], invalid],
        ['~~~ 代码块里含 ``` 行和过期说明 + 末尾过期说明', [s.author(4, 5), `~~~\n\`\`\`\n${s.note(3)}\n~~~`, s.note(3)], invalid],
        ['过期说明之后新算进来的章只有标题没有内容', [s.note(3), s.author(4), '## 第5章：作者5'], invalid],
        ['过期说明之后新算进来的章只有标题、下一行就是说明', [s.author(4), '## 第5章：作者5', s.note(3)], invalid],
        ['末尾过期说明之后跟一段正文、没有新章', [s.author(4, 5), s.note(3), '作者补的一段。'], invalid],
        ['中间过期说明之后跟一段正文再接手写章', [s.note(3), '作者补的一段。', s.author(4, 5)], invalid],
        ['两条过期说明相邻、之后接手写章', [s.note(2), s.note(3), s.author(4, 5)], ok],
        ['中间过期说明之后跟一段正文再接手写章 + 末尾当前说明', [s.note(3), '作者补的一段。', s.author(4, 5), s.note(5)], invalid],
        ['中间重复的当前说明 + 末尾当前说明', [s.note(5), s.author(4, 5), s.note(5)], invalid],
        ['过期说明 + 手写章之后有未闭合的代码块', [s.note(3), s.author(4, 5), '```\n未闭合的代码块'], invalid],
        ['手写章里有未闭合的代码块 + 末尾当前说明', [s.author(4, 5), '```\n章内未闭合的代码块', s.note(5)], ok],
        ['过期说明 + 手写章 + 未闭合的四反引号代码块里末尾抄了过期说明', [s.note(3), s.author(4, 5), `\`\`\`\`\n\`\`\`\n${s.note(3)}`], invalid],
        ['过期说明 + 手写章里有闭合的代码块', [s.note(3), s.author(4, 5), '```\n章内代码\n```'], invalid],
        ['过期说明 + 手写章 + 末尾改过的说明', [s.note(3), s.author(4, 5), edited], invalid],
        ['手写章 + 中间改过的说明 + 末尾过期说明', [s.author(4, 5), edited, s.note(3)], invalid],
        ['改过的中间说明 + 过期说明 + 手写章', [edited, s.note(3), s.author(4, 5)], invalid],
        ['中间说明行尾多了空格 + 手写章', [`${s.note(3)} `, s.author(4, 5)], invalid],
        ['过期说明 + 手写章 + 末尾当前说明行尾多了空格', [s.note(3), s.author(4, 5), `${s.note(5)} `], invalid],
      ] as const)('%s', (_, tail, next) => {
        const synopsis = [`${s.title}\n\n${s.ai(1, 2, 3)}`, ...tail].join('\n\n')
        const source = s.expected(synopsis)
        expect(plotOutlineNextChapter(source)).toBe(next)
        if (next === invalid) {
          expect(outlineProgress(synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
          expect(plotOutlineRangeEffect(source, { from: 6, to: 6 }).kind).toBe('invalid')
          expect(renderPlotOutlineRange(s.ai(2), { from: 2, to: 2 }, source)).toBe(synopsis)
          const cleaned = s.expected(synopsis.split('\n').filter(line => !/^>.*本大纲已覆盖至第/u.test(line)).join('\n'))
          const last = plotOutlineLastChapter(cleaned.synopsis)!
          expect(plotOutlineRangeEffect(cleaned, { from: last, to: last + 1 }).kind).toBe('overwrite')
          const resumed = renderPlotOutlineRange(s.ai(last, last + 1), { from: last, to: last + 1 }, cleaned)
          expect(outlineProgress(resumed, null, 'zh-CN', 24)).toEqual({ kind: 'partial', coveredTo: last + 1, total: 24 })
          return
        }
        expect(outlineProgress(synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'partial', coveredTo: 5, total: 24 })
        const saved = renderPlotOutlineRange(s.ai(6), { from: 6, to: 6 }, source)
        expect(saved).toContain(s.author(4, 5))
        for (const block of tail.filter(part => /^(?:```|~~~)/u.test(part))) expect(saved).toContain(block)
        expect(saved.endsWith(`${s.ai(6)}\n\n${s.note(6)}`)).toBe(true)
        const outsideBlocks = tail.filter(part => /^(?:```|~~~)/u.test(part)).reduce((text, block) => text.replace(block, ''), saved)
        expect(outsideBlocks.split('\n').filter(line => line === s.note(6) || line === s.note(5) || line === s.note(3))).toEqual([s.note(6)])
        expect(plotOutlineNextChapter({ synopsis: saved, totalChapters: 24, writingLanguage: 'zh-CN' })).toBe(7)
      })
    })

    it('写满全书、代码块里有章节标题时不整理说明，旧说明仍让大纲显示不可续写', () => {
      const { ai, author, note, title } = book('zh-CN')
      const all = Array.from({ length: 21 }, (_, index) => index + 4)
      const synopsis = `${title}\n\n${ai(1, 2, 3)}\n\n${note(3)}\n\n${author(...all)}\n\n\`\`\`\n## 第2章：抄的\n\`\`\``
      expect(outlineProgress(synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
    })

    it.each([
      ['写满全书', Array.from({ length: 24 }, (_, index) => index + 1)],
      ['只写了前 5 章', [1, 2, 3, 4, 5]],
    ])('%s、没有说明、末尾有未闭合的代码块时，大纲仍算写完', (_, chapters) => {
      const { author, title } = book('zh-CN')
      expect(outlineProgress(`${title}\n\n${author(...chapters)}\n\n\`\`\`\n未闭合的代码块`, null, 'zh-CN', 24)).toEqual({ kind: 'complete' })
    })

    it.each([
      ['行尾多了空格', (line: string) => `${line} `],
      ['同行接着写了字', (line: string) => `${line}作者补的话`],
      ['标点被改过', (line: string) => line.replace('，', ',')],
    ])('只写到第 3 章、说明%s时，大纲仍显示不可续写', (_, edit) => {
      const { ai, note, title } = book('zh-CN')
      expect(outlineProgress(`${title}\n\n${ai(1, 2, 3)}\n\n${edit(note(3))}`, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
    })

    it('章号断开（缺第 4 章）被拒时：删掉说明行、补上第 4 章，再从最后一章起生成后能接着写', () => {
      const { ai, author, note, title, expected } = book('zh-CN')
      const cleaned = expected(`${title}\n\n${ai(1, 2, 3)}\n\n${note(3)}\n\n${author(5)}`.split('\n').filter(line => !line.startsWith('>')).join('\n'))
      expect(plotOutlineRangeEffect(cleaned, { from: 5, to: 6 }).kind).toBe('invalid')
      const filled = expected(renderPlotOutlineRange(ai(4), { from: 4, to: 4 }, cleaned))
      const resumed = renderPlotOutlineRange(ai(5, 6), { from: 5, to: 6 }, filled)
      expect(outlineProgress(resumed, null, 'zh-CN', 24)).toEqual({ kind: 'partial', coveredTo: 6, total: 24 })
    })

    it('大纲带「本大纲未完成」标记时：删掉以「>」开头的说明行、从最后一章起生成后能接着写', () => {
      const { ai, title, expected } = book('zh-CN')
      const marked = `${title}\n\n${ai(1, 2, 3)}\n\n> ⚠️ **本大纲未完成**：生成被输出长度中断，以上为已自动保存的已完成部分。`
      expect(outlineProgress(marked, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
      const cleaned = expected(marked.split('\n').filter(line => !line.startsWith('>')).join('\n'))
      const resumed = renderPlotOutlineRange(ai(3, 4), { from: 3, to: 4 }, cleaned)
      expect(outlineProgress(resumed, null, 'zh-CN', 24)).toEqual({ kind: 'partial', coveredTo: 4, total: 24 })
    })

    it('写满全书、代码块里抄了一条说明时，按 master 仍显示不可续写，代码块逐字保留', () => {
      const { ai, author, note, title, expected } = book('zh-CN')
      const all = Array.from({ length: 21 }, (_, index) => index + 4)
      const synopsis = `${title}\n\n${ai(1, 2, 3)}\n\n${author(...all)}\n\n\`\`\`\n${note(3)}\n\`\`\``
      expect(outlineProgress(synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
      expect(renderPlotOutlineRange(ai(2), { from: 2, to: 2 }, expected(synopsis))).toBe(synopsis)
    })

    it('作者手写到全书最后一章后重写前面一章：旧说明去掉、不补新说明，大纲算写完', () => {
      const { ai, author, note, title, expected } = book('zh-CN')
      const all = Array.from({ length: 21 }, (_, index) => index + 4)
      const source = expected(`${title}\n\n${ai(1, 2, 3)}\n\n${note(3)}\n\n${author(...all)}`)
      expect(outlineProgress(source.synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'complete' })
      const saved = renderPlotOutlineRange(ai(2), { from: 2, to: 2 }, source)
      expect(saved).toBe(`${title}\n\n${ai(1, 2, 3)}\n\n${author(...all)}`)
      expect(outlineProgress(saved, null, 'zh-CN', 24)).toEqual({ kind: 'complete' })
    })

    it('章号断开（缺第 4 章）时重写前面一章：不整理说明，不会写成已覆盖到第 5 章', () => {
      const { ai, author, note, title, expected } = book('zh-CN')
      const source = expected(`${title}\n\n${ai(1, 2, 3)}\n\n${note(3)}\n\n${author(5)}`)
      const saved = renderPlotOutlineRange(ai(1), { from: 1, to: 1 }, source)
      expect(saved).toBe(source.synopsis)
      expect(saved).not.toContain(note(5))
    })

    it('大纲用 CRLF 换行：照样从第 6 章续写，手写章保留，存下的大纲统一成 LF', () => {
      const { ai, author, note, title, expected } = book('zh-CN')
      const source = expected(shapes('zh-CN')['手写章接在分批说明之后'].replaceAll('\n', '\r\n'))
      expect(plotOutlineNextChapter(source)).toBe(6)
      expect(renderPlotOutlineRange(ai(6), { from: 6, to: 6 }, source)).toBe(`${title}\n\n${ai(1, 2, 3)}\n\n${author(4, 5)}\n\n${ai(6)}\n\n${note(6)}`)
    })

    it.each(['```', '~~~'])('手写章的 %s 代码块里抄了一份说明原文：按 master 拒绝续写，任何一行都不删', fence => {
      const { ai, author, note, generated, expected } = book('zh-CN')
      const quoted = `## 第5章：作者5\n作者抄下界面提示：\n\n${fence}\n${note(3)}\n${fence}`
      const source = expected(`${generated}\n\n${author(4)}\n\n${quoted}`)
      expect(plotOutlineNextChapter(source)).toBe(1)
      expect(outlineProgress(source.synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
      expect(renderPlotOutlineRange(ai(2), { from: 2, to: 2 }, source)).toBe(source.synopsis)
    })

    it('旧说明之外还有一条写着更多章或别的全书章数的说明：不作废任何说明，仍判对不上', () => {
      const { generated, author, note } = book('zh-CN')
      for (const odd of [note(9), note(3).replace('全书 24 章', '全书 30 章')]) {
        const synopsis = `${generated}\n\n${author(4, 5)}\n\n${odd}`
        expect(plotOutlineNextChapter({ synopsis, totalChapters: 24, writingLanguage: 'zh-CN' })).toBe(1)
        expect(outlineProgress(synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
      }
    })

    it.each([
      ['作者删掉了说明覆盖到的第 2–3 章', (s: ReturnType<typeof book>) => `${s.title}\n\n${s.ai(1)}\n\n${s.note(3)}`],
      ['作者删掉第 3 章又手写第 4 章（章号断开）', (s: ReturnType<typeof book>) => `${s.title}\n\n${s.ai(1, 2)}\n\n${s.author(4)}\n\n${s.note(3)}`],
      ['说明写的全书章数与当前设置不同', (s: ReturnType<typeof book>) => `${s.generated}\n\n${s.author(4, 5)}`.replace('全书 24 章', '全书 30 章')],
      ['说明之后只补了一句话、没有新章', (s: ReturnType<typeof book>) => `${s.generated}\n\n作者补的一句。`],
    ])('正文真的和说明对不上（%s）：仍判对不上，续写不放行', (_, build) => {
      const synopsis = build(book('zh-CN'))
      const source = { synopsis, totalChapters: 24, writingLanguage: 'zh-CN' as const }
      expect(plotOutlineNextChapter(source)).toBe(1)
      expect(outlineProgress(synopsis, null, 'zh-CN', 24)).toEqual({ kind: 'unresumable' })
      const last = plotOutlineLastChapter(synopsis)!
      expect(plotOutlineRangeEffect(source, { from: last + 1, to: last + 1 }).kind).toBe('invalid')
    })
  })
})
