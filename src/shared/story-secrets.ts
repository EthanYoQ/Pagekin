import { writingLanguageText, type WritingLanguage } from './writing-language'

export type StorySecretVisibility = 'nobody' | 'selected' | 'public'

const MAX_STORY_SECRETS = 100
const MAX_STORY_SECRET_ID_CHARS = 80
export const MAX_STORY_SECRET_TITLE_CHARS = 120
export const MAX_STORY_SECRET_TRUTH_CHARS = 1000
export const MAX_STORY_SECRET_KNOWN_BY = 50

export interface StorySecret {
  id: string
  title: string
  truth: string
  visibility: StorySecretVisibility
  knownByCharacterIds: string[]
  revealChapter: number | null
  revealedInFinalizedChapter: number | null
}

export interface EpistemicCharacterRef {
  characterId?: string | null
  name: string
  aliases?: readonly string[]
}

export interface EpistemicHistoricalAlias {
  characterId: string
  name: string
  sourceKey?: string
  validThrough?: number | null
}

interface PartitionStorySecretsOptions {
  chapterNumber: number
  povCharacterId?: string | null
  povCharacterName?: string | null
  characters?: readonly EpistemicCharacterRef[]
  historicalAliases?: readonly EpistemicHistoricalAlias[]
}

interface PartitionedStorySecrets {
  knownFacts: StorySecret[]
  forbiddenSecrets: StorySecret[]
}

export function escapePromptTag(value: string, tag: string): string {
  return value.replace(
    new RegExp(`</?${tag}\\b[^>]*>`, 'giu'),
    match => match.replace(/</gu, '&lt;').replace(/>/gu, '&gt;'),
  )
}

function normalizePositiveChapter(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null
  return value
}

function normalizeVisibility(value: unknown): StorySecretVisibility | null {
  if (value === 'nobody' || value === 'selected' || value === 'public') return value
  return null
}

function normalizeKnownByIds(
  value: unknown,
  visibility: StorySecretVisibility,
  strict: boolean,
): string[] | null {
  if (strict) {
    if (!Array.isArray(value)) return null
    if (visibility !== 'selected') {
      return value.length === 0 ? [] : null
    }
    const seen = new Set<string>()
    const result: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string') return null
      const trimmed = entry.trim()
      if (!trimmed || trimmed.length > MAX_STORY_SECRET_ID_CHARS) return null
      if (seen.has(trimmed)) continue
      seen.add(trimmed)
      if (result.length >= MAX_STORY_SECRET_KNOWN_BY) return null
      result.push(trimmed)
    }
    return result
  }
  if (visibility !== 'selected' || !Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed || trimmed.length > MAX_STORY_SECRET_ID_CHARS || seen.has(trimmed)) continue
    seen.add(trimmed)
    if (result.length >= MAX_STORY_SECRET_KNOWN_BY) break
    result.push(trimmed)
  }
  return result
}

function normalizeStorySecret(raw: unknown, strict = false): StorySecret | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string' || typeof record.title !== 'string' || typeof record.truth !== 'string') {
    return null
  }
  const id = record.id.trim()
  const title = record.title.trim()
  const truth = record.truth.trim()
  const visibility = normalizeVisibility(record.visibility)
  if (!id || id.length > MAX_STORY_SECRET_ID_CHARS
    || !title || title.length > MAX_STORY_SECRET_TITLE_CHARS
    || !truth || truth.length > MAX_STORY_SECRET_TRUTH_CHARS
    || !visibility) {
    return null
  }
  const revealRaw = record.revealChapter
  const revealedRaw = record.revealedInFinalizedChapter
  const revealChapter = normalizePositiveChapter(revealRaw)
  const revealedInFinalizedChapter = normalizePositiveChapter(revealedRaw)
  if (revealRaw !== null && revealRaw !== undefined && revealRaw !== '' && revealChapter === null) return null
  if (revealedRaw !== null && revealedRaw !== undefined && revealedRaw !== '' && revealedInFinalizedChapter === null) return null
  const knownByCharacterIds = normalizeKnownByIds(record.knownByCharacterIds, visibility, strict)
  if (knownByCharacterIds === null) return null
  return {
    id,
    title,
    truth,
    visibility,
    knownByCharacterIds,
    revealChapter,
    revealedInFinalizedChapter,
  }
}

export function parseStorySecrets(raw: unknown): StorySecret[] {
  let source: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    try {
      source = JSON.parse(trimmed)
    } catch {
      return []
    }
  }
  if (!Array.isArray(source)) return []
  const seenIds = new Set<string>()
  const result: StorySecret[] = []
  for (const item of source) {
    const normalized = normalizeStorySecret(item)
    if (!normalized || seenIds.has(normalized.id)) continue
    seenIds.add(normalized.id)
    result.push(normalized)
    if (result.length >= MAX_STORY_SECRETS) break
  }
  return result
}

