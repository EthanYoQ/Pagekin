import { describe, expect, it } from 'vitest'

import { BUILTIN_PROMPTS, getBuiltinPromptTemplate, type PromptTemplate } from '../builtin-prompt-templates'
import {
  BUILTIN_EXPRESSION_CONSTRAINT_KEYS,
  EXPRESSION_CONSTRAINT_PREFIX,
  EXPRESSION_CONSTRAINT_PROMPT_KEYS,
  isExpressionConstraintKey,
  renderExpressionConstraintBlock,
  supportsExpressionConstraints,
} from '../../shared/expression-constraints'

const ZH_PRIORITY = '约束只管理创作表达；作者事实、当前任务、作者明确指导、隐藏输出 schema、工具协议和数据安全规则优先。'
const EN_PRIORITY = 'These constraints govern creative expression only; author facts, the current task, explicit author guidance, hidden output schemas, tool protocols, and data-safety rules take priority.'

const BUILTIN_NAMES_AND_INSTRUCTIONS = {
  expression_constraint_mechanical_repetition: {
    zhName: '避免机械重复',
    enName: 'Avoid mechanical repetition',
    zh: '避免连续使用相同的句子开头、排比结构、动作或情绪节拍。重复若没有带来新的信息、阻力、选择或感受，应合并或删去；保留服务于人物口吻、节奏和有意强调的重复。',
    en: 'Avoid consecutive sentence openings, parallel structures, gestures, or emotional beats that repeat the same pattern. Compress or remove repetition that adds no new information, pressure, choice, or feeling; preserve repetition that serves voice, rhythm, or deliberate emphasis.',
  },
  expression_constraint_expository_dialogue: {
    zhName: '避免台词解说',
    enName: 'Avoid expository dialogue',
    zh: '不要让角色为了向读者交代信息而复述彼此都知道的设定、经历或人物关系。台词应符合说话者当下的目的、知识边界、词汇习惯和语气，保留潜台词与自然停顿。',
    en: "Do not make characters recite worldbuilding, backstory, or relationships they already share merely to inform the reader. Keep dialogue grounded in each speaker's immediate purpose, knowledge, vocabulary, and voice, with room for subtext and natural pauses.",
  },
  expression_constraint_formulaic_ending: {
    zhName: '避免套路化收束',
    enName: 'Avoid formulaic endings',
    zh: '不要用“这一切才刚刚开始”、命运隐喻、空泛哲理或故作深沉的开放句收束段落和章节。按照当前场景与章节要求的结束状态收束，保留有叙事作用的悬念和作者明确选择的开放结局。',
    en: 'Do not close paragraphs or chapters with formulas such as “this is only the beginning,” destiny metaphors, empty philosophy, or ambiguity used as a substitute for resolution. End at the state required by the scene and chapter, while preserving purposeful suspense and an open ending explicitly chosen by the author.',
  },
  expression_constraint_empty_summary: {
    zhName: '避免空泛总结',
    enName: 'Avoid empty summary',
    zh: '不要用抽象概括、作者判词或主题结论代替正在发生的场景。让人物的动作、对话、选择和可感知细节承担表达，概括只保留场景衔接所必需的部分。',
    en: 'Do not replace an unfolding scene with abstract summary, authorial verdicts, or thematic conclusions. Let action, dialogue, choice, and perceptible detail carry the expression; keep summary only where it is needed to connect scenes.',
  },
  expression_constraint_modifier_stacking: {
    zhName: '避免修饰堆砌',
    enName: 'Avoid stacked modifiers',
    zh: '避免连续堆叠空泛形容词、程度副词和比喻。比喻或修饰没有增加具体感知、人物视角或叙事信息时应删去，也不要改用同样套路化的身体反应来填补。',
    en: 'Avoid clusters of vague adjectives, intensifying adverbs, and similes. Remove figurative language that adds no concrete sensation, viewpoint, or narrative information, and do not replace it with equally formulaic physical reactions.',
  },
  expression_constraint_static_filler: {
    zhName: '避免静态填充',
    enName: 'Avoid static filler',
    zh: '避免连续使用氛围、回忆、内心独白或身体反应填充篇幅，而局面、信息和人物关系没有变化。保留有功能的慢节奏段落，但每一段都应带来动作、信息、选择、压力或后果。',
    en: 'Avoid consecutive passages of atmosphere, recollection, introspection, or physical reaction that fill space without changing the situation, information, or relationships. Preserve purposeful slow passages, but ensure each paragraph contributes action, information, choice, pressure, or consequence.',
  },
  expression_constraint_over_explanation: {
    zhName: '避免过度解释',
    enName: 'Avoid over-explanation',
    zh: '场景已经呈现动作、对话或关系变化后，不要再向读者解释其动机、意义或情绪含义。只补足理解当前行动所必需的信息，为潜台词和读者推断保留空间。',
    en: 'After action, dialogue, or a relationship shift is already clear on the page, do not explain its motive, meaning, or emotional significance again. Supply only information needed to understand the present action, leaving room for subtext and reader inference.',
  },
  expression_constraint_direct_emotion: {
    zhName: '避免情绪直说',
    enName: 'Avoid direct emotion labels',
    zh: '不要反复直接报出情绪名称，或用心跳加速、瞳孔骤缩、呼吸一滞等套路化身体反应代替情绪过程。优先通过符合人物的选择、语言、感知和行动呈现；保留叙述视角确实需要的情绪说明。',
    en: 'Do not repeatedly name emotions or replace emotional development with stock reactions such as a racing heart, shrinking pupils, or a caught breath. Prefer character-specific choices, speech, perception, and action; retain emotional exposition when the narrative viewpoint genuinely requires it.',
  },
} as const

