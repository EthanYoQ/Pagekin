import {
  normalizeCharacterAliases,
  normalizeCharacterContextInclusion,
  type CharacterContextInclusion,
} from './character-roster'

export const MAX_AUTO_MENTIONED_CHARACTERS = 8
export const MIN_AUTO_ALIAS_CHARS = 2
export const PREVIOUS_ENDING_MAX_CHARS = 1_000

export interface SelectableCharacter {
  characterId?: string
  name: string
  aliases?: readonly string[]
  contextInclusion?: CharacterContextInclusion
}

export interface BlueprintMentionFields {
  title?: string | null
  purpose?: string | null
  keyEvents?: string | null
  startState?: string | null
  endState?: string | null
  suspenseHook?: string | null
  userGuidance?: string | null
}

export interface SelectActiveCastHistoricalAlias {
  characterId: string
  name: string
  sourceKey?: string
  validThrough?: number | null
}

export interface SelectActiveCastInput<T extends SelectableCharacter> {
  entries: readonly T[]
  explicitNames: readonly string[]
  mentionTexts?: readonly string[]
  historicalAliases?: readonly SelectActiveCastHistoricalAlias[]
  maxAutoMentioned?: number
}

const ASCII_TERM_PATTERN = /^[A-Za-z0-9 _'-]+$/u

export function previousChapterEnding(content: string): string {
  const trimmed = content.trim()
  if (trimmed.length <= PREVIOUS_ENDING_MAX_CHARS) return trimmed

  const tail = trimmed.slice(-PREVIOUS_ENDING_MAX_CHARS)
  const firstBoundary = /(?:\r?\n\s*\r?\n|[。！？!?][”’"'）)\]】」』]*|\.[”’"')\]]*(?=\s|$))/u.exec(tail)
  return firstBoundary
    ? tail.slice(firstBoundary.index + firstBoundary[0].length).trim() || tail.trim()
    : tail.trim()
}

export function blueprintCastMentionTexts(
  blueprint: BlueprintMentionFields | null | undefined,
  ...extraTexts: Array<string | null | undefined>
): string[] {
  const blueprintTexts = blueprint
    ? [
        blueprint.title ?? '',
        blueprint.purpose ?? '',
        blueprint.keyEvents ?? '',
        blueprint.startState ?? '',
        blueprint.endState ?? '',
        blueprint.suspenseHook ?? '',
        blueprint.userGuidance ?? '',
      ]
    : []
  return [...blueprintTexts, ...extraTexts.map(text => text ?? '')]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function matchesMention(corpus: string, corpusLower: string, rawTerm: string): boolean {
  const term = rawTerm.trim()
  if (!term) return false
  if (ASCII_TERM_PATTERN.test(term)) {
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term.toLocaleLowerCase('en-US'))}(?![A-Za-z0-9])`, 'u')
    return pattern.test(corpusLower)
  }
  return corpus.includes(term)
}

export function isRetiredSecondaryAlias(alias: SelectActiveCastHistoricalAlias): boolean {
  return (
    alias.validThrough !== undefined
    && alias.validThrough !== null
    && typeof alias.sourceKey === 'string'
    && alias.sourceKey.startsWith('alias:')
  )
}

export function selectActiveCast<T extends SelectableCharacter>(input: SelectActiveCastInput<T>): T[] {
  const maxAuto = input.maxAutoMentioned ?? MAX_AUTO_MENTIONED_CHARACTERS
  const selected = new Set<T>()
  const inclusionOf = (entry: T) => normalizeCharacterContextInclusion(entry.contextInclusion)
  const aliasesByEntry = new Map<T, string[]>(
    input.entries.map(entry => [entry, normalizeCharacterAliases(entry.aliases, entry.name) ?? []]),
  )
  const activeHistoricalAliases = (input.historicalAliases ?? []).filter(alias => !isRetiredSecondaryAlias(alias))

  const relevantNames = new Set(
    input.explicitNames
      .filter((name): name is string => typeof name === 'string')
      .map(name => name.trim())
      .filter(Boolean),
  )
  for (const name of relevantNames) {
    const named = input.entries.filter(card => card.name === name)
    const aliased = input.entries.filter(card => {
      if (card.name === name) return false
      if ((aliasesByEntry.get(card) ?? []).includes(name)) return true
      return Boolean(
        card.characterId
        && activeHistoricalAliases.some(alias => alias.name === name && alias.characterId === card.characterId),
      )
    })
    const candidates = aliased.length === 0 ? named : named.length === 0 && aliased.length === 1 ? aliased : []
    for (const card of candidates) {
      if (inclusionOf(card) !== 'never') selected.add(card)
    }
  }

  for (const card of input.entries) {
    if (inclusionOf(card) === 'always') selected.add(card)
  }

  const corpus = (input.mentionTexts ?? [])
    .filter((text): text is string => typeof text === 'string')
    .map(text => text.trim())
    .filter(Boolean)
    .join('\n')
  if (corpus && maxAuto > 0) {
    const corpusLower = corpus.toLocaleLowerCase('en-US')
    let added = 0
    for (const card of input.entries) {
      if (added >= maxAuto) break
      if (selected.has(card) || inclusionOf(card) !== 'on_mention') continue
      const primaryMatched = matchesMention(corpus, corpusLower, card.name)
      const aliasMatched = !primaryMatched && (aliasesByEntry.get(card) ?? []).some(alias => (
        [...alias].length >= MIN_AUTO_ALIAS_CHARS && matchesMention(corpus, corpusLower, alias)
      ))
      if (primaryMatched || aliasMatched) {
        selected.add(card)
        added += 1
      }
    }
  }

  return [...selected]
}
