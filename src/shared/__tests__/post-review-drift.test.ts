import { describe, expect, it } from 'vitest'
import {
  assessPostReviewDrift,
  formatPostReviewRefinePrompt,
  locateUniqueSurvivingQuote,
  type PostReviewCheckItem,
} from '../post-review-drift'

const DRAFT_A = [
  '雨从傍晚开始就没有停过。',
  '守塔人摇头：“没有。钥匙一直在你父亲那里。”',
  '他第三次展开信纸。',
  '他想起母亲说过，这座车站在三十年前就该拆了。',
].join('\n\n')

const ITEMS: PostReviewCheckItem[] = [
  {
    id: 'ai-1',
    category: '前后矛盾',
    severity: 'error',
    description: '第 2 章写明母亲在他出生前离开。',
    quote: '他想起母亲说过，这座车站在三十年前就该拆了。',
    decision: 'apply',
    origin: 'ai',
  },
  {
    id: 'ai-2',
    category: '对话语气',
    severity: 'warning',
    description: '守塔人语气可以更克制。',
    quote: '守塔人摇头："没有。钥匙一直在你父亲那里。"',
    decision: 'apply',
    origin: 'ai',
  },
  {
    id: 'ai-3',
    category: '节奏',
    severity: 'warning',
    description: '整体推进略慢。',
    decision: 'apply',
    origin: 'ai',
  },
  {
    id: 'ai-4',
    category: '设定预检',
    severity: 'warning',
    description: '前文已写守塔人腿伤。',
    quote: '前章原文：守塔人左腿有旧伤。',
    stableFactKey: 'char:keeper:leg',
    decision: 'apply',
    origin: 'ai',
  },
  {
    id: 'ai-5',
    category: '措辞',
    severity: 'pass',
    description: '雨景自然。',
    quote: '他想起母亲说过，这座车站在三十年前就该拆了。',
    decision: 'ignore',
    origin: 'ai',
  },
]

describe('post-review-drift 纯判定与修稿指令生成', () => {
  it('B === A 时不漂移，所有条目保持 surviving', () => {
    const result = assessPostReviewDrift(DRAFT_A, DRAFT_A, ITEMS)
    expect(result.drifted).toBe(false)
    expect(result.survivingApplied.map(entry => entry.item.id)).toEqual(['ai-1', 'ai-2', 'ai-3', 'ai-4'])
    expect(result.invalidatedApplied).toEqual([])
    expect(result.survivingActionableCount).toBe(4)
    expect(result.invalidatedActionableCount).toBe(0)
  })

  it('B !== A 时精确区分存活引文、宽松匹配引文、无引文全局项、预检项与原文已改动项', () => {
    const draftB = DRAFT_A.replace(
      '他想起母亲说过，这座车站在三十年前就该拆了。',
      '他望着站牌上滑落的雨水，忽然觉得这座老站比记忆里更窄。',
    )
    const result = assessPostReviewDrift(DRAFT_A, draftB, ITEMS)
    expect(result.drifted).toBe(true)
    expect(result.byId.get('ai-1')?.status).toBe('invalidated')
    expect(result.byId.get('ai-2')?.status).toBe('surviving')
    expect(result.byId.get('ai-2')?.anchoredQuote).toBe('守塔人摇头：“没有。钥匙一直在你父亲那里。”')
    expect(result.byId.get('ai-3')?.status).toBe('surviving')
    expect(result.byId.get('ai-4')?.status).toBe('surviving')
    expect(result.byId.get('ai-5')?.status).toBe('surviving')
    expect(result.survivingApplied.map(entry => entry.item.id)).toEqual(['ai-2', 'ai-3', 'ai-4'])
    expect(result.invalidatedApplied.map(entry => entry.item.id)).toEqual(['ai-1'])
    expect(result.survivingActionableCount).toBe(3)
    expect(result.invalidatedActionableCount).toBe(1)
  })

  it('重复出现导致无法唯一定位的引文以及多行引文缺一行均判为失效', () => {
    const duplicated = `${DRAFT_A}\n\n他第三次展开信纸。`
    expect(locateUniqueSurvivingQuote(duplicated, '他第三次展开信纸。')).toBeNull()
    expect(locateUniqueSurvivingQuote(DRAFT_A, '雨从傍晚开始就没有停过。\n他第三次展开信纸。')).toBe(
      '雨从傍晚开始就没有停过。\n他第三次展开信纸。',
    )
    expect(locateUniqueSurvivingQuote(DRAFT_A, '雨从傍晚开始就没有停过。\n不存在的一句。')).toBeNull()
  })

  it('formatPostReviewRefinePrompt 仅输出存活意见、锚定引文与作者指导（中英双语）', () => {
    const draftB = DRAFT_A.replace(
      '他想起母亲说过，这座车站在三十年前就该拆了。',
      '他望着站牌上滑落的雨水。',
    )
    const result = assessPostReviewDrift(DRAFT_A, draftB, ITEMS)
    const zh = formatPostReviewRefinePrompt({
      survivingItems: result.survivingApplied,
      authorGuidance: '保留刚才润色的结尾句。',
      writingLanguage: 'zh-CN',
    })
    expect(zh).toContain('守塔人语气可以更克制。')
    expect(zh).toContain('守塔人摇头：“没有。钥匙一直在你父亲那里。”')
    expect(zh).toContain('整体推进略慢。')
    expect(zh).toContain('保留刚才润色的结尾句。')
    expect(zh).not.toContain('第 2 章写明母亲在他出生前离开。')

    const en = formatPostReviewRefinePrompt({
      survivingItems: result.survivingApplied,
      authorGuidance: 'Keep the polished ending.',
      writingLanguage: 'en-US',
    })
    expect(en).toContain('[Post-review edit constraint]')
    expect(en).toContain('Keep the polished ending.')
    expect(en).not.toContain('第 2 章写明母亲在他出生前离开。')
  })
})
