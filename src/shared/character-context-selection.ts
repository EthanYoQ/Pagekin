import {
  normalizeCharacterAliases,
  normalizeCharacterContextInclusion,
  type CharacterContextInclusion,
} from './character-roster'

export const MAX_AUTO_MENTIONED_CHARACTERS = 8
export const MAX_UNRESOLVED_GENERIC_AUTO_RECALL = 2
export const MIN_AUTO_ALIAS_CHARS = 2
export const PREVIOUS_ENDING_MAX_CHARS = 1_000

export const GENERIC_CHARACTER_TITLES: ReadonlySet<string> = new Set([
  '掌柜', '师父', '师傅', '长老', '师兄', '师姐', '师弟', '师妹',
  '老板', '老板娘', '掌门', '大人', '小姐', '公子', '哥哥', '姐姐',
  '弟弟', '妹妹', '店小二', '小二', '伙计', '侍卫', '管家', '先生',
  '夫人', '老爷', '少爷', '姑娘', '前辈', '道长', '将军', '陛下',
  '王爷', '大夫', '郎中', '村长', '族长', '队长', '医生', '老师',
  '校长', '经理', '主任', '秘书', '助理', '门主', '宗主', '阁主',
  '坛主', '护法', '堂主',
  'boss', 'master', 'elder', 'sir', 'madam', 'lady', 'lord', 'keeper',
  'innkeeper', 'shopkeeper', 'guard', 'steward', 'butler', 'brother',
  'sister', 'doctor', 'teacher', 'captain', 'chief', 'leader',
])

export interface SelectableCharacterRelationship {
  target?: string
  targetCharacterId?: string
}

export interface SelectableCharacter {
  characterId?: string
  name: string
  aliases?: readonly string[]
  contextInclusion?: CharacterContextInclusion
  relationships?: readonly SelectableCharacterRelationship[]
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
  povCharacterName?: string | null
  mentionTexts?: readonly string[]
  previousEndingText?: string | null
  historicalAliases?: readonly SelectActiveCastHistoricalAlias[]
  maxAutoMentioned?: number
}

