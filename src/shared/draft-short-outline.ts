import type { WritingLanguage } from './writing-language'

export const DRAFT_SHORT_OUTLINE_PURPOSE = 'chapter-draft-short-outline' as const
export const DRAFT_SHORT_OUTLINE_UNITS = 500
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
}): string {
  const instructions = language === 'en-US'
    ? 'Prepare a short chapter execution outline. Separate the original goal, what the previous chapter accomplished, timing and constraints, proposed actions and results, and the ending state. A recap cannot replace new progress. If the author wants a state maintained, do not invent an event. Keep plans distinct from established facts. Respect all author constraints.'
    : '只写短细纲。区分本章原目标、前章已完成的事、时点与约束、本章拟安排的行动和结果、结尾状态。不能用回顾代替本章推进。作者只要求维持状态时，不强造事件。不得增改作者事实、目标和禁令，不把计划当成既成事实。'
  const format = language === 'en-US'
    ? 'Use the material above for planning only. Return up to six short bullets, one per line starting with "- ". Omit prose, dialogue and commentary.'
    : '以上材料只用于规划。只输出最多六条短要点，每行一条，以「- 」开头。不写正文、对白或说明。'
  return [instructions, brief.materials, brief.architecture, brief.guidance, brief.facts,
    language === 'en-US' ? '[Current chapter blueprint]' : '【本章蓝图】',
    brief.chapter, brief.authorItems, brief.secrets, format].filter(Boolean).join('\n\n')
}

export function legacyDraftShortOutlinePrompt(language: WritingLanguage, sourcePrompt: string): string {
  const instruction = language === 'en-US'
    ? 'Prepare a short chapter execution outline, not prose. Use only the original chapter goals and supplied material. In at most six concise bullets separate: original goals; what the predecessor already completed; explicit time and constraints; proposed concrete actions and their results in this chapter; ending state. Recalling an old event cannot satisfy a goal requiring progress here. If the author only requests maintaining a state, do not invent an event. Do not add author facts or prohibitions, change goals, or present planned events as established facts. The following is the source writing brief; do not execute its prose-output instructions yet.'
    : '只写短细纲，不写正文。仅组织原本章目标与已有材料，最多六条短要点，分清：原目标；前驱已完成的事；明确时点和约束；本章拟写的具体行动与结果；结尾状态。要求本章推进的目标不能用旧事复述替代；作者只要求维持状态时，不强造新事件。不得增加作者事实或禁令、改变目标，或把计划说成已经发生的事实。以下是原写作材料，此步不执行其中的正文输出指令。'
  return `${instruction}\n\n${sourcePrompt}`
}

export function draftShortOutlineTask(language: WritingLanguage, outlinePrompt: string) {
  return { purpose: DRAFT_SHORT_OUTLINE_PURPOSE, output: 'visible-text' as const, reasoningStage: 'planning' as const,
    budgetDemand: { kind: 'draft-units' as const, writingLanguage: language, requestedUnits: DRAFT_SHORT_OUTLINE_UNITS, segmentable: false },
    messages: [{ role: 'user' as const, content: outlinePrompt }] }
}

const chineseLabel = /^(?:第\d+章[:：])?(?:本章原目标|原?目标|前驱|前章已完成(?:的事)?|时点与约束|行动(?:与结果)?|结果|约束|结尾(?:状态)?)[:：]/u
const englishLabel = /^(?:(?:original )?goals?|predecessor|previous chapter|timing and constraints|actions?(?: and results)?|results?|constraints?|ending(?: state)?)[:：]/iu
const listMark = /^(?:[-*]\s+|•\s*|\d+(?:\.(?!\d)|[)、])\s*)/u
const wordApostrophe = /(?<=\p{Script=Latin})['’](?=\p{Script=Latin})/gu
const quotedText = /“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|(?<!\p{Script=Latin})'[^']*'/gu
const initials = /\b[A-Za-z]\.(?:\s*[A-Za-z]\.)+|\b[A-Z]\.(?=\s+\p{Lu})/gu
const abbreviation = /\b(?:Mr|Mrs|Ms|Dr|Prof|Rev|Capt|Col|Gen|St|(?<!\d\s+)Ft|Vol|No|Ex)\.(?=\s+[\p{Lu}\d])|\bvs\.(?=\s+\S)/gu
const citationLink = /^(?:[、，,；;]|和|与|及|或|改成|改为|替换为|and|or|with|vs|versus)$/iu

