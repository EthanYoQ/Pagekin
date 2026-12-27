import { knownBeforeWriting, latestNodesBefore, type CharacterStateNode, type ContinuityNode } from './character-continuity'
import {
  CHARACTER_KEY_ITEMS_MAX_CHARS,
  extractRecentlyChangedItemNames,
  selectKeyItemsForPrompt,
} from './character-key-items-merge'
import type { CharacterStateTextField } from './character-roster'
import { writingLanguageText, type WritingLanguage } from './writing-language'

const MAX_RELATIONS_PER_CHARACTER = 5
const MAX_CONTENT_CHARS = 80
const STATE_FIELD_PRIORITY: Readonly<Record<CharacterStateTextField, number>> = Object.freeze({
  keyItems: 0,
  powerLevel: 1,
  location: 2,
  physicalState: 3,
  mentalState: 4,
  recentEvents: 5,
})

export const STATE_LABELS: Readonly<Record<CharacterStateTextField, readonly [string, string]>> = Object.freeze({
  location: ['位置', 'location'],
  powerLevel: ['实力', 'power level'],
  physicalState: ['身体状态', 'physical state'],
  mentalState: ['心理状态', 'mental state'],
  keyItems: ['关键物品', 'key items'],
  recentEvents: ['近期经历', 'recent events'],
})

export type CharacterTimelinePromptLines = Record<string, string[]>

interface PromptEntry {
  authored: boolean
  chapter: number
  text: string
  priority: number
  inActiveCast: boolean
}

function clipped(text: string, maxChars = MAX_CONTENT_CHARS): string {
  const chars = [...text.replace(/\s+/gu, ' ').trim()]
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : chars.join('')
}

function promptEntry(
  node: ContinuityNode,
  language: WritingLanguage,
  targetName: string,
  conflict: boolean,
  inActiveCast = false,
  keyItemsOptions?: { mentionTexts?: readonly string[]; recentlyChangedItems?: readonly string[] },
): PromptEntry | null {
  const say = (zhCN: string, enUS: string) => writingLanguageText(language, zhCN, enUS)
  const [zhAspect, enAspect] = node.aspect === 'relation' ? [`与${targetName}的关系`, `relationship with ${targetName}`] : STATE_LABELS[node.aspect]
  const value = node.aspect === 'keyItems'
    ? selectKeyItemsForPrompt(node.value, {
        maxChars: CHARACTER_KEY_ITEMS_MAX_CHARS,
        mentionTexts: keyItemsOptions?.mentionTexts,
        recentlyChangedItems: keyItemsOptions?.recentlyChangedItems,
        language,
      })
    : clipped(node.value, MAX_CONTENT_CHARS)
  const chapter = node.effectiveChapter
  const priority = node.aspect === 'relation' ? 0 : STATE_FIELD_PRIORITY[node.aspect]
  const suffix = conflict
    ? say(`（与${targetName}有多条关系并存，待作者裁定，不要替作者选）`, ` (several relationships with ${targetName} coexist; the author has not decided, do not pick one)`)
    : ''
  switch (node.provenance.kind) {
    case 'author':
    case 'adopted':
      return { authored: true, chapter, priority, inActiveCast, text: `${say(`作者设定（自第${chapter}章起）${zhAspect}：${value}`, `Author-set from chapter ${chapter}: ${enAspect}: ${value}`)}${suffix}` }
    case 'derived': {
      if (!node.quote?.text.trim()) return null
      const quote = clipped(node.quote.text, MAX_CONTENT_CHARS), source = node.provenance.source.chapterNumber
      const text = node.aspect === 'relation'
        ? `${say(`定稿记录·${zhAspect}（第${source}章，原文：${quote}）`, `Finalized record, ${enAspect} (chapter ${source}, exact text: ${quote})`)}${suffix}`
        : `${say(`定稿记录·${zhAspect}（第${source}章）：${value}（原文：${quote}）`, `Finalized record, ${enAspect} (chapter ${source}): ${value} (exact text: ${quote})`)}${suffix}`
      return {
        authored: false,
        chapter: source,
        priority,
        inActiveCast,
        text,
      }
    }
    case 'legacy':
      if (node.aspect === 'relation') return { authored: true, chapter, priority, inActiveCast, text: `relationship: ${targetName} (${value})${suffix}` }
      return node.provenance.authorChapter === undefined ? null
        : { authored: true, chapter: node.provenance.authorChapter, priority, inActiveCast, text: `${node.aspect}@chapter${node.provenance.authorChapter}: ${value}` }
  }
}

