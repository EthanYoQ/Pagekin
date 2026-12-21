import { writingLanguageText, type WritingLanguage } from './writing-language'

export const EXPRESSION_CONSTRAINT_PREFIX = 'expression_constraint_'

export const BUILTIN_EXPRESSION_CONSTRAINT_KEYS: readonly string[] = Object.freeze([
  'expression_constraint_mechanical_repetition',
  'expression_constraint_expository_dialogue',
  'expression_constraint_formulaic_ending',
  'expression_constraint_empty_summary',
  'expression_constraint_modifier_stacking',
  'expression_constraint_static_filler',
  'expression_constraint_over_explanation',
  'expression_constraint_direct_emotion',
])

export const EXPRESSION_CONSTRAINT_PROMPT_KEYS: readonly string[] = Object.freeze([
  'first_chapter_draft',
  'next_chapter_draft',
  'refine_chapter',
  'refine_from_review',
  'edit_selected_text',
])

const EXPRESSION_CONSTRAINT_PROMPT_KEY_SET = new Set(EXPRESSION_CONSTRAINT_PROMPT_KEYS)

export function isExpressionConstraintKey(key: string): boolean {
  return key.startsWith(EXPRESSION_CONSTRAINT_PREFIX)
}

export function supportsExpressionConstraints(templateKey: string): boolean {
  return EXPRESSION_CONSTRAINT_PROMPT_KEY_SET.has(templateKey)
}

export function expressionConstraintBlockMarkers(language: WritingLanguage): { heading: string; priority: string } {
  return {
    heading: writingLanguageText(language, '【表达约束】', '[Expression Constraints]'),
    priority: writingLanguageText(
      language,
      '约束只管理创作表达；作者事实、当前任务、作者明确指导、隐藏输出 schema、工具协议和数据安全规则优先。',
      'These constraints govern creative expression only; author facts, the current task, explicit author guidance, hidden output schemas, tool protocols, and data-safety rules take priority.',
    ),
  }
}

export function renderExpressionConstraintBlock(
  contents: readonly string[],
  language: WritingLanguage,
): string {
  const entries = contents.map(content => content.trim()).filter(Boolean)
  if (entries.length === 0) return ''
  const { heading, priority } = expressionConstraintBlockMarkers(language)
  return [heading, ...entries, priority].join('\n')
}