const ASCII_TERM_PATTERN = /^[A-Za-z0-9 _'-]+$/u

function normalizeTerm(value: string): string {
  return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US')
}

export function isGenericCharacterTitle(term: string): boolean {
  const normalized = normalizeTerm(term)
  return Boolean(normalized) && GENERIC_CHARACTER_TITLES.has(normalized)
}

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

function relationshipMatchesEntry<T extends SelectableCharacter>(
  rel: SelectableCharacterRelationship,
  entry: T,
  allAliases: readonly string[],
): boolean {
  const targetId = rel.targetCharacterId?.trim()
  if (targetId) {
    return Boolean(entry.characterId && entry.characterId === targetId)
  }
  const targetNorm = rel.target ? normalizeTerm(rel.target) : ''
  if (!targetNorm) return false
  if (normalizeTerm(entry.name) === targetNorm) return true
  return allAliases.some(alias => normalizeTerm(alias) === targetNorm)
}

export function selectActiveCast<T extends SelectableCharacter>(input: SelectActiveCastInput<T>): T[] {
  const maxAuto = input.maxAutoMentioned ?? MAX_AUTO_MENTIONED_CHARACTERS
  const selected = new Set<T>()
  const inclusionOf = (entry: T) => normalizeCharacterContextInclusion(entry.contextInclusion)
  const activeHistoricalAliases = (input.historicalAliases ?? []).filter(alias => !isRetiredSecondaryAlias(alias))

  const allAliasesByEntry = new Map<T, string[]>()
  const exactAliasesByEntry = new Map<T, Set<string>>()
  const primaryOwners = new Map<string, Set<T>>()
  const termOwners = new Map<string, Set<T>>()

  const registerOwner = (map: Map<string, Set<T>>, term: string, entry: T) => {
    const key = normalizeTerm(term)
    if (!key) return
    const owners = map.get(key)
    if (owners) owners.add(entry)
    else map.set(key, new Set([entry]))
  }

  for (const entry of input.entries) {
    const primaryNorm = normalizeTerm(entry.name)
    const seenAliasNorms = new Set<string>([primaryNorm])
    const combinedAliases: string[] = []
    const exactAliases = new Set<string>()
    for (const alias of normalizeCharacterAliases(entry.aliases, entry.name) ?? []) {
      if (alias && alias !== entry.name) exactAliases.add(alias)
      const norm = normalizeTerm(alias)
      if (!norm || seenAliasNorms.has(norm)) continue
      seenAliasNorms.add(norm)
      combinedAliases.push(alias)
    }
    if (entry.characterId) {
      for (const hist of activeHistoricalAliases) {
        if (hist.characterId !== entry.characterId) continue
        const trimmed = hist.name.trim()
        if (!trimmed) continue
        if (trimmed !== entry.name) exactAliases.add(trimmed)
        const norm = normalizeTerm(trimmed)
        if (!norm || seenAliasNorms.has(norm)) continue
        seenAliasNorms.add(norm)
        combinedAliases.push(trimmed)
      }
    }
    allAliasesByEntry.set(entry, combinedAliases)
    exactAliasesByEntry.set(entry, exactAliases)
    registerOwner(primaryOwners, entry.name, entry)
    registerOwner(termOwners, entry.name, entry)
    for (const alias of combinedAliases) {
      registerOwner(termOwners, alias, entry)
    }
  }

  const resolveExplicitName = (rawName: string): T[] => {
    const name = rawName.trim()
    if (!name) return []
    const named = input.entries.filter(card => card.name === name)
    const aliased = input.entries.filter(card => (
      card.name !== name && (exactAliasesByEntry.get(card)?.has(name) ?? false)
    ))
    const candidates = aliased.length === 0 ? named : named.length === 0 && aliased.length === 1 ? aliased : []
    return candidates.filter(card => inclusionOf(card) !== 'never')
  }

  if (typeof input.povCharacterName === 'string' && input.povCharacterName.trim()) {
    for (const card of resolveExplicitName(input.povCharacterName)) {
      selected.add(card)
    }
  }

  const relevantNames = new Set(
    input.explicitNames
      .filter((name): name is string => typeof name === 'string')
      .map(name => name.trim())
      .filter(Boolean),
  )
  for (const name of relevantNames) {
    for (const card of resolveExplicitName(name)) {
      selected.add(card)
    }
  }

  for (const card of input.entries) {
    if (inclusionOf(card) === 'always') selected.add(card)
  }

  const currentCorpus = (input.mentionTexts ?? [])
    .filter((text): text is string => typeof text === 'string')
    .map(text => text.trim())
    .filter(Boolean)
    .join('\n')
  const prevCorpus = typeof input.previousEndingText === 'string' ? input.previousEndingText.trim() : ''

  if ((currentCorpus || prevCorpus) && maxAuto > 0) {
    const currentCorpusLower = currentCorpus.toLocaleLowerCase('en-US')
    const prevCorpusLower = prevCorpus.toLocaleLowerCase('en-US')
    let added = 0

    const tryAdd = (card: T): boolean => {
      if (added >= maxAuto || selected.has(card) || inclusionOf(card) !== 'on_mention') return false
      selected.add(card)
      added += 1
      return true
    }

    const isUniquePrimary = (card: T): boolean => {
      const key = normalizeTerm(card.name)
      return (
        (primaryOwners.get(key)?.size ?? 0) === 1
        && (termOwners.get(key)?.size ?? 0) === 1
        && !isGenericCharacterTitle(card.name)
      )
    }

    const unambiguousAliasesOf = (card: T): string[] => (allAliasesByEntry.get(card) ?? []).filter(alias => (
      [...alias].length >= MIN_AUTO_ALIAS_CHARS
      && !isGenericCharacterTitle(alias)
      && (termOwners.get(normalizeTerm(alias))?.size ?? 0) === 1
    ))

    const genericOrAmbiguousTermsOf = (card: T): string[] => {
      const terms: string[] = []
      if (!isUniquePrimary(card) && [...card.name].length >= MIN_AUTO_ALIAS_CHARS) {
        terms.push(card.name)
      }
      for (const alias of allAliasesByEntry.get(card) ?? []) {
        if ([...alias].length < MIN_AUTO_ALIAS_CHARS) continue
        if (isGenericCharacterTitle(alias) || (termOwners.get(normalizeTerm(alias))?.size ?? 0) >= 2) {
          terms.push(alias)
        }
      }
      return terms
    }

    const matchesUnambiguouslyInPreviousEnding = (card: T): boolean => {
      if (!prevCorpus) return false
      if (isUniquePrimary(card) && matchesMention(prevCorpus, prevCorpusLower, card.name)) return true
      return unambiguousAliasesOf(card).some(alias => matchesMention(prevCorpus, prevCorpusLower, alias))
    }

    if (currentCorpus) {
      for (const card of input.entries) {
        if (added >= maxAuto) break
        if (selected.has(card) || inclusionOf(card) !== 'on_mention') continue
        if (isUniquePrimary(card) && matchesMention(currentCorpus, currentCorpusLower, card.name)) {
          tryAdd(card)
        }
      }

      for (const card of input.entries) {
        if (added >= maxAuto) break
        if (selected.has(card) || inclusionOf(card) !== 'on_mention') continue
        if (unambiguousAliasesOf(card).some(alias => matchesMention(currentCorpus, currentCorpusLower, alias))) {
          tryAdd(card)
        }
      }
    }

    if (prevCorpus && added < maxAuto) {
      for (const card of input.entries) {
        if (added >= maxAuto) break
        if (selected.has(card) || inclusionOf(card) !== 'on_mention') continue
        if (matchesUnambiguouslyInPreviousEnding(card)) {
          tryAdd(card)
        }
      }
    }

    if (currentCorpus && added < maxAuto) {
      const anchorSet = new Set(selected)
      const isRelatedToAnchor = (card: T): boolean => {
        const cardAliases = allAliasesByEntry.get(card) ?? []
        for (const anchor of anchorSet) {
          const anchorAliases = allAliasesByEntry.get(anchor) ?? []
          if (card.relationships?.some(rel => relationshipMatchesEntry(rel, anchor, anchorAliases))) {
            return true
          }
          if (anchor.relationships?.some(rel => relationshipMatchesEntry(rel, card, cardAliases))) {
            return true
          }
        }
        return false
      }

      const matchedAmbiguousGroups = new Map<string, T[]>()
      for (const card of input.entries) {
        for (const term of genericOrAmbiguousTermsOf(card)) {
          if (!matchesMention(currentCorpus, currentCorpusLower, term)) continue
          const key = normalizeTerm(term)
          const group = matchedAmbiguousGroups.get(key)
          if (group) {
            if (!group.includes(card)) group.push(card)
          } else {
            matchedAmbiguousGroups.set(key, [card])
          }
        }
      }

      const preDisambiguationSelected = new Set(selected)
      const singleOwnerGenericCandidates: T[] = []
      for (const [termKey, group] of matchedAmbiguousGroups) {
        if (added >= maxAuto) break
        const allTermOwners = [...(termOwners.get(termKey) ?? group)]
        if (allTermOwners.length >= 2) {
          if (allTermOwners.some(owner => anchorSet.has(owner))) continue
          const scored = group
            .filter(owner => !preDisambiguationSelected.has(owner) && inclusionOf(owner) === 'on_mention')
            .map(owner => ({
              owner,
              prevHit: matchesUnambiguouslyInPreviousEnding(owner),
              relHit: isRelatedToAnchor(owner),
            }))
          const prevWinners = scored.filter(item => item.prevHit)
          const topWinners = prevWinners.length > 0 ? prevWinners : scored.filter(item => item.relHit)
          if (topWinners.length === 1) {
            tryAdd(topWinners[0]!.owner)
          }
        } else if (group.length === 1 && isGenericCharacterTitle(termKey)) {
          singleOwnerGenericCandidates.push(group[0]!)
        }
      }

      let genericFallbackAdded = 0
      for (const candidate of singleOwnerGenericCandidates) {
        if (added >= maxAuto || genericFallbackAdded >= MAX_UNRESOLVED_GENERIC_AUTO_RECALL) break
        if (tryAdd(candidate)) {
          genericFallbackAdded += 1
        }
      }
    }
  }

  return [...selected]
}

export function selectLegacyV2ActiveCast<T extends SelectableCharacter>(
  input: Pick<SelectActiveCastInput<T>, 'entries' | 'explicitNames' | 'mentionTexts' | 'historicalAliases' | 'maxAutoMentioned'>,
): T[] {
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
