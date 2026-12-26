import {
  normalizeCharacterContextInclusion,
  type CharacterContextInclusion,
} from './character-roster'

export const MAX_AUTO_MENTIONED_CHARACTERS = 8
export const MIN_AUTO_ALIAS_CHARS = 2

export interface SelectableCharacter {
  characterId?: string
  name: string
  aliases?: readonly string[]
  contextInclusion?: CharacterContextInclusion
}

export interface SelectActiveCastInput<T extends SelectableCharacter> {
  entries: readonly T[]
  explicitNames: readonly string[]
  mentionTexts?: readonly string[]
  historicalAliases?: ReadonlyArray<{ characterId: string; name: string }>
  maxAutoMentioned?: number
}

const ASCII_TERM_PATTERN = /^[A-Za-z0-9 _'-]+$/u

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

function activeAliasesFor(entry: SelectableCharacter): string[] {
  if (!entry.aliases?.length) return []
  const primary = entry.name.trim()
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of entry.aliases) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed === primary) continue
    const key = trimmed.toLocaleLowerCase('en-US')
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

export function selectActiveCast<T extends SelectableCharacter>(input: SelectActiveCastInput<T>): T[] {
  const maxAuto = input.maxAutoMentioned ?? MAX_AUTO_MENTIONED_CHARACTERS
  const selected = new Set<T>()
  const inclusionOf = (entry: T) => normalizeCharacterContextInclusion(entry.contextInclusion)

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
      if (activeAliasesFor(card).includes(name)) return true
      return Boolean(
        card.characterId
        && input.historicalAliases?.some(alias => alias.name === name && alias.characterId === card.characterId),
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
      const aliasMatched = !primaryMatched && activeAliasesFor(card).some(alias => (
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
