import { writingLanguageText, type WritingLanguage } from './writing-language'

export const STORY_SECRET_VISIBILITIES = ['nobody', 'selected', 'public'] as const
export type StorySecretVisibility = typeof STORY_SECRET_VISIBILITIES[number]

export const MAX_STORY_SECRETS = 100
export const MAX_STORY_SECRET_ID_CHARS = 80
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

export interface PartitionStorySecretsOptions {
  chapterNumber: number
  povCharacterId?: string | null
  povCharacterName?: string | null
  characters?: readonly EpistemicCharacterRef[]
}

export interface PartitionedStorySecrets {
  knownFacts: StorySecret[]
  forbiddenSecrets: StorySecret[]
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

function normalizeKnownByIds(value: unknown, visibility: StorySecretVisibility): string[] {
  if (visibility !== 'selected' || !Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed || trimmed.length > MAX_STORY_SECRET_ID_CHARS || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= MAX_STORY_SECRET_KNOWN_BY) break
  }
  return result
}

export function normalizeStorySecret(raw: unknown): StorySecret | null {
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
  return {
    id,
    title,
    truth,
    visibility,
    knownByCharacterIds: normalizeKnownByIds(record.knownByCharacterIds, visibility),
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
    const normalized = normalizeStorySecret(item)
    if (!normalized || seenIds.has(normalized.id)) {
      throw new Error('STORY_SECRETS_INVALID')
    }
    seenIds.add(normalized.id)
    result.push(normalized)
  }
  return result
}

export function resolvePovCharacterId(
  options: Pick<PartitionStorySecretsOptions, 'povCharacterId' | 'povCharacterName' | 'characters'>,
): string | null {
  const directId = options.povCharacterId?.trim()
  if (directId) return directId
  const povName = options.povCharacterName?.trim().toLocaleLowerCase('en-US')
  if (!povName || !options.characters?.length) return null
  for (const entry of options.characters) {
    const id = entry.characterId?.trim()
    if (!id) continue
    if (entry.name.trim().toLocaleLowerCase('en-US') === povName) return id
    if (entry.aliases?.some(alias => alias.trim().toLocaleLowerCase('en-US') === povName)) return id
  }
  return null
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
      const scope = storySecretKnownScopeLabel(secret, writingLanguage, characters)
      const reveal = secret.revealChapter !== null
        ? writingLanguageText(writingLanguage, `计划第 ${secret.revealChapter} 章揭晓`, `planned reveal Chapter ${secret.revealChapter}`)
        : writingLanguageText(writingLanguage, '未定揭晓章', 'reveal chapter unset')
      return writingLanguageText(
        writingLanguage,
        `- 【${secret.title}】${secret.truth}（知情范围：${scope}；${reveal}）`,
        `- [${secret.title}] ${secret.truth} (known by: ${scope}; ${reveal})`,
      )
    })
    forbiddenText = `<epistemic_forbidden_knowledge>\n${intro}\n${lines.join('\n')}\n</epistemic_forbidden_knowledge>`
  }

  const combinedText = [knownText, forbiddenText].filter(Boolean).join('\n\n')
  return { knownFacts, forbiddenSecrets, knownText, forbiddenText, combinedText }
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
  if (secrets.length === 0) return ''
  const { startChapter, endChapter, writingLanguage, characters } = options
  const intro = writingLanguageText(
    writingLanguage,
    `以下是本作登记的故事秘密（影响第 ${startChapter}–${endChapter} 章规划）。在计划揭晓章之前，严禁让不知情角色在蓝图事件、心理、对话或推论中提前知晓或说破这些秘密：`,
    `Registered story secrets for planning Chapters ${startChapter}–${endChapter}. Before a secret's reveal chapter, uninformed characters MUST NOT know, deduce, or spoil it in blueprint events, dialogue, or actions:`,
  )
  const lines = secrets.map(secret => {
    const scope = storySecretKnownScopeLabel(secret, writingLanguage, characters)
    let reveal: string
    if (secret.visibility === 'public') {
      reveal = writingLanguageText(writingLanguage, '已公开', 'public')
    } else if (secret.revealedInFinalizedChapter !== null) {
      reveal = writingLanguageText(writingLanguage, `已于第 ${secret.revealedInFinalizedChapter} 章揭晓`, `revealed in Chapter ${secret.revealedInFinalizedChapter}`)
    } else if (secret.revealChapter !== null) {
      reveal = writingLanguageText(writingLanguage, `计划第 ${secret.revealChapter} 章揭晓`, `planned reveal Chapter ${secret.revealChapter}`)
    } else {
      reveal = writingLanguageText(writingLanguage, '未定揭晓章', 'reveal chapter unset')
    }
    return writingLanguageText(
      writingLanguage,
      `- 【${secret.title}】${secret.truth}（知情范围：${scope}；${reveal}）`,
      `- [${secret.title}] ${secret.truth} (known by: ${scope}; ${reveal})`,
    )
  })
  return `<epistemic_forbidden_knowledge>\n${intro}\n${lines.join('\n')}\n</epistemic_forbidden_knowledge>`
}
