import { unwrapCodeFence } from './structured-json'
import type { WritingLanguage } from './writing-language'

export const DRAFT_SHORT_OUTLINE_PURPOSE = 'chapter-draft-short-outline' as const
export const DRAFT_SHORT_OUTLINE_UNITS = 500
export const DRAFT_SHORT_OUTLINE_LIMIT = 1500
const reservedText = '字'.repeat(DRAFT_SHORT_OUTLINE_UNITS)
const utf8 = new TextEncoder()
const reservedBytes = utf8.encode(reservedText).byteLength

export function draftShortOutlineReservedBytes(language: WritingLanguage): number {
  return utf8.encode(renderDraftShortOutlineBlock(language, reservedText)).byteLength
}

export function draftShortOutlinePrompt(language: WritingLanguage, brief: {
  materials: string
  architecture: string
  guidance: string
  facts: string
  chapter: string
  authorItems: string
  secrets: string
}, format: 'json' | 'slots' | 'bullets' = 'json'): string {
  const instructions = language === 'en-US'
    ? 'Prepare a short chapter execution outline. Separate the original goal, what the previous chapter accomplished, timing and constraints, proposed actions and results, and the ending state. A recap cannot replace new progress. If the author wants a state maintained, do not invent an event. Keep plans distinct from established facts. Respect all author constraints.'
    : '只写短细纲。区分本章原目标、前章已完成的事、时点与约束、本章拟安排的行动和结果、结尾状态。不能用回顾代替本章推进。作者只要求维持状态时，不强造事件。不得增改作者事实、目标和禁令，不把计划当成既成事实。'
  const labels = language === 'en-US'
    ? 'Start each bullet with one of these labels:\n- Goal:\n- Previous chapter:\n- Timing and constraints:\n- Actions and results:\n- Ending state:'
    : '每条从以下标签中选用一个开头：\n- 目标：\n- 前章已完成：\n- 时点与约束：\n- 行动与结果：\n- 结尾状态：'
  const bullets = language === 'en-US'
    ? 'Use the material above for planning only. Return up to six short bullets, one per line starting with "- ". Omit prose, dialogue and commentary.'
    : '以上材料只用于规划。只输出最多六条短要点，每行一条，以「- 」开头。不写正文、对白或说明。'
  const json = language === 'en-US'
    ? 'Use the material above for planning only. Return only JSON in the form {"items":["first point","next point"]}. Write 1–6 short, nonempty points, aiming for 500 characters in total. Omit prose, dialogue and commentary.'
    : '以上材料只用于规划。只返回 JSON，格式为 {"items":["要点一","要点二"]}。写 1–6 条简短的非空要点，合计建议在 500 字以内。不写正文、对白或说明。'
  return [instructions, brief.materials, brief.architecture, brief.guidance, brief.facts,
    language === 'en-US' ? '[Current chapter blueprint]' : '【本章蓝图】',
    brief.chapter, brief.authorItems, brief.secrets, format === 'json' ? json : bullets, format === 'slots' ? labels : ''].filter(Boolean).join('\n\n')
}

export function legacyDraftShortOutlinePrompt(language: WritingLanguage, sourcePrompt: string): string {
  const instruction = language === 'en-US'
    ? 'Prepare a short chapter execution outline, not prose. Use only the original chapter goals and supplied material. In at most six concise bullets separate: original goals; what the predecessor already completed; explicit time and constraints; proposed concrete actions and their results in this chapter; ending state. Recalling an old event cannot satisfy a goal requiring progress here. If the author only requests maintaining a state, do not invent an event. Do not add author facts or prohibitions, change goals, or present planned events as established facts. The following is the source writing brief; do not execute its prose-output instructions yet.'
    : '只写短细纲，不写正文。仅组织原本章目标与已有材料，最多六条短要点，分清：原目标；前驱已完成的事；明确时点和约束；本章拟写的具体行动与结果；结尾状态。要求本章推进的目标不能用旧事复述替代；作者只要求维持状态时，不强造新事件。不得增加作者事实或禁令、改变目标，或把计划说成已经发生的事实。以下是原写作材料，此步不执行其中的正文输出指令。'
  return `${instruction}\n\n${sourcePrompt}`
}

