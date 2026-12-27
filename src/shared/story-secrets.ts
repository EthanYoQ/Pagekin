import { isRetiredSecondaryAlias } from './character-context-selection'
import { note } from './failure'
import { writingLanguageText, type WritingLanguage } from './writing-language'

export const STORY_SECRETS_ROSTER_UNAVAILABLE_NOTE = note(
  '角色名册读取失败，无法核对秘密归属。请重试或检查角色页。',
  'Could not read the character roster to verify story secret ownership. Try again or check the Characters page.',
  '人物名簿を読み込めず、物語の秘密の知情者を確認できません。再試行するか人物ページを確認してください。',
)

export type StorySecretVisibility = 'nobody' | 'selected' | 'public'

const MAX_STORY_SECRETS = 100
const MAX_STORY_SECRET_ID_CHARS = 80
export const MAX_STORY_SECRET_TITLE_CHARS = 120
export const MAX_STORY_SECRET_TRUTH_CHARS = 1000
export const MAX_STORY_SECRET_KNOWN_BY = 50
export const MAX_INLINE_STORY_SECRETS_PROMPT_CHARS = 4_000
export const MAX_WORKFLOW_STORY_SECRETS_PROMPT_CHARS = 12_000

export interface StorySecret {
  id: string
  title: string
  truth: string
  visibility: StorySecretVisibility
  knownByCharacterIds: string[]
  knownByFromChapter?: Record<string, number>
  revealChapter: number | null
  readerRevealedChapter?: number | null
  publiclyKnownFromChapter?: number | null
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
    new RegExp(`</?${tag}\\b(?:[^>]*>)?`, 'giu'),
    match => match.replace(/</gu, '&lt;').replace(/>/gu, '&gt;'),
  )
}

function parseOptionalPositiveChapter(value: unknown, allowUndefined = false): number | null | undefined {
  if (value === null || (allowUndefined && value === undefined)) return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value
  return undefined
}

function normalizeVisibility(value: unknown): StorySecretVisibility | null {
  if (value === 'nobody' || value === 'selected' || value === 'public') return value
  return null
}