describe('built-in expression constraints', () => {
  it('ships the eight reordered bilingual built-ins enabled by default', () => {
    expect(BUILTIN_EXPRESSION_CONSTRAINT_KEYS).toEqual([
      'expression_constraint_mechanical_repetition',
      'expression_constraint_expository_dialogue',
      'expression_constraint_formulaic_ending',
      'expression_constraint_empty_summary',
      'expression_constraint_modifier_stacking',
      'expression_constraint_static_filler',
      'expression_constraint_over_explanation',
      'expression_constraint_direct_emotion',
    ])
    for (const key of BUILTIN_EXPRESSION_CONSTRAINT_KEYS) {
      const zh = getBuiltinPromptTemplate(key, 'zh-CN')!
      const en = getBuiltinPromptTemplate(key, 'en-US')!
      expect(zh.enabled).toBe(true)
      expect(en.enabled).toBe(true)
      expect(en.name).not.toBe(zh.name)
      expect(en.content).not.toBe(zh.content)
      expect(en.content).not.toMatch(/[\u3400-\u9fff]/u)
    }
  })

  it('uses the exact approved names, instructions, writing languages and empty variables', () => {
    for (const [key, expected] of Object.entries(BUILTIN_NAMES_AND_INSTRUCTIONS)) {
      const zh = getBuiltinPromptTemplate(key, 'zh-CN')!
      const en = getBuiltinPromptTemplate(key, 'en-US')!
      expect(zh.name, key).toBe(expected.zhName)
      expect(en.name, key).toBe(expected.enName)
      expect(zh.content, key).toBe(expected.zh)
      expect(en.content, key).toBe(expected.en)
      expect(zh.writingLanguage, key).toBe('zh-CN')
      expect(en.writingLanguage, key).toBe('en-US')
      expect(zh.variables, key).toEqual({})
      expect(en.variables, key).toEqual({})
    }
  })

  it('renders a bounded block only when enabled content exists', () => {
    expect(renderExpressionConstraintBlock([], 'zh-CN')).toBe('')
    expect(renderExpressionConstraintBlock(['不要空泛总结。'], 'zh-CN'))
      .toContain('【表达约束】\n不要空泛总结。')
    expect(renderExpressionConstraintBlock(['Avoid empty summary.'], 'en-US'))
      .toContain('[Expression Constraints]\nAvoid empty summary.')
  })

  it('states the priority boundary in both languages', () => {
    expect(renderExpressionConstraintBlock(['不要空泛总结。'], 'zh-CN')).toContain(ZH_PRIORITY)
    expect(renderExpressionConstraintBlock(['Avoid empty summary.'], 'en-US')).toContain(EN_PRIORITY)
  })

  it('trims entries, omits empty ones and preserves their order', () => {
    expect(renderExpressionConstraintBlock(['  ', '\n 第一条 \n', '', '第二条'], 'zh-CN'))
      .toBe(`【表达约束】\n第一条\n第二条\n${ZH_PRIORITY}`)
    expect(renderExpressionConstraintBlock(['  '], 'en-US')).toBe('')
  })

  it('accepts only the five prose responsibilities', () => {
    expect(EXPRESSION_CONSTRAINT_PROMPT_KEYS).toEqual([
      'first_chapter_draft',
      'next_chapter_draft',
      'refine_chapter',
      'refine_from_review',
      'edit_selected_text',
    ])
    for (const key of EXPRESSION_CONSTRAINT_PROMPT_KEYS) {
      expect(supportsExpressionConstraints(key), key).toBe(true)
    }
    for (const key of ['consistency_check', 'chapter_blueprint', 'generate_chapter_notes', 'expression_constraint_empty_summary']) {
      expect(supportsExpressionConstraints(key), key).toBe(false)
    }
  })

  it('recognizes the constraint key prefix', () => {
    expect(EXPRESSION_CONSTRAINT_PREFIX).toBe('expression_constraint_')
    expect(isExpressionConstraintKey('expression_constraint_user_123')).toBe(true)
    expect(isExpressionConstraintKey('first_chapter_draft')).toBe(false)
  })

  it('throws for a constraint built-in missing its English overlay', () => {
    const key = 'expression_constraint_test_missing_overlay'
    const testOnly: PromptTemplate = {
      writingLanguage: 'zh-CN',
      key,
      name: '测试约束',
      description: '',
      content: '测试指令',
      variables: {},
      enabled: true,
    }
    BUILTIN_PROMPTS.push(testOnly)
    try {
      expect(getBuiltinPromptTemplate(key, 'zh-CN')).toMatchObject({ key })
      expect(() => getBuiltinPromptTemplate(key, 'en-US'))
        .toThrow(`Missing en-US built-in prompt contract: ${key}`)
    } finally {
      BUILTIN_PROMPTS.splice(BUILTIN_PROMPTS.indexOf(testOnly), 1)
    }
    expect(BUILTIN_PROMPTS.some(template => template.key === key)).toBe(false)
  })
})