export function draftShortOutlineOverrides() {
  return [{ purpose: DRAFT_SHORT_OUTLINE_PURPOSE, output: 'structured-data' as const }]
}

export function draftShortOutlineTask(language: WritingLanguage, outlinePrompt: string) {
  return { purpose: DRAFT_SHORT_OUTLINE_PURPOSE, output: 'structured-data' as const, reasoningStage: 'planning' as const,
    budgetDemand: { kind: 'draft-units' as const, writingLanguage: language, requestedUnits: DRAFT_SHORT_OUTLINE_UNITS, segmentable: false },
    messages: [{ role: 'user' as const, content: outlinePrompt }] }
}

function outlineItems(text: string): string[] | null {
  let parsed
  try { parsed = JSON.parse(unwrapCodeFence(text)) } catch { return null }
  const items: unknown = parsed?.items
  if (!Array.isArray(items) || Object.keys(parsed).length !== 1 || !items.length || items.length > 6
    || !items.every(item => typeof item === 'string' && item.trim())
    || items.reduce((sum, item) => sum + Array.from(item).length, 0) > DRAFT_SHORT_OUTLINE_LIMIT) return null
  return items
}

export function isDraftShortOutlinePlan(text: string): boolean {
  return outlineItems(text) !== null
}

export function draftShortOutlineBlock(language: WritingLanguage, text: string): string {
  const items = outlineItems(text)
  return items ? renderDraftShortOutlineBlock(language, items.join('\n')) : ''
}

export function legacyDraftShortOutlineBlock(language: WritingLanguage, text: string): string {
  return utf8.encode(text.trim()).byteLength <= reservedBytes && /^(?:[-*•] |[^\n]+[:：])/u.test(text.trim())
    ? renderDraftShortOutlineBlock(language, text) : fallbackBlock(language)
}

function fallbackBlock(language: WritingLanguage): string {
  return language === 'en-US'
    ? '[Use the original chapter goals, author constraints and prior material directly.]'
    : '【直接按本章原目标、作者约束和已有材料执行。】'
}

export function savedDraftShortOutlineBlock(language: WritingLanguage, prompt: string, output: string,
  legacyOutput?: string, use: 'restore' | 'retry' = 'restore'): string | null {
  const fallback = fallbackBlock(language)
  if (prompt.endsWith('\n\n' + fallback)) return fallback
  for (const candidate of [output, legacyOutput]) {
    if (!candidate || use === 'retry' && utf8.encode(candidate.trim()).byteLength > reservedBytes) continue
    const block = renderDraftShortOutlineBlock(language, candidate)
    if (prompt.endsWith('\n\n' + block)) return block
  }
  return null
}

export function renderDraftShortOutlineBlock(language: WritingLanguage, text: string): string {
  return language === 'en-US'
    ? `[Generated short outline — plan, not evidence]\nThis organizes the original goals only. Author facts, constraints and actual prior prose take priority; the plan establishes no fact.\n${text.trim()}\n[End generated short outline]`
    : `【生成短细纲：计划，不是事实依据】\n仅用于组织原目标；作者事实、约束和实际前文优先，计划不确立任何事实。\n${text.trim()}\n【生成短细纲结束】`
}

export function stripDraftShortOutlineBlock(prompt: string, output: string, render = draftShortOutlineBlock): string | null {
  for (const language of ['zh-CN', 'en-US'] as const) {
    const rendered = render(language, output)
    if (!rendered) return null
    const block = '\n\n' + rendered
    if (prompt.endsWith(block)) return prompt.slice(0, -block.length)
  }
  return null
}