export function validateStorySecrets(raw: unknown): StorySecret[] {
  if (!Array.isArray(raw) || raw.length > MAX_STORY_SECRETS) {
    throw new Error('STORY_SECRETS_INVALID')
  }
  const seenIds = new Set<string>()
  const result: StorySecret[] = []
  for (const item of raw) {
    const normalized = normalizeStorySecret(item, true)
    if (!normalized || seenIds.has(normalized.id)) {
      throw new Error('STORY_SECRETS_INVALID')
    }
    seenIds.add(normalized.id)
    result.push(normalized)
  }
  return result
}

function isRetiredSecondaryAlias(alias: EpistemicHistoricalAlias): boolean {
  return (
    alias.validThrough !== undefined
    && alias.validThrough !== null
    && typeof alias.sourceKey === 'string'
    && alias.sourceKey.startsWith('alias:')
  )
}

function resolvePovCharacterId(
  options: Pick<PartitionStorySecretsOptions, 'povCharacterId' | 'povCharacterName' | 'characters' | 'historicalAliases'>,
): string | null {
  const directId = options.povCharacterId?.trim()
  if (directId) return directId
  const povName = options.povCharacterName?.trim().toLocaleLowerCase('en-US')
  if (!povName || !options.characters?.length) return null
  const activeIds = new Set<string>()
  const matches = new Set<string>()
  for (const entry of options.characters) {
    const id = entry.characterId?.trim()
    if (!id) continue
    activeIds.add(id)
    const matchesPrimary = entry.name.trim().toLocaleLowerCase('en-US') === povName
    const matchesAlias = entry.aliases?.some(alias => alias.trim().toLocaleLowerCase('en-US') === povName) ?? false
    if (matchesPrimary || matchesAlias) matches.add(id)
  }
  for (const alias of options.historicalAliases ?? []) {
    if (isRetiredSecondaryAlias(alias)) continue
    const id = alias.characterId?.trim()
    if (!id || !activeIds.has(id)) continue
    if (alias.name.trim().toLocaleLowerCase('en-US') === povName) matches.add(id)
  }
  if (matches.size !== 1) return null
  return [...matches][0]!
}

export function isStorySecretKnownByCharacter(
  secret: StorySecret,
  characterId: string | null | undefined,
  chapterNumber?: number,
): boolean {
  if (secret.visibility === 'public') return true
  if (chapterNumber !== undefined) {
    if (secret.revealedInFinalizedChapter !== null && secret.revealedInFinalizedChapter <= chapterNumber) return true
    if (secret.revealChapter !== null && secret.revealChapter <= chapterNumber) return true
  } else if (secret.revealedInFinalizedChapter !== null) {
    return true
  }
  if (secret.visibility === 'selected' && characterId) {
    return secret.knownByCharacterIds.includes(characterId)
  }
  return false
}

export function partitionStorySecretsForChapter(
  secrets: readonly StorySecret[],
  options: PartitionStorySecretsOptions,
): PartitionedStorySecrets {
  const povId = resolvePovCharacterId(options)
  const knownFacts: StorySecret[] = []
  const forbiddenSecrets: StorySecret[] = []
  for (const secret of secrets) {
    if (isStorySecretKnownByCharacter(secret, povId, options.chapterNumber)) {
      knownFacts.push(secret)
    } else {
      forbiddenSecrets.push(secret)
    }
  }
  return { knownFacts, forbiddenSecrets }
}

function characterNameMap(characters?: readonly EpistemicCharacterRef[]): Map<string, string> {
  const map = new Map<string, string>()
  if (!characters) return map
  for (const entry of characters) {
    const id = entry.characterId?.trim()
    const name = entry.name.trim()
    if (id && name) map.set(id, name)
  }
  return map
}

export function storySecretKnownScopeLabel(
  secret: StorySecret,
  writingLanguage: WritingLanguage,
  characters?: readonly EpistemicCharacterRef[],
): string {
  if (secret.visibility === 'public') {
    return writingLanguageText(writingLanguage, '已公开', 'public')
  }
  if (secret.visibility === 'nobody') {
    return writingLanguageText(writingLanguage, '无人知晓', 'nobody')
  }
  const names = characterNameMap(characters)
  const resolved = secret.knownByCharacterIds.map(id => names.get(id) ?? id)
  if (resolved.length === 0) {
    return writingLanguageText(writingLanguage, '尚未指定知情角色', 'no character assigned')
  }
  return resolved.join(writingLanguageText(writingLanguage, '、', ', '))
}

