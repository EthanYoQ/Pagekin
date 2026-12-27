import { describe, expect, it } from 'vitest'

import { checkStyleProperNounLeaks } from '../style-leak-check'

describe('checkStyleProperNounLeaks', () => {
  it('flags reference book titles, chapter titles, character names, and sample proper nouns with zero LLM calls', () => {
    const sample = [
      '夜雨敲打着青云宗的山门。顾沉舟收起长剑，转身看向黑雾城方向的火光。',
      '顾沉舟低声道：“太虚剑法不可轻传，莫要再提《苍穹纪》里的旧事。”',
      'Meanwhile Elena Vance stepped past the gates of Valenport while Elena Vance watched the harbor.',
    ]
    const leakedStyle = [
      '风格档案：',
      '- 节奏与结构：像诡秘之主那样在章末留钩子，血月祭坛式的反转密集。',
      '- 句式与场景：多用顾沉舟冷笑式的短句收束，融入青云宗与太虚剑法描写。',
      '- 对话与情绪：可参照 Elena Vance 在 Valenport 的冷峻对白。',
    ].join('\n')

    const report = checkStyleProperNounLeaks(leakedStyle, {
      sourceTitle: '《诡秘之主》.txt',
      chapterTitles: ['第3章 血月祭坛', '序章'],
      characterNames: ['顾沉舟'],
      sampleTexts: sample,
    })

    const terms = report.findings.map(item => item.term)
    expect(terms).toContain('诡秘之主')
    expect(terms).toContain('顾沉舟')
    expect(terms).toContain('血月祭坛')
    expect(terms).toContain('青云宗')
    expect(terms).toContain('太虚剑法')
    expect(terms).toContain('Elena Vance')
    expect(terms).toContain('Valenport')
    expect(report.findings.find(item => item.term === '诡秘之主')?.reason).toBe('source-title')
    expect(report.findings.find(item => item.term === '顾沉舟')?.reason).toBe('character-name')
    expect(report.findings.find(item => item.term === '血月祭坛')?.reason).toBe('chapter-title')
  })

  it('produces zero false positives on clean transferable style prose', () => {
    const sample = [
      '林清玄推开木门，外头正落着细雨。林清玄没有回头，只把铁牌放在案上。',
      '青云宗的钟声在远处响起，众人沉默不语。',
      'Elena Vance checked her pocket watch and walked out into the fog. Elena Vance said nothing.',
    ]
    const cleanZhStyle = [
      '风格档案：',
      '- 节奏与结构：开篇直接切入具体动作，章末以信息差或未竟悬念收束。',
      '- 句式与场景：短句为主，动作与环境白描交替推进，少用抽象形容词堆砌。',
      '- 对话与情绪：对白简短带潜台词，情绪克制冷峻，不直接替人物点破心理。',
      '- 叙述声线：第三人称紧贴主角视线，内心独白点到即止。',
      '',
      '仿写指南：',
      '- 可选有效技法：每段尽量落在一个可看见的动作或物件细节上。',
    ].join('\n')
    const cleanEnStyle = [
      'Style Profile:',
      '- Pacing & Structure: Open in motion and close scenes on an unresolved beat.',
      '- Dialogue & Voice: Keep lines sparse, dry, and restrained with minimal tags.',
    ].join('\n')

    expect(checkStyleProperNounLeaks(cleanZhStyle, {
      sourceTitle: '参考书.txt',
      chapterTitles: ['第一章 细雨入城', '序章'],
      characterNames: ['林清玄'],
      sampleTexts: sample,
    }).findings).toEqual([])

    expect(checkStyleProperNounLeaks(cleanEnStyle, {
      sourceTitle: 'sample.txt',
      chapterTitles: ['Chapter 1 Fog Over Valenport'],
      characterNames: ['Elena Vance'],
      sampleTexts: sample,
    }).findings).toEqual([])
  })

  it('catches 2-char Chinese names before action verbs without a character roster and 1+2 proper nouns like 夏王朝 / 炎帝国', () => {
    const sample = [
      '张三说。张三说。沈砚推开铁门。沈砚没有说话。',
      '夏王朝的铁骑在北境集结，炎帝国的哨塔燃起烽烟。',
      '简单地说，明显看得出环境冷静克制，通过细节推进。',
    ]
    const leakedStyle = '多用张三的对白与沈砚式动作收束，营造夏王朝与炎帝国的史诗压迫感。'
    const report = checkStyleProperNounLeaks(leakedStyle, {
      sampleTexts: sample,
    })
    const terms = report.findings.map(item => item.term)
    expect(terms).toContain('张三')
    expect(terms).not.toContain('张三说')
    expect(terms).toContain('沈砚')
    expect(terms).toContain('夏王朝')
    expect(terms).toContain('炎帝国')

    const cleanStyle = '句式简单直接，节奏冷静克制，通过动作细节推进，后续章末留钩子，避免明显说教。'
    expect(checkStyleProperNounLeaks(cleanStyle, { sampleTexts: sample }).findings).toEqual([])
    expect(checkStyleProperNounLeaks('用时间跳跃推进情节。', {
      sampleTexts: ['时间来不及了。时间去哪儿了？'],
    }).findings).toEqual([])
  })

  it('excludes ordinary English pronouns from mined proper nouns while preserving explicit short and stopword character names', () => {
    expect(checkStyleProperNounLeaks('She keeps sentences crisp and moves through scenes fast.', {
      sampleTexts: ['She opened the door. She closed the window.'],
    }).findings).toEqual([])

    const joReport = checkStyleProperNounLeaks('Mirror Jo’s dry humor without joyless exposition or major detours.', {
      characterNames: ['Jo'],
    })
    expect(joReport.findings).toEqual([{ term: 'Jo', reason: 'character-name' }])
    expect(checkStyleProperNounLeaks('Avoid joyless exposition and major detours.', {
      characterNames: ['Jo'],
    }).findings).toEqual([])

    const zhangliExplicit = checkStyleProperNounLeaks('多模仿张力的冷峻对白节奏。', {
      characterNames: ['张力'],
    })
    expect(zhangliExplicit.findings).toEqual([{ term: '张力', reason: 'character-name' }])

    const zhangliMined = checkStyleProperNounLeaks('保持场景张力与紧凑节奏。', {
      sampleTexts: ['张力起身推开门。张力没有说话。'],
    })
    expect(zhangliMined.findings).toEqual([])
  })
})