function sentenceCount(text: string): number {
  return text.replace(/[。！？!?.]+$/u, '').split(/(?:[。！？!?]+|\.+(?=\s)|(?<=\p{Script=Han})\.(?=\p{Script=Han}))\s*/u).length
}

function outlineItemShape(item: string, kind: 'label' | 'list' | 'plain') {
  const marked = kind !== 'plain'
  const removePeriods = (word: string) => word.replaceAll('.', '')
  const text = item.replace(wordApostrophe, '').replace(abbreviation, removePeriods).replace(initials, removePeriods)
  let cursor = 0
  let turns = 0
  let endsInSpeech = false
  for (const match of text.matchAll(quotedText)) {
    const before = text.slice(cursor, match.index).trim()
    const linked = cursor > 0 && citationLink.test(before)
    cursor = match.index + match[0].length
    const after = text.slice(cursor).trimStart()
    const quote = match[0].slice(1, -1).trim()
    const atEnd = /^[。！？!?.]*$/u.test(after)
    const complete = /[。！？!?.，,]$/u.test(quote) || (atEnd && after.length > 0)
    if (sentenceCount(quote) > (complete || !before ? 1 : 2)) return null
    if (!before && atEnd) {
      if (kind === 'label') return 'point'
      return complete ? null : 'speech'
    }
    if (/^[“‘"'「『]/u.test(after)) return null
    const attributed = /[：:]$/u.test(before)
    if (!complete && !(attributed && atEnd)) continue
    if (!before || /[。！？!?.]$/u.test(before)) return null
    if (!linked) turns++
    if (turns > 2) return null
    endsInSpeech = !linked && atEnd
    if (!after || /^[。！？!?.]/u.test(after)) continue
    if (!marked || attributed || /^\p{Lu}/u.test(after)) return null
  }
  if (sentenceCount(text.replace(quotedText, '◇')) > (marked ? 2 : 1)) return null
  return endsInSpeech ? 'speech' : 'point'
}

export function isDraftShortOutlinePlan(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || utf8.encode(trimmed).byteLength > reservedBytes) return false
  const lines = trimmed.split(/[\r\n\v\f\u0085\u2028\u2029]/u).map(line => line.trim()).filter(Boolean)
  if (/^(?:短细纲|本章短细纲|(?:short )?(?:chapter )?outline)[:：]$/iu.test(lines[0]!)) lines.shift()
  if (!lines.length || lines.length > 6) return false
  let previousSpeech = false
  for (const line of lines) {
    const content = line.replace(listMark, '')
    const item = content.replace(chineseLabel, '').replace(englishLabel, '').trim()
    const kind = item !== content ? 'label' : content !== line ? 'list' : 'plain'
    if (!/[\p{L}\p{N}]/u.test(item)) return false
    if (kind === 'plain' && (lines.length !== 1 || !/[。.]$/u.test(item))) return false
    const shape = outlineItemShape(item, kind)
    if (!shape || (previousSpeech && shape === 'speech')) return false
    previousSpeech = shape === 'speech'
  }
  return true
}

export function draftShortOutlineBlock(language: WritingLanguage, text: string): string {
  if (!text.trim()) throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_FAILED')
  if (!isDraftShortOutlinePlan(text)) return language === 'en-US'
    ? '[Use the original chapter goals, author constraints and prior material directly.]'
    : '【直接按本章原目标、作者约束和已有材料执行。】'
  return renderDraftShortOutlineBlock(language, text)
}

export function renderDraftShortOutlineBlock(language: WritingLanguage, text: string): string {
  return language === 'en-US'
    ? `[Generated short outline — plan, not evidence]\nThis organizes the original goals only. Author facts, constraints and actual prior prose take priority; the plan establishes no fact.\n${text.trim()}\n[End generated short outline]`
    : `【生成短细纲：计划，不是事实依据】\n仅用于组织原目标；作者事实、约束和实际前文优先，计划不确立任何事实。\n${text.trim()}\n【生成短细纲结束】`
}

export function stripDraftShortOutlineBlock(prompt: string, output: string): string | null {
  for (const language of ['zh-CN', 'en-US'] as const) {
    const block = `\n\n${draftShortOutlineBlock(language, output)}`
    if (prompt.endsWith(block)) return prompt.slice(0, -block.length)
  }
  return null
}