export function formatEpistemicStorySecretsBlock(
  secrets: readonly StorySecret[],
  options: PartitionStorySecretsOptions & { writingLanguage: WritingLanguage },
): {
  knownFacts: StorySecret[]
  forbiddenSecrets: StorySecret[]
  knownText: string
  forbiddenText: string
  combinedText: string
} {
  if (secrets.length === 0) {
    return { knownFacts: [], forbiddenSecrets: [], knownText: '', forbiddenText: '', combinedText: '' }
  }
  const { knownFacts, forbiddenSecrets } = partitionStorySecretsForChapter(secrets, options)
  const { writingLanguage, chapterNumber, characters } = options

  let knownText = ''
  if (knownFacts.length > 0) {
    const header = writingLanguageText(
      writingLanguage,
      '【当前视角已知真相】',
      '[Known story facts for current chapter and POV]',
    )
    const lines = knownFacts.map(secret => writingLanguageText(
      writingLanguage,
      `- ${secret.title}：${secret.truth}`,
      `- ${secret.title}: ${secret.truth}`,
    ))
    knownText = `${header}\n${lines.join('\n')}`
  }

  let forbiddenText = ''
  if (forbiddenSecrets.length > 0) {
    const intro = writingLanguageText(
      writingLanguage,
      `以下秘密截至第 ${chapterNumber} 章尚未对当前视角公开，属于视角禁区。严禁让不知情角色在心理活动、对话、推论或行动中知晓、引用或说破以下真相：`,
      `The following story secrets are unrevealed to the current POV as of Chapter ${chapterNumber}. Uninformed characters MUST NOT know, think, deduce, mention, or spoil these truths in narration, dialogue, or actions:`,
    )
    const lines = forbiddenSecrets.map(secret => {
      const safeTitle = escapePromptTag(secret.title, 'epistemic_forbidden_knowledge')
      const safeTruth = escapePromptTag(secret.truth, 'epistemic_forbidden_knowledge')
      const scope = escapePromptTag(
        storySecretKnownScopeLabel(secret, writingLanguage, characters),
        'epistemic_forbidden_knowledge',
      )
      const reveal = secret.revealChapter !== null
        ? writingLanguageText(writingLanguage, `计划第 ${secret.revealChapter} 章揭晓`, `planned reveal Chapter ${secret.revealChapter}`)
        : writingLanguageText(writingLanguage, '未定揭晓章', 'reveal chapter unset')
      return writingLanguageText(
        writingLanguage,
        `- 【${safeTitle}】${safeTruth}（知情范围：${scope}；${reveal}）`,
        `- [${safeTitle}] ${safeTruth} (known by: ${scope}; ${reveal})`,
      )
    })
    forbiddenText = `<epistemic_forbidden_knowledge>\n${intro}\n${lines.join('\n')}\n</epistemic_forbidden_knowledge>`
  }

  const combinedText = [knownText, forbiddenText].filter(Boolean).join('\n\n')
  return { knownFacts, forbiddenSecrets, knownText, forbiddenText, combinedText }
}

function isSecretActiveForPlanningWindow(secret: StorySecret, startChapter: number): boolean {
  if (secret.visibility === 'public') return false
  if (secret.revealedInFinalizedChapter !== null && secret.revealedInFinalizedChapter <= startChapter) return false
  if (secret.revealChapter !== null && secret.revealChapter <= startChapter) return false
  return true
}

export function formatBlueprintStorySecretsBlock(
  secrets: readonly StorySecret[],
  options: {
    startChapter: number
    endChapter: number
    writingLanguage: WritingLanguage
    characters?: readonly EpistemicCharacterRef[]
  },
): string {
  const { startChapter, endChapter, writingLanguage, characters } = options
  const activeSecrets = secrets.filter(secret => isSecretActiveForPlanningWindow(secret, startChapter))
  if (activeSecrets.length === 0) return ''
  const intro = writingLanguageText(
    writingLanguage,
    `以下是本作登记的故事秘密（影响第 ${startChapter}–${endChapter} 章规划）。在计划揭晓章之前，严禁让不知情角色在蓝图事件、心理、对话或推论中提前知晓或说破这些秘密：`,
    `Registered story secrets for planning Chapters ${startChapter}–${endChapter}. Before a secret's reveal chapter, uninformed characters MUST NOT know, deduce, or spoil it in blueprint events, dialogue, or actions:`,
  )
  const lines = activeSecrets.map(secret => {
    const safeTitle = escapePromptTag(secret.title, 'epistemic_forbidden_knowledge')
    const safeTruth = escapePromptTag(secret.truth, 'epistemic_forbidden_knowledge')
    const scope = escapePromptTag(
      storySecretKnownScopeLabel(secret, writingLanguage, characters),
      'epistemic_forbidden_knowledge',
    )
    let reveal: string
    if (secret.revealedInFinalizedChapter !== null) {
      reveal = writingLanguageText(writingLanguage, `已于第 ${secret.revealedInFinalizedChapter} 章揭晓`, `revealed in Chapter ${secret.revealedInFinalizedChapter}`)
    } else if (secret.revealChapter !== null) {
      reveal = writingLanguageText(writingLanguage, `计划第 ${secret.revealChapter} 章揭晓`, `planned reveal Chapter ${secret.revealChapter}`)
    } else {
      reveal = writingLanguageText(writingLanguage, '未定揭晓章', 'reveal chapter unset')
    }
    return writingLanguageText(
      writingLanguage,
      `- 【${safeTitle}】${safeTruth}（知情范围：${scope}；${reveal}）`,
      `- [${safeTitle}] ${safeTruth} (known by: ${scope}; ${reveal})`,
    )
  })
  return `<epistemic_forbidden_knowledge>\n${intro}\n${lines.join('\n')}\n</epistemic_forbidden_knowledge>`
}