function normalizeKnownByIds(
  value: unknown,
  visibility: StorySecretVisibility,
): string[] | null {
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

export function readKnownByFromChapter(
  knownByFromChapter: Record<string, number> | undefined,
  characterId: string,
): number | undefined {
  if (!knownByFromChapter || !Object.hasOwn(knownByFromChapter, characterId)) return undefined
  const chapter = knownByFromChapter[characterId]
  return typeof chapter === 'number' && Number.isSafeInteger(chapter) && chapter >= 1 ? chapter : undefined
}

function normalizeKnownByFromChapter(
  value: unknown,
  visibility: StorySecretVisibility,
  knownByCharacterIds: readonly string[],
): Record<string, number> | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value as Record<string, unknown>)
  if (visibility !== 'selected') {
    return entries.length === 0 ? undefined : null
  }
  const allowed = new Set(knownByCharacterIds)
  const parsed = new Map<string, number>()
  for (const [rawId, rawChapter] of entries) {
    const id = rawId.trim()
    if (!id || !allowed.has(id)) return null
    if (rawChapter === null || rawChapter === undefined) continue
    if (typeof rawChapter !== 'number' || !Number.isSafeInteger(rawChapter) || rawChapter < 1) return null
    const existing = parsed.get(id)
    if (existing !== undefined && existing !== rawChapter) return null
    parsed.set(id, rawChapter)
  }
  if (parsed.size === 0) return undefined
  const ordered: Record<string, number> = {}
  for (const id of knownByCharacterIds) {
    const chapter = parsed.get(id)
    if (chapter !== undefined) {
      Object.defineProperty(ordered, id, {
        value: chapter,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  return ordered
}

function normalizeStorySecret(raw: unknown): StorySecret | null {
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
  const revealChapter = parseOptionalPositiveChapter(record.revealChapter)
  const readerRevealedChapter = parseOptionalPositiveChapter(record.readerRevealedChapter, true)
  const publiclyKnownFromChapter = parseOptionalPositiveChapter(record.publiclyKnownFromChapter, true)
  const revealedInFinalizedChapter = parseOptionalPositiveChapter(record.revealedInFinalizedChapter)
  if (revealChapter === undefined || readerRevealedChapter === undefined
    || publiclyKnownFromChapter === undefined || revealedInFinalizedChapter === undefined) return null
  if (visibility === 'public' && publiclyKnownFromChapter !== null) return null
  const knownByCharacterIds = normalizeKnownByIds(record.knownByCharacterIds, visibility)
  if (knownByCharacterIds === null) return null
  const knownByFromChapter = normalizeKnownByFromChapter(record.knownByFromChapter, visibility, knownByCharacterIds)
  if (knownByFromChapter === null) return null
  return {
    id,
    title,
    truth,
    visibility,
    knownByCharacterIds,
    ...(knownByFromChapter !== undefined ? { knownByFromChapter } : {}),
    revealChapter,
    ...(readerRevealedChapter !== null ? { readerRevealedChapter } : {}),
    ...(publiclyKnownFromChapter !== null ? { publiclyKnownFromChapter } : {}),
    revealedInFinalizedChapter,
  }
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

export function effectivePublicRevealChapter(secret: StorySecret): number | null {
  const candidates = [secret.revealedInFinalizedChapter, secret.publiclyKnownFromChapter ?? null]
    .filter((value): value is number => value !== null && Number.isSafeInteger(value) && value >= 1)
  if (candidates.length === 0) return null
  return Math.min(...candidates)
}

export function effectiveCharacterKnownChapter(
  secret: StorySecret,
  characterId: string | null | undefined,
): number | null {
  if (secret.visibility === 'public') return 1
  const candidates: number[] = []
  const publicChapter = effectivePublicRevealChapter(secret)
  if (publicChapter !== null) candidates.push(publicChapter)
  if (secret.visibility === 'selected' && characterId && secret.knownByCharacterIds.includes(characterId)) {
    const personalFrom = readKnownByFromChapter(secret.knownByFromChapter, characterId) ?? 1
    candidates.push(personalFrom)
  }
  if (candidates.length === 0) return null
  return Math.min(...candidates)
}

export function isStorySecretKnownByCharacter(
  secret: StorySecret,
  characterId: string | null | undefined,
  chapterNumber?: number,
): boolean {
  if (chapterNumber !== undefined) {
    const knownFrom = effectiveCharacterKnownChapter(secret, characterId)
    return knownFrom !== null && knownFrom <= chapterNumber
  }
  if (secret.revealedInFinalizedChapter !== null) return true
  const knownFrom = effectiveCharacterKnownChapter(secret, characterId)
  return knownFrom !== null && knownFrom <= 1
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

export function hasUnrevealedSelectedStorySecret(
  secrets: readonly StorySecret[],
  chapterNumber: number,
): boolean {
  return secrets.some(secret => {
    if (secret.visibility !== 'selected') return false
    if (secret.knownByCharacterIds.length === 0) return false
    const publicChapter = effectivePublicRevealChapter(secret)
    if (publicChapter !== null && publicChapter <= chapterNumber) return false
    return true
  })
}

export function hasActiveSelectedStorySecretInWindow(
  secrets: readonly StorySecret[],
  startChapter: number,
): boolean {
  return secrets.some(secret => (
    secret.visibility === 'selected'
    && secret.knownByCharacterIds.length > 0
    && isSecretActiveForPlanningWindow(secret, startChapter)
  ))
}

export function storySecretKnownScopeLabel(
  secret: StorySecret,
  writingLanguage: WritingLanguage,
  characters?: readonly EpistemicCharacterRef[],
  asOfChapter?: number,
): string {
  if (secret.visibility === 'public') {
    return writingLanguageText(writingLanguage, '已公开', 'public')
  }
  if (secret.visibility === 'nobody') {
    return writingLanguageText(writingLanguage, '无人知晓', 'nobody')
  }
  if (secret.knownByCharacterIds.length === 0) {
    return writingLanguageText(writingLanguage, '尚未指定知情角色', 'no character assigned')
  }
  const visibleIds = asOfChapter !== undefined
    ? secret.knownByCharacterIds.filter(id => (readKnownByFromChapter(secret.knownByFromChapter, id) ?? 1) <= asOfChapter)
    : secret.knownByCharacterIds
  if (visibleIds.length === 0) {
    return writingLanguageText(writingLanguage, '无人知晓', 'nobody')
  }
  const names = characterNameMap(characters)
  const resolvedNames: string[] = []
  let unresolvedCount = 0
  for (const id of visibleIds) {
    const name = names.get(id)
    if (name) {
      const fromChapter = asOfChapter === undefined ? readKnownByFromChapter(secret.knownByFromChapter, id) : undefined
      resolvedNames.push(
        fromChapter !== undefined
          ? writingLanguageText(writingLanguage, `${name}（第 ${fromChapter} 章起）`, `${name} (from Ch. ${fromChapter})`)
          : name,
      )
    } else {
      unresolvedCount += 1
    }
  }
  if (unresolvedCount === 0) {
    return resolvedNames.join(writingLanguageText(writingLanguage, '、', ', '))
  }
  const unresolvedLabel = unresolvedCount === 1
    ? writingLanguageText(writingLanguage, '1 位未命名角色', '1 unnamed character')
    : writingLanguageText(writingLanguage, `${unresolvedCount} 位未命名角色`, `${unresolvedCount} unnamed characters`)
  if (resolvedNames.length === 0) {
    return unresolvedLabel
  }
  const separator = writingLanguageText(writingLanguage, '、', ', ')
  return `${resolvedNames.join(separator)}${separator}${unresolvedLabel}`
}

export function formatStorySecretRevealNotes(
  secret: StorySecret,
  writingLanguage: WritingLanguage,
): string {
  const parts: string[] = []
  if (secret.revealedInFinalizedChapter !== null) {
    parts.push(writingLanguageText(
      writingLanguage,
      `已于第 ${secret.revealedInFinalizedChapter} 章公开揭晓`,
      `publicly revealed in Chapter ${secret.revealedInFinalizedChapter}`,
    ))
  }
  if (secret.publiclyKnownFromChapter !== undefined && secret.publiclyKnownFromChapter !== null) {
    parts.push(writingLanguageText(
      writingLanguage,
      `第 ${secret.publiclyKnownFromChapter} 章起全员公开`,
      `public to all characters from Chapter ${secret.publiclyKnownFromChapter}`,
    ))
  }
  if (secret.readerRevealedChapter !== undefined && secret.readerRevealedChapter !== null) {
    parts.push(writingLanguageText(
      writingLanguage,
      `第 ${secret.readerRevealedChapter} 章仅向读者揭晓（不授予未列角色知情权）`,
      `revealed to reader only in Chapter ${secret.readerRevealedChapter} (does not inform characters)`,
    ))
  }
  if (secret.revealChapter !== null) {
    parts.push(writingLanguageText(
      writingLanguage,
      `计划第 ${secret.revealChapter} 章揭晓（仅规划参考，不自动授予角色知情权）`,
      `planned reveal Chapter ${secret.revealChapter} (planning note only; does not grant character knowledge)`,
    ))
  }
  if (parts.length === 0) {
    return writingLanguageText(writingLanguage, '未定揭晓章', 'reveal chapter unset')
  }
  return parts.join(writingLanguageText(writingLanguage, '；', '; '))
}

function clipBudgetLine(line: string, maxLength: number): string {
  if (maxLength <= 0) return ''
  if (line.length <= maxLength) return line
  if (maxLength === 1) return '…'
  let cut = maxLength - 1
  const lastCodeUnit = line.charCodeAt(cut - 1)
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    cut -= 1
  }
  return `${line.slice(0, cut)}…`
}

function buildBudgetedSection(options: {
  prefix: string
  suffix: string
  lines: readonly string[]
  budget: number
  omittedLine: (omittedCount: number) => string
}): { text: string; omitted: number } {
  const { prefix, suffix, lines, budget, omittedLine } = options
  if (lines.length === 0) return { text: '', omitted: 0 }
  const full = `${prefix}${lines.join('\n')}${suffix}`
  if (full.length <= budget) return { text: full, omitted: 0 }

  const overhead = prefix.length + suffix.length
  if (overhead >= budget) return { text: '', omitted: lines.length }

  const kept: string[] = []
  let bodyLength = 0
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const remainingAfterThis = lines.length - index - 1
    const notice = remainingAfterThis > 0 ? omittedLine(remainingAfterThis) : ''
    const noticeExtra = notice ? 1 + notice.length : 0
    const lineExtra = kept.length > 0 ? 1 + line.length : line.length
    if (overhead + bodyLength + lineExtra + noticeExtra <= budget) {
      kept.push(line)
      bodyLength += lineExtra
    } else {
      break
    }
  }

  if (kept.length === 0) {
    const remaining = lines.length - 1
    const notice = remaining > 0 ? omittedLine(remaining) : ''
    const noticeExtra = notice ? 1 + notice.length : 0
    const availableForFirst = budget - overhead - noticeExtra
    if (availableForFirst >= 8) {
      kept.push(clipBudgetLine(lines[0]!, availableForFirst))
    } else {
      const allOmitted = omittedLine(lines.length)
      if (overhead + allOmitted.length <= budget) {
        return { text: `${prefix}${allOmitted}${suffix}`, omitted: lines.length }
      }
      return { text: '', omitted: lines.length }
    }
  }

  const omittedCount = lines.length - kept.length
  if (omittedCount > 0) {
    kept.push(omittedLine(omittedCount))
  }
  return { text: `${prefix}${kept.join('\n')}${suffix}`, omitted: omittedCount }
}

export function formatEpistemicStorySecretsBlock(
  secrets: readonly StorySecret[],
  options: PartitionStorySecretsOptions & { writingLanguage: WritingLanguage; maxChars?: number },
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
  const { writingLanguage, chapterNumber, characters, maxChars } = options
  const budget = maxChars !== undefined && Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : Infinity

  const knownOmittedLine = (omittedCount: number) => writingLanguageText(
    writingLanguage,
    `- （其余 ${omittedCount} 条已知真相因长度上限已省略）`,
    `- (${omittedCount} additional known facts omitted due to length limit)`,
  )
  const bareKnownNotice = knownFacts.length > 0 ? knownOmittedLine(knownFacts.length) : ''

  let forbiddenPrefix = ''
  let forbiddenLines: string[] = []
  if (forbiddenSecrets.length > 0) {
    const intro = writingLanguageText(
      writingLanguage,
      `以下秘密截至第 ${chapterNumber} 章尚未对当前视角公开，属于视角禁区。即使已过计划揭晓章或读者已先得知，严禁让不知情角色在心理活动、对话、推论或行动中知晓、引用或说破以下真相：`,
      `The following story secrets are unrevealed to the current POV as of Chapter ${chapterNumber}. Even if a planned reveal or reader-only reveal has passed, uninformed characters MUST NOT know, think, deduce, mention, or spoil these truths in narration, dialogue, or actions:`,
    )
    forbiddenPrefix = `<epistemic_forbidden_knowledge>\n${intro}\n`
    forbiddenLines = forbiddenSecrets.map(secret => {
      const safeTitle = escapePromptTag(secret.title, 'epistemic_forbidden_knowledge')
      const safeTruth = escapePromptTag(secret.truth, 'epistemic_forbidden_knowledge')
      const scope = escapePromptTag(
        storySecretKnownScopeLabel(secret, writingLanguage, characters, chapterNumber),
        'epistemic_forbidden_knowledge',
      )
      const reveal = escapePromptTag(
        formatStorySecretRevealNotes(secret, writingLanguage),
        'epistemic_forbidden_knowledge',
      )
      const line = writingLanguageText(
        writingLanguage,
        `- 【${safeTitle}】${safeTruth}（知情范围：${scope}；${reveal}）`,
        `- [${safeTitle}] ${safeTruth} (known by: ${scope}; ${reveal})`,
      )
      return escapePromptTag(line, 'epistemic_forbidden_knowledge')
    })
  }

  const fitForbidden = (sectionBudget: number) => buildBudgetedSection({
    prefix: forbiddenPrefix,
    suffix: '\n</epistemic_forbidden_knowledge>',
    lines: forbiddenLines,
    budget: sectionBudget,
    omittedLine: omittedCount => {
      if (knownFacts.length > 0) {
        return writingLanguageText(
          writingLanguage,
          `- （其余 ${omittedCount} 条未公开秘密及 ${knownFacts.length} 条已知真相因长度上限已省略）`,
          `- (${omittedCount} additional unrevealed secrets and ${knownFacts.length} known facts omitted due to length limit)`,
        )
      }
      return writingLanguageText(
        writingLanguage,
        `- （其余 ${omittedCount} 条未公开秘密因长度上限已省略）`,
        `- (${omittedCount} additional unrevealed secrets omitted due to length limit)`,
      )
    },
  })

  const initialForbidden = fitForbidden(budget)
  let forbiddenText = initialForbidden.text
  let forbiddenOmitted = initialForbidden.omitted

  let knownText = ''
  if (knownFacts.length > 0 && forbiddenOmitted === 0) {
    const header = writingLanguageText(
      writingLanguage,
      '【当前视角已知真相】',
      '[Known story facts for current chapter and POV]',
    )
    const lines = knownFacts.map(secret => {
      const safeTitle = escapePromptTag(secret.title, 'epistemic_forbidden_knowledge')
      const safeTruth = escapePromptTag(secret.truth, 'epistemic_forbidden_knowledge')
      const line = writingLanguageText(
        writingLanguage,
        `- ${safeTitle}：${safeTruth}`,
        `- ${safeTitle}: ${safeTruth}`,
      )
      return escapePromptTag(line, 'epistemic_forbidden_knowledge')
    })
    const separatorCost = forbiddenText ? 2 : 0
    const knownBudget = Number.isFinite(budget) ? Math.max(0, budget - forbiddenText.length - separatorCost) : Infinity
    const knownSection = buildBudgetedSection({
      prefix: `${header}\n`,
      suffix: '',
      lines,
      budget: knownBudget,
      omittedLine: knownOmittedLine,
    })
    if (knownSection.text) {
      knownText = knownSection.text
    } else if (bareKnownNotice.length <= knownBudget) {
      knownText = bareKnownNotice
    }
  }

  if (
    knownFacts.length > 0
    && forbiddenSecrets.length > 0
    && forbiddenOmitted === 0
    && knownText === ''
    && Number.isFinite(budget)
  ) {
    const reservedForbiddenBudget = Math.max(0, budget - bareKnownNotice.length - 2)
    const refitted = fitForbidden(reservedForbiddenBudget)
    forbiddenText = refitted.text
    forbiddenOmitted = refitted.omitted
    if (forbiddenOmitted === 0) {
      const separatorCost = forbiddenText ? 2 : 0
      const remainingBudget = budget - forbiddenText.length - separatorCost
      if (bareKnownNotice.length <= remainingBudget) {
        knownText = bareKnownNotice
      }
    }
  }

  const combinedText = [knownText, forbiddenText].filter(Boolean).join('\n\n')
  return { knownFacts, forbiddenSecrets, knownText, forbiddenText, combinedText }
}

function isSecretActiveForPlanningWindow(secret: StorySecret, startChapter: number): boolean {
  if (secret.visibility === 'public') return false
  const publicChapter = effectivePublicRevealChapter(secret)
  if (publicChapter !== null && publicChapter <= startChapter) return false
  return true
}

export function formatBlueprintStorySecretsBlock(
  secrets: readonly StorySecret[],
  options: {
    startChapter: number
    endChapter: number
    writingLanguage: WritingLanguage
    characters?: readonly EpistemicCharacterRef[]
    maxChars?: number
  },
): string {
  const { startChapter, endChapter, writingLanguage, characters, maxChars } = options
  const activeSecrets = secrets.filter(secret => isSecretActiveForPlanningWindow(secret, startChapter))
  if (activeSecrets.length === 0) return ''
  const budget = maxChars !== undefined && Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : Infinity
  const intro = writingLanguageText(
    writingLanguage,
    `以下是本作登记的故事秘密（影响第 ${startChapter}–${endChapter} 章规划）。仅知情范围内的角色在对应章节起才掌握真相；在角色实际知情章或全员公开章之前（即使已过计划揭晓章或仅向读者揭晓章），严禁让不知情角色在蓝图事件、心理、对话或推论中提前知晓或说破这些秘密：`,
    `Registered story secrets for planning Chapters ${startChapter}–${endChapter}. Only characters in the knowing scope know a secret starting from their designated chapter (or after a public character reveal); before then, even if a planned reveal or reader-only reveal has passed, uninformed characters MUST NOT know, deduce, or spoil it in blueprint events, dialogue, or actions:`,
  )
  const lines = activeSecrets.map(secret => {
    const safeTitle = escapePromptTag(secret.title, 'epistemic_forbidden_knowledge')
    const safeTruth = escapePromptTag(secret.truth, 'epistemic_forbidden_knowledge')
    const scope = escapePromptTag(
      storySecretKnownScopeLabel(secret, writingLanguage, characters),
      'epistemic_forbidden_knowledge',
    )
    const reveal = escapePromptTag(
      formatStorySecretRevealNotes(secret, writingLanguage),
      'epistemic_forbidden_knowledge',
    )
    const line = writingLanguageText(
      writingLanguage,
      `- 【${safeTitle}】${safeTruth}（知情范围：${scope}；${reveal}）`,
      `- [${safeTitle}] ${safeTruth} (known by: ${scope}; ${reveal})`,
    )
    return escapePromptTag(line, 'epistemic_forbidden_knowledge')
  })
  return buildBudgetedSection({
    prefix: `<epistemic_forbidden_knowledge>\n${intro}\n`,
    suffix: '\n</epistemic_forbidden_knowledge>',
    lines,
    budget,
    omittedLine: omittedCount => writingLanguageText(
      writingLanguage,
      `- （其余 ${omittedCount} 条故事秘密因长度上限已省略）`,
      `- (${omittedCount} additional story secrets omitted due to length limit)`,
    ),
  }).text
}