export const withTimelessBaselineRelations = (nodes: readonly ContinuityNode[]): ContinuityNode[] =>
  nodes.map(node => node.aspect === 'relation' && node.provenance.kind === 'legacy' ? { ...node, effectiveChapter: 0 } : node)

function sortStateEntries(list: PromptEntry[]): PromptEntry[] {
  return [...list].sort((left, right) =>
    left.priority - right.priority
    || Number(right.authored) - Number(left.authored)
    || right.chapter - left.chapter
    || (left.text < right.text ? -1 : 1),
  )
}

function sortRelationEntries(list: PromptEntry[]): PromptEntry[] {
  return [...list].sort((left, right) =>
    Number(right.inActiveCast) - Number(left.inActiveCast)
    || Number(right.authored) - Number(left.authored)
    || right.chapter - left.chapter
    || (left.text < right.text ? -1 : 1),
  )
}

export function characterTimelinePromptLines(input: {
  nodes: readonly ContinuityNode[]
  chapter: number
  characterIds: readonly string[]
  currentNames: ReadonlyMap<string, string>
  language: WritingLanguage
  mentionTexts?: readonly string[]
}): CharacterTimelinePromptLines {
  const knownNodes = withTimelessBaselineRelations(knownBeforeWriting(input.nodes, input.chapter))
  const { states, relations } = latestNodesBefore(knownNodes, input.chapter, input.characterIds)
  const withNodes = new Set(input.nodes.map(node => node.subjectId))
  const activeCast = new Set(input.characterIds)
  const keyItemNodesBySubject = new Map<string, CharacterStateNode[]>()
  for (const node of knownNodes) {
    if (node.aspect !== 'keyItems' || !activeCast.has(node.subjectId) || node.effectiveChapter >= input.chapter) continue
    const list = keyItemNodesBySubject.get(node.subjectId)
    if (list) list.push(node)
    else keyItemNodesBySubject.set(node.subjectId, [node])
  }
  const pools = new Map(
    input.characterIds
      .filter(id => withNodes.has(id))
      .map(id => [id, { states: [] as PromptEntry[], relations: [] as PromptEntry[] }]),
  )
  const addState = (node: CharacterStateNode) => {
    const keyItemsOptions = node.aspect === 'keyItems'
      ? {
          mentionTexts: input.mentionTexts,
          recentlyChangedItems: extractRecentlyChangedItemNames(keyItemNodesBySubject.get(node.subjectId) ?? []),
        }
      : undefined
    const entry = promptEntry(node, input.language, '', false, false, keyItemsOptions)
    if (entry) pools.get(node.subjectId)!.states.push(entry)
  }
  for (const node of states) addState(node)
  for (const pair of relations) {
    for (const line of pair.lines) {
      const targetName = input.currentNames.get(line.targetId) ?? line.targetName
      const entry = promptEntry(line, input.language, targetName, pair.conflict, activeCast.has(line.targetId))
      if (entry) pools.get(line.subjectId)!.relations.push(entry)
    }
  }
  return Object.fromEntries([...pools].map(([id, pool]) => [
    id,
    [
      ...sortStateEntries(pool.states),
      ...sortRelationEntries(pool.relations).slice(0, MAX_RELATIONS_PER_CHARACTER),
    ].map(entry => entry.text),
  ]))
}

function compareLex(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

export function formatContinuityTimelineHighlights(
  nodes: readonly ContinuityNode[],
  options: {
    throughChapter: number
    writingLanguage: WritingLanguage
    limit?: number
  },
): string[] {
  const limit = options.limit ?? 24
  if (limit <= 0) return []
  const targetIdOf = (node: ContinuityNode) => (node.aspect === 'relation' ? node.targetId : '')
  const sorted = nodes
    .filter(node => node.effectiveChapter <= options.throughChapter)
    .sort((left, right) =>
      left.effectiveChapter - right.effectiveChapter
      || compareLex(left.eventId, right.eventId)
      || compareLex(left.subjectId, right.subjectId)
      || compareLex(left.aspect, right.aspect)
      || compareLex(targetIdOf(left), targetIdOf(right)),
    )
  return sorted.slice(-limit).map(node => {
    const aspectLabel = node.aspect === 'relation'
      ? writingLanguageText(options.writingLanguage, `与${node.targetName}的关系`, `relationship with ${node.targetName}`)
      : writingLanguageText(options.writingLanguage, STATE_LABELS[node.aspect][0], STATE_LABELS[node.aspect][1])
    return writingLanguageText(
      options.writingLanguage,
      `第${node.effectiveChapter}章 ${node.subjectName} ${aspectLabel}：${node.value}`,
      `Chapter ${node.effectiveChapter} ${node.subjectName} ${aspectLabel}: ${node.value}`,
    )
  })
}
