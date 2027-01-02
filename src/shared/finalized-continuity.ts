import { CHARACTER_STATE_TEXT_FIELDS, type CharacterStateTextField } from './character-roster'
import {
  FinalizedKeyItemFieldError,
  FinalizedKeyItemSeparatorError,
  parseKeyItemsDelta,
  splitTopLevelItems,
  type CharacterKeyItemDelta,
} from './character-key-items-merge'
import { KEY_ITEM_NAME_RULE } from './key-item-name-rule'
import { tryNormalizeCharacterRole, type CharacterRole } from './character-role'
import { decideDerivedPatch, type CharacterFieldSnapshot, type DerivedSourceOrder } from './character-identity'
import { isFinalizedSourceIdentity, type ProjectEpoch } from './source-ref'
import type { WritingLanguage } from './writing-language'

export type FinalizedContinuityFactCategory =
  | 'character-state'
  | 'timeline'
  | 'open-thread'
  | 'plot'

export interface FinalizedSourceIdentity {
  draftId: number
  finalizationId: string
  chapterNumber: number
  contentHash: string
}

export type FinalizedProjectionStatus = 'current' | 'stale' | 'legacy'

export interface FinalizedSourceSnapshot {
  source: FinalizedSourceIdentity
  chapterTitle: string
  content: string
  projectionGeneration: number
}

export type FinalizedSourceReadResult =
  | { status: 'valid'; snapshot: FinalizedSourceSnapshot }
  | {
      status: 'legacy'
      draftId: number
      chapterNumber: number
      chapterTitle: string
      content: string
    }
  | { status: 'invalid' }

export interface FinalizedContinuityFact {
  category: FinalizedContinuityFactCategory
  entities: string[]
  statement: string
  sourceChapter: number
  evidence: string
  characterRefs?: FinalizedCharacterReference[]
}

export interface FinalizedCharacterReference {
  characterId: string
  displayNameSnapshot: string
}

export interface FinalizedCharacterStateCandidate {
  characterId?: string
  characterName: string
  field: CharacterStateTextField
  value: string
  evidence?: FinalizedCharacterEvidence
  selectionKey?: string
  displayName?: string
  rawValue?: unknown
  reason?: 'author-protected' | 'legacy-protected'
  candidateKey?: string
  source?: FinalizedSourceIdentity
  expectedFieldRevision?: number
  expectedFieldValueHash?: string
}

export interface PendingFinalizedCharacterStateCandidate extends FinalizedCharacterStateCandidate {
  candidateKey: string
  characterId: string
  source: FinalizedSourceIdentity
  expectedFieldRevision: number
  expectedFieldValueHash: string
}

export interface PendingFinalizedCharacterStateCandidateSummary {
  draftId: number
  candidateKey: string
  finalizationId: string
  characterId: string
  characterName: string
  field: CharacterStateTextField
}

export interface FinalizedCharacterStateDecisionRequest {
  draftId: number
  candidateKey: string
  characterId: string
  field: CharacterStateTextField
  expectedFieldRevision: number
  expectedFieldValueHash: string
  operationId: string
  decision: 'accept' | 'decline'
}

export interface KeyItemsReplayNotice {
  characterId: string
  characterName: string
  stoppedAtChapter: number
  stopReason: 'legacy-full-snapshot' | 'missing-quote'
  needsRecheckFromChapter: number
}

export interface FinalizedCharacterStateDecisionReceipt {
  candidateKey: string
  operationId: string
  payloadHash: string
  decision: 'accept' | 'decline'
  source: FinalizedSourceIdentity
  idempotent: boolean
  keyItemsRecheckNotices?: KeyItemsReplayNotice[]
}

export interface FinalizedCharacterEvidence { start: number; end: number; text: string }
export interface FinalizedCharacterContext extends ProjectEpoch {
  source: FinalizedSourceIdentity
  content: string
  projectionGeneration: number
  identityRevision: number
  identityStatus: 'bound' | 'legacy'
  sourceOrder: DerivedSourceOrder
  characters: Array<FinalizedCharacterReference & {
    aliases: string[]
    fields: CharacterFieldSnapshot[]
    preChapterKeyItems?: string
  }>
  authorRelations?: FinalizedAuthorRelation[]
}
export interface FinalizedAuthorRelation { sourceId: string; targetId: string; targetName: string; relation: string }
function fromReplacedFinal(context: FinalizedCharacterContext, characterId: string, field: CharacterFieldSnapshot, originProjectId?: string): boolean {
  return field.characterId === characterId && field.provenance.kind === 'derived'
    && typeof field.provenance.source?.finalizationId === 'string' && isFinalizedSourceIdentity(field.provenance.source)
    && field.provenance.source.chapterNumber === context.source.chapterNumber
    && field.provenance.source.finalizationId !== context.source.finalizationId
    && decideDerivedPatch(field, { ...field, projectId: context.projectId, epoch: context.epoch,
      baseFieldRevision: field.revision, baseValueHash: field.valueHash, baseProvenance: field.provenance,
      source: context.source, sourceOrder: context.sourceOrder }, { source: context.source, order: context.sourceOrder, originProjectId, ownerAuthoritative: false }) === 'apply-derived'
}
export function finalizedCharacterPromptCards(context: FinalizedCharacterContext, originProjectId?: string) {
  return context.characters.map(character => {
    const relationships = context.authorRelations?.filter(item => item.sourceId === character.characterId)
      .map(item => ({ targetId: item.targetId, target: item.targetName, relation: item.relation })) ?? []
    return { characterId: character.characterId, name: character.displayNameSnapshot, aliases: character.aliases,
      fields: character.fields.filter(field => !(field.field === 'recentEvents' && fromReplacedFinal(context, character.characterId, field, originProjectId)))
        .map(field => ({
          field: field.field,
          value: field.field === 'keyItems' && character.preChapterKeyItems !== undefined
            ? character.preChapterKeyItems
            : field.value,
          provenance: field.provenance,
        })),
      ...(relationships.length ? { relationships } : {}) }
  })
}
export function replacedFinalFields(context: FinalizedCharacterContext, originProjectId?: string) {
  return context.characters.flatMap(character => {
    const fields = character.fields.filter(field => fromReplacedFinal(context, character.characterId, field, originProjectId)).map(field => field.field)
    return fields.length ? [{ characterId: character.characterId, name: character.displayNameSnapshot, fields }] : []
  })
}
export const FINALIZED_NEW_CHARACTER_PROFILE_FIELDS = [
  'role',
  'gender',
  'age',
  'appearance',
  'personality',
  'background',
] as const

export type FinalizedNewCharacterProfileField = typeof FINALIZED_NEW_CHARACTER_PROFILE_FIELDS[number]

export interface FinalizedNewCharacterProfile {
  role?: CharacterRole
  gender?: string
  age?: string
  appearance?: string
  personality?: string
  background?: string
}

export const MAX_NEW_CHARACTER_PROFILE_CHARS = 100

const NEW_CHARACTER_PROFILE_TEXT_FIELDS = ['gender', 'age', 'appearance', 'personality', 'background'] as const
const NEW_CHARACTER_PROFILE_PLACEHOLDERS = new Set([
  '未知', '未提及', '不详', '无', '暂无', '待确认', '（待确认）', '(待确认)',
  'null', 'unknown', 'n/a', 'none', 'unspecified', 'not mentioned',
])

function sliceCodePoints(value: string, maxChars: number): string {
  const chars = [...value]
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join('')
}

export function parseNewCharacterProfile(raw: unknown): FinalizedNewCharacterProfile | undefined {
  if (!record(raw)) return undefined
  const profile: FinalizedNewCharacterProfile = {}
  const role = tryNormalizeCharacterRole(raw.role)
  if (role) profile.role = role
  let remaining = MAX_NEW_CHARACTER_PROFILE_CHARS
  for (const field of NEW_CHARACTER_PROFILE_TEXT_FIELDS) {
    if (remaining <= 0) break
    const value = raw[field]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || NEW_CHARACTER_PROFILE_PLACEHOLDERS.has(trimmed.toLocaleLowerCase('en-US'))) continue
    const clipped = sliceCodePoints(trimmed, remaining)
    if (!clipped) continue
    profile[field] = clipped
    remaining -= [...clipped].length
  }
  return Object.keys(profile).length > 0 ? profile : undefined
}

export type FinalizedCharacterStateValues = Partial<Record<CharacterStateTextField, string>>
export interface FinalizedCharacterStateUpdate {
  characterId: string
  currentState: FinalizedCharacterStateValues
  keyItemsDelta?: CharacterKeyItemDelta[]
  evidence: FinalizedCharacterEvidence
}
export interface FinalizedCharacterStateOccurrence {
  selectionKey: string
  displayName: string
  originalText: string
  candidateIds: string[]
  currentState: FinalizedCharacterStateValues
  keyItemsDelta?: CharacterKeyItemDelta[]
  evidence: FinalizedCharacterEvidence
  newCharacterProfile?: FinalizedNewCharacterProfile
  rawValue: unknown
  reason: 'name-only' | 'unknown-id' | 'ambiguous' | 'legacy'
}
export interface FinalizedRelationChange {
  sourceId: string
  targetId: string
  relation: string
  evidence: FinalizedCharacterEvidence
}
export interface FinalizedCharacterStateResponse {
  updates: FinalizedCharacterStateUpdate[]
  unresolved: FinalizedCharacterStateOccurrence[]
  relations: FinalizedRelationChange[]
}
export interface FinalizedRelationCandidate {
  candidateKey: string
  source: FinalizedSourceIdentity
  sourceId: string
  sourceName: string
  targetId: string
  targetName: string
  value: string
  evidence: FinalizedCharacterEvidence
  authorLinesAtCreation?: string[]
}
export interface PendingFinalizedRelationCandidate extends FinalizedRelationCandidate {
  authorRelations: string[]
}
export interface FinalizedRelationLine extends PendingFinalizedRelationCandidate {
  adoptable: boolean
  recordedOn: string[]
}
export interface FinalizedRelationDecisionRequest {
  draftId: number
  candidateKey: string
  expectedAuthorRelations: string[]
  operationId: string
  decision: 'accept' | 'decline'
}
export interface FinalizedCharacterStateCommitReceipt {
  applied: number
  unchanged: number
  candidates: FinalizedCharacterStateCandidate[]
  appliedCharacterIds?: string[]
  keyItemsRecheckNotices?: KeyItemsReplayNotice[]
}

export const CHARACTER_STATE_VALIDATION_ERROR_CODES = [
  'FINALIZED_CHARACTER_UPDATES_INVALID',
  'FINALIZED_CHARACTER_UPDATE_INVALID',
  'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
  'FINALIZED_CHARACTER_EVIDENCE_INVALID',
  'FINALIZED_CHARACTER_FIELD_INVALID',
  'FINALIZED_CHARACTER_IDENTITY_REQUIRED',
  'FINALIZED_CHARACTER_DUPLICATE_ID',
] as const

export type FinalizedCharacterValidationErrorCode = typeof CHARACTER_STATE_VALIDATION_ERROR_CODES[number]

export type FinalizedCharacterRejectionReasonKind =
  | 'updates-invalid' | 'update-invalid' | 'evidence-missing' | 'no-exact-match'
  | 'multiple-exact-matches' | 'offset-mismatch' | 'field-invalid'
  | 'separator-forbidden' | 'identity-required' | 'duplicate-id'

export interface FinalizedCharacterRejectedUpdate {
  updateIndex: number
  characterId?: string
  characterName?: string
  code: FinalizedCharacterValidationErrorCode
  reasonKind: FinalizedCharacterRejectionReasonKind
  field?: string
  detail?: string
  itemIndex?: number
  separator?: string
  rawSnippet: string
}

export type FinalizedCharacterRejectedItem = FinalizedCharacterRejectedUpdate
export interface FinalizedCharacterStateParseOptions { legacySealedReplay?: boolean }
export interface FinalizedCharacterStateParseResult extends FinalizedCharacterStateResponse {
  rejected: FinalizedCharacterRejectedUpdate[]
}
export type FinalizedCharacterStatePartialParseResult =
  | { ok: true; response: FinalizedCharacterStateResponse; rejectedItems: FinalizedCharacterRejectedItem[] }
  | { ok: false; error: Error }

export class FinalizedCharacterEvidenceError extends Error {
  constructor(
    readonly code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' | 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE' | 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
    readonly updateIndex: number,
    readonly reason: 'missing' | 'no-exact-match' | 'multiple-exact-matches' | 'offset-mismatch',
  ) { super(code) }
}

export class FinalizedCharacterValidationError extends Error {
  constructor(readonly code: FinalizedCharacterValidationErrorCode, readonly rejected: readonly FinalizedCharacterRejectedUpdate[]) {
    super(code)
  }
}

const REJECTED_BY_ERROR = new WeakMap<Error, readonly FinalizedCharacterRejectedUpdate[]>()
export function getFinalizedCharacterRejectedUpdates(error: unknown): readonly FinalizedCharacterRejectedUpdate[] | undefined {
  return error instanceof FinalizedCharacterValidationError ? error.rejected : error instanceof Error ? REJECTED_BY_ERROR.get(error) : undefined
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function isFinalizedCharacterContext(value: unknown): value is FinalizedCharacterContext {
  if (!record(value)) return false
  return typeof value.content === 'string'
    && Array.isArray(value.characters)
    && (value.identityStatus === 'bound' || value.identityStatus === 'legacy')
    && record(value.source)
    && typeof value.source.chapterNumber === 'number'
}
const EVIDENCE_PUNCT_MAP: Readonly<Record<string, string>> = {
  '“': '"', '”': '"', '"': '"', '「': '"', '」': '"', '『': '"', '』': '"',
  '‘': "'", '’': "'", "'": "'", '，': ',', ',': ',', '。': '.', '.': '.',
  '：': ':', ':': ':', '；': ';', ';': ';', '！': '!', '!': '!', '？': '?', '?': '?',
  '（': '(', '(': '(', '）': ')', ')': ')', '～': '~', '~': '~',
}
const MULTI_CHAR_PUNCT: ReadonlyArray<readonly [string, string]> = [
  ['……', '\u2026'], ['......', '\u2026'], ['...', '\u2026'], ['…', '\u2026'], ['——', '\u2014'], ['--', '\u2014'], ['—', '\u2014'],
]
const OUTER_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'],
]
const PARAGRAPH_BREAK_STICKY = /[ \t\u3000]*\r?\n(?:[ \t\u3000]*\r?\n)+[ \t\u3000]*/uy
const PARAGRAPH_BREAK_ANYWHERE = /\r?\n[ \t\u3000]*\r?\n/u
const INLINE_WS_STICKY = /(?:[ \t\u3000]+|\r?\n)/uy
const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const NO_SPACE_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
const SPACE_SEPARATED_WORD_CHAR = /^[\p{L}\p{N}\p{M}]$/u
const isSpaceSeparatedWordChar = (ch: string): boolean => SPACE_SEPARATED_WORD_CHAR.test(ch) && !NO_SPACE_CJK.test(ch)
const LATIN_WORD_EDGE_START = /^[\p{Script=Latin}0-9_]/u
const LATIN_WORD_EDGE_END = /[\p{Script=Latin}0-9_]$/u
const HAS_LATIN_OR_DIGIT = /[\p{Script=Latin}0-9]/u

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

function buildNameMatcher(name: string): (paragraphText: string) => boolean {
  if (!HAS_LATIN_OR_DIGIT.test(name)) return paragraphText => paragraphText.includes(name)
  const escaped = escapeRegExp(name.toLocaleLowerCase('en-US'))
  const left = LATIN_WORD_EDGE_START.test(name) ? '(?<![\\p{Script=Latin}0-9_])' : ''
  const right = LATIN_WORD_EDGE_END.test(name) ? '(?![\\p{Script=Latin}0-9_])' : ''
  const pattern = new RegExp(`${left}${escaped}${right}`, 'u')
  return paragraphText => pattern.test(paragraphText.toLocaleLowerCase('en-US'))
}

interface NormalizedEvidenceMap { text: string; starts: number[]; ends: number[] }
interface ContentParagraph { start: number; end: number; text: string }
interface EvidenceLocatorCache { normalized?: NormalizedEvidenceMap; paragraphs?: ContentParagraph[] }

function normalizeEvidenceTextWithMap(raw: string): NormalizedEvidenceMap {
  const chars: string[] = [], starts: number[] = [], ends: number[] = []
  let pendingSpace: { start: number; end: number } | null = null
  let lastCodePoint = ''
  const emit = (token: string, start: number, end: number) => {
    if (pendingSpace) {
      if (lastCodePoint && isSpaceSeparatedWordChar(lastCodePoint) && isSpaceSeparatedWordChar(token)) {
        chars.push(' '); starts.push(pendingSpace.start); ends.push(pendingSpace.end)
      }
      pendingSpace = null
    }
    if (token.length === 2) {
      chars.push(token[0]!, token[1]!); starts.push(start, start); ends.push(end, end)
    } else {
      chars.push(token); starts.push(start); ends.push(end)
    }
    lastCodePoint = token
  }
  for (let index = 0; index < raw.length;) {
    PARAGRAPH_BREAK_STICKY.lastIndex = index
    const para = PARAGRAPH_BREAK_STICKY.exec(raw)
    if (para) {
      const end = index + para[0].length
      pendingSpace = null
      if (chars.length && chars.at(-1) !== '\n') { chars.push('\n'); starts.push(index); ends.push(end); lastCodePoint = '\n' }
      index = end; continue
    }
    INLINE_WS_STICKY.lastIndex = index
    const ws = INLINE_WS_STICKY.exec(raw)
    if (ws) {
      const end = index + ws[0].length
      pendingSpace = pendingSpace ? { start: pendingSpace.start, end } : { start: index, end }
      index = end; continue
    }
    const multi = MULTI_CHAR_PUNCT.find(([token]) => raw.startsWith(token, index))
    if (multi) { emit(multi[1], index, index + multi[0].length); index += multi[0].length; continue }
    const ch = raw[index]!
    const mapped = EVIDENCE_PUNCT_MAP[ch]
    if (mapped !== undefined) { emit(mapped, index, index + 1); index += 1; continue }
    const code = raw.charCodeAt(index)
    if (code >= 0xD800 && code <= 0xDBFF && index + 1 < raw.length && raw.charCodeAt(index + 1) >= 0xDC00 && raw.charCodeAt(index + 1) <= 0xDFFF) {
      emit(raw.slice(index, index + 2), index, index + 2)
      index += 2; continue
    }
    emit(ch, index, index + 1); index += 1
  }
  while (chars.at(-1) === '\n') { chars.pop(); starts.pop(); ends.pop() }
  return { text: chars.join(''), starts, ends }
}

function splitContentParagraphs(content: string): ContentParagraph[] {
  const paragraphs: ContentParagraph[] = []
  let start = 0
  const add = (from: number, to: number) => { if (to > from && content.slice(from, to).trim()) paragraphs.push({ start: from, end: to, text: content.slice(from, to) }) }
  for (const match of content.matchAll(/\r?\n+/gu)) { add(start, match.index); start = match.index + match[0].length }
  add(start, content.length)
  return paragraphs
}

function unwrapOuterQuotes(value: string): string | undefined {
  for (const [open, close] of OUTER_QUOTE_PAIRS) {
    if (value.length > open.length + close.length && value.startsWith(open) && value.endsWith(close)) return value.slice(open.length, value.length - close.length).trim() || undefined
  }
  return undefined
}

function findAllExactSpans(content: string, quote: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  for (let from = 0; from <= content.length - quote.length;) {
    const found = content.indexOf(quote, from)
    if (found < 0) break
    spans.push({ start: found, end: found + quote.length }); from = found + 1
  }
  return spans
}

function findAllNormalizedSpans(content: string, contentMap: NormalizedEvidenceMap, quote: string): Array<{ start: number; end: number }> {
  const quoteMap = normalizeEvidenceTextWithMap(quote)
  if (!quoteMap.text.length || PARAGRAPH_BREAK_ANYWHERE.test(quote)) return []
  const spans: Array<{ start: number; end: number }> = [], seen = new Set<string>()
  for (let from = 0; from <= contentMap.text.length - quoteMap.text.length;) {
    const found = contentMap.text.indexOf(quoteMap.text, from)
    if (found < 0) break
    const origStart = contentMap.starts[found]!, origEnd = contentMap.ends[found + quoteMap.text.length - 1]!, key = `${origStart}:${origEnd}`
    if (!PARAGRAPH_BREAK_ANYWHERE.test(content.slice(origStart, origEnd)) && !seen.has(key)) { seen.add(key); spans.push({ start: origStart, end: origEnd }) }
    from = found + 1
  }
  return spans
}

function disambiguateSpans(
  spans: ReadonlyArray<{ start: number; end: number }>, quote: string,
  paragraphs: readonly ContentParagraph[], names: readonly string[],
): { start: number; end: number } | undefined {
  const longEnough = CJK_SCRIPT.test(quote)
    ? [...quote.replace(/[^\p{L}\p{N}]/gu, '')].length >= 8
    : (quote.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).length >= 3
  if (!names.length || !paragraphs.length || !longEnough) return undefined
  const matchers = names.map(buildNameMatcher)
  const nameHit = new Array<boolean | undefined>(paragraphs.length)
  const hasName = (idx: number): boolean => (nameHit[idx] ??= matchers.some(matches => matches(paragraphs[idx]!.text)))
  let matched: { start: number; end: number } | undefined
  let cursor = 0
  for (const span of spans) {
    while (cursor < paragraphs.length && paragraphs[cursor]!.end <= span.start) cursor += 1
    let last = -1
    for (let i = cursor; i < paragraphs.length && paragraphs[i]!.start < span.end; i += 1) last = i
    if (last < 0) continue
    let qualifies = false
    for (let p = Math.max(0, cursor - 1), end = Math.min(paragraphs.length - 1, last + 1); p <= end; p += 1) {
      if (hasName(p)) { qualifies = true; break }
    }
    if (!qualifies) continue
    if (matched !== undefined) return undefined
    matched = span
  }
  return matched
}

type EvidenceFailure = 'missing' | 'no-exact-match' | 'multiple-exact-matches' | 'offset-mismatch'
function locateEvidence(
  evidence: Record<string, unknown>, content: string,
  options: { cache?: EvidenceLocatorCache; characterNames?: readonly string[]; legacySealedReplay?: boolean } = {},
): FinalizedCharacterEvidence | EvidenceFailure {
  const { start, end, text } = evidence
  if (typeof text !== 'string' || !text.length) return 'missing'
  if (typeof start === 'number' && typeof end === 'number' && Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && end > start && end <= content.length && content.slice(start, end) === text
    && (options.legacySealedReplay || text.trim().length > 0)) return { start, end, text }
  if (!text.trim()) {
    const spans = options.legacySealedReplay && !Object.hasOwn(evidence, 'start') && !Object.hasOwn(evidence, 'end') ? findAllExactSpans(content, text) : undefined
    return spans?.length === 1 ? { start: spans[0]!.start, end: spans[0]!.end, text } : 'missing'
  }
  const hasOffsets = (Object.hasOwn(evidence, 'start') && start != null) || (Object.hasOwn(evidence, 'end') && end != null)
  const names = (options.characterNames ?? []).map(n => n.trim()).filter(Boolean)
  const paragraphs = () => options.cache ? (options.cache.paragraphs ??= splitContentParagraphs(content)) : splitContentParagraphs(content)
  const contentMap = () => options.cache ? (options.cache.normalized ??= normalizeEvidenceTextWithMap(content)) : normalizeEvidenceTextWithMap(content)
  const pick = (spans: Array<{ start: number; end: number }>, quote: string): FinalizedCharacterEvidence | 'multiple-exact-matches' | undefined => {
    if (spans.length === 1) return { start: spans[0]!.start, end: spans[0]!.end, text: content.slice(spans[0]!.start, spans[0]!.end) }
    if (spans.length < 2) return undefined
    const chosen = disambiguateSpans(spans, quote, paragraphs(), names)
    return chosen ? { start: chosen.start, end: chosen.end, text: content.slice(chosen.start, chosen.end) } : 'multiple-exact-matches'
  }
  const trimmed = text.trim()
  const direct = pick(findAllExactSpans(content, text), text)
    ?? (trimmed !== text ? pick(findAllExactSpans(content, trimmed), trimmed) : undefined)
    ?? pick(findAllNormalizedSpans(content, contentMap(), trimmed), trimmed)
  if (direct) return direct
  const unwrapped = unwrapOuterQuotes(trimmed)
  if (unwrapped) {
    const inner = pick(findAllExactSpans(content, unwrapped), unwrapped)
      ?? pick(findAllNormalizedSpans(content, contentMap(), unwrapped), unwrapped)
    if (inner) return inner
  }
  return hasOffsets ? 'offset-mismatch' : 'no-exact-match'
}

const EVIDENCE_FAILURE_CODE = {
  missing: 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
  'no-exact-match': 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
  'multiple-exact-matches': 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
  'offset-mismatch': 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
} as const

const JSON_VALUE_END_CHAR = /^["}\]0-9el]$/u

function stripTrailingCommas(jsonText: string): string {
  let out = '', inString = false, escaped = false, lastToken = ''
  for (let i = 0; i < jsonText.length; i += 1) {
    const ch = jsonText[i]!
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') { inString = false; lastToken = '"' }
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === ',') {
      let next = i + 1
      while (next < jsonText.length && /\s/u.test(jsonText[next]!)) next += 1
      if ((jsonText[next] === '}' || jsonText[next] === ']') && JSON_VALUE_END_CHAR.test(lastToken)) continue
    }
    out += ch
    if (!/\s/u.test(ch)) lastToken = ch
  }
  return out
}

interface ScanWorkBudget { remaining: number; exceeded: boolean }
function chargeScanBudget(budget: ScanWorkBudget, units: number): boolean {
  if (budget.exceeded || budget.remaining < units) { budget.exceeded = true; budget.remaining = 0; return false }
  budget.remaining -= units
  return true
}

function findBalancedJsonEnd(source: string, start: number, budget: ScanWorkBudget): number | undefined {
  const closers: string[] = []
  let inString = false, escaped = false
  for (let i = start; i < source.length; i += 1) {
    if (!chargeScanBudget(budget, 1)) return undefined
    const ch = source[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') closers.push(ch === '{' ? '}' : ']')
    else if (ch === '}' || ch === ']') {
      if (closers.pop() !== ch) return undefined
      if (closers.length === 0) return i
    }
  }
  return undefined
}

function tryParseJsonLoose(text: string): { ok: true; value: unknown } | { ok: false; error: unknown } {
  try { return { ok: true, value: JSON.parse(text) } } catch (strictError) {
    const cleaned = stripTrailingCommas(text)
    if (cleaned !== text) {
      try { return { ok: true, value: JSON.parse(cleaned) } } catch { return { ok: false, error: strictError } }
    }
    return { ok: false, error: strictError }
  }
}

const normalizeEmptyEnvelope = (value: unknown): unknown =>
  Array.isArray(value) && value.length === 0 ? { updates: [] } : value

const CODE_FENCE_OPEN_STICKY = /(`{3,})(?:json(?![a-z0-9_-]))?\s*/iuy

function findCodeFenceBlock(
  source: string, openStart: number, budget: ScanWorkBudget,
): { body: string; start: number; end: number } | undefined {
  CODE_FENCE_OPEN_STICKY.lastIndex = openStart
  const open = CODE_FENCE_OPEN_STICKY.exec(source)
  if (!open) return undefined
  const marker = open[1]!
  const bodyStart = openStart + open[0].length
  let searchFrom = bodyStart
  const first = source[bodyStart]
  if (first === '{' || first === '[') {
    const jsonEnd = findBalancedJsonEnd(source, bodyStart, budget)
    if (budget.exceeded) return undefined
    if (jsonEnd !== undefined) {
      let pos = jsonEnd + 1
      while (pos < source.length && /\s/u.test(source[pos]!)) pos += 1
      if (source.startsWith(marker, pos)) return { body: source.slice(bodyStart, jsonEnd + 1), start: openStart, end: pos + marker.length }
      searchFrom = pos
    }
  }
  const close = source.indexOf(marker, searchFrom)
  if (close === -1) return undefined
  return { body: source.slice(bodyStart, close).trim(), start: openStart, end: close + marker.length }
}

const THINK_LEADING_STICKY = /\s*<think>[\s\S]*?<\/think>\s*/iuy
const THINK_OPEN_LEADING_STICKY = /\s*<think>/iuy
const THINK_OPEN_STICKY = /<think>/iuy
const THINK_OPEN_GLOBAL = /<think>/giu
const THINK_CLOSE_GLOBAL = /<\/think>/giu
const STRUCTURAL_GLOBAL = /```|[{[]/gu

function stripOuterThinking(text: string, budget: ScanWorkBudget): string | undefined {
  const trimmed = text.trim()
  const lastContainerIndex = Math.max(trimmed.lastIndexOf('{'), trimmed.lastIndexOf('['))
  let offset = 0, openIndex = -1, structuralIndex = -1
  for (;;) {
    THINK_LEADING_STICKY.lastIndex = offset
    const leading = THINK_LEADING_STICKY.exec(trimmed)
    if (leading) { offset += leading[0].length; continue }
    THINK_OPEN_LEADING_STICKY.lastIndex = offset
    if (THINK_OPEN_LEADING_STICKY.test(trimmed)) return ''
    THINK_CLOSE_GLOBAL.lastIndex = offset
    const closeMatch = THINK_CLOSE_GLOBAL.exec(trimmed)
    if (!closeMatch) break
    if (openIndex < offset) { THINK_OPEN_GLOBAL.lastIndex = offset; openIndex = THINK_OPEN_GLOBAL.exec(trimmed)?.index ?? Infinity }
    if (structuralIndex < offset) { STRUCTURAL_GLOBAL.lastIndex = offset; structuralIndex = STRUCTURAL_GLOBAL.exec(trimmed)?.index ?? Infinity }
    if (closeMatch.index < openIndex && closeMatch.index < structuralIndex) {
      const nextOffset = closeMatch.index + closeMatch[0].length
      if (nextOffset <= lastContainerIndex) { offset = nextOffset; continue }
    }
    break
  }
  const current = trimmed.slice(offset).trim()
  if (!/<think>/iu.test(current)) return current
  let out = ''
  for (let i = 0; i < current.length;) {
    if (current.startsWith('```', i)) {
      const fence = findCodeFenceBlock(current, i, budget)
      if (budget.exceeded) return undefined
      if (!fence) { out += current.slice(i); break }
      out += current.slice(i, fence.end); i = fence.end; continue
    }
    const ch = current[i]!
    if (ch === '{' || ch === '[') {
      const end = findBalancedJsonEnd(current, i, budget)
      if (budget.exceeded) return undefined
      if (end === undefined) {
        if (ch === '{') { out += current.slice(i); break }
        out += ch; i += 1; continue
      }
      if (ch === '{') { out += current.slice(i, end + 1); i = end + 1; continue }
      if (!chargeScanBudget(budget, end - i + 1)) return undefined
      const slice = current.slice(i, end + 1)
      if (tryParseJsonLoose(slice).ok) { out += slice; i = end + 1; continue }
      out += ch; i += 1; continue
    }
    THINK_OPEN_STICKY.lastIndex = i
    if (THINK_OPEN_STICKY.exec(current)) {
      THINK_CLOSE_GLOBAL.lastIndex = i + 7
      const close = THINK_CLOSE_GLOBAL.exec(current)
      if (!close) break
      i = close.index + close[0].length; continue
    }
    out += ch; i += 1
  }
  return out.trim()
}

const isShortPrimitiveArray = (value: unknown): value is Array<number | string> =>
  Array.isArray(value)
  && value.length <= 8
  && value.every(item => typeof item === 'number' || (typeof item === 'string' && item.length <= 32))

const JSON_LIKE_OBJECT_TOKEN = /[":]/u
const JSON_CONTAINER_CHAR = /[{[]/u
interface LooseJsonValue { value: unknown; start: number; end: number }
type LooseJsonScanResult = { ok: true; found: LooseJsonValue[]; unclosedBrackets: number[] } | { ok: false }

function scanLooseJsonValues(source: string, budget: ScanWorkBudget): LooseJsonScanResult {
  const found: LooseJsonValue[] = [], unclosedBrackets: number[] = []
  const isNestedBracketStart = (pos: number): boolean => {
    let i = pos + 1
    while (i < source.length && /\s/u.test(source[i]!)) i += 1
    return source[i] === '{' || source[i] === '['
  }
  let nextObj = -2, nextArr = -2
  for (let from = 0; from < source.length;) {
    if (budget.exceeded || budget.remaining <= 0) { budget.exceeded = true; return { ok: false } }
    if (nextObj !== -1 && nextObj < from) nextObj = source.indexOf('{', from)
    if (nextArr !== -1 && nextArr < from) nextArr = source.indexOf('[', from)
    const start = nextArr === -1 ? nextObj : nextObj === -1 ? nextArr : Math.min(nextObj, nextArr)
    if (start === -1) break
    const end = findBalancedJsonEnd(source, start, budget)
    if (budget.exceeded) return { ok: false }
    if (end === undefined) {
      if (source[start] === '{' || isNestedBracketStart(start)) return { ok: false }
      unclosedBrackets.push(start); from = start + 1; continue
    }
    if (!chargeScanBudget(budget, end - start + 1)) return { ok: false }
    const slice = source.slice(start, end + 1)
    const parsed = tryParseJsonLoose(slice)
    if (parsed.ok) { found.push({ value: parsed.value, start, end }); from = end + 1; continue }
    if (source[start] === '{') {
      if (JSON_LIKE_OBJECT_TOKEN.test(slice)) return { ok: false }
    } else {
      const objIdx = slice.indexOf('{')
      if (isNestedBracketStart(start) || (objIdx !== -1 && JSON_LIKE_OBJECT_TOKEN.test(slice.slice(objIdx + 1)))) {
        return { ok: false }
      }
    }
    from = end + 1
  }
  return { ok: true, found, unclosedBrackets }
}

function extractEnvelopeCandidates(
  source: string, budget: ScanWorkBudget, directFailure?: { ok: false; error: unknown },
): { ok: true; value: unknown } | { ok: false; error: unknown } {
  const direct = directFailure ?? tryParseJsonLoose(source)
  if (direct.ok) return { ok: true, value: normalizeEmptyEnvelope(direct.value) }
  const fencedCandidates: Array<{ value: unknown; start: number; end: number }> = []
  for (let pos = 0; pos < source.length;) {
    const open = source.indexOf('```', pos)
    if (open === -1) break
    let skipped = false
    for (let bracePos = pos; bracePos < open;) {
      const brace = source.indexOf('{', bracePos)
      if (brace === -1 || brace > open) break
      const end = findBalancedJsonEnd(source, brace, budget)
      if (budget.exceeded) return { ok: false, error: direct.error }
      if (end === undefined) { bracePos = brace + 1; continue }
      if (end > open) {
        if (!chargeScanBudget(budget, end - brace + 1)) return { ok: false, error: direct.error }
        if (tryParseJsonLoose(source.slice(brace, end + 1)).ok) { pos = end + 1; skipped = true; break }
        bracePos = brace + 1; continue
      }
      bracePos = end + 1
    }
    if (skipped) continue
    const fence = findCodeFenceBlock(source, open, budget)
    if (budget.exceeded) return { ok: false, error: direct.error }
    if (!fence) break
    pos = fence.end
    if (!fence.body) continue
    if (!chargeScanBudget(budget, fence.body.length + 1)) return { ok: false, error: direct.error }
    const parsed = tryParseJsonLoose(fence.body)
    if (parsed.ok) {
      fencedCandidates.push({ value: parsed.value, start: fence.start, end: fence.end })
      if (fencedCandidates.length > 1) return { ok: false, error: direct.error }
    } else if (JSON_CONTAINER_CHAR.test(fence.body)) return { ok: false, error: direct.error }
  }
  if (fencedCandidates.length === 1) {
    const onlyFence = fencedCandidates[0]!
    const outsideScan = scanLooseJsonValues(`${source.slice(0, onlyFence.start)}\n${source.slice(onlyFence.end)}`, budget)
    if (!outsideScan.ok) return { ok: false, error: direct.error }
    const isUpdatesEnvelope = record(onlyFence.value) && Array.isArray(onlyFence.value.updates)
    const outsideHarmless = isUpdatesEnvelope
      ? outsideScan.found.every(item => isShortPrimitiveArray(item.value))
      : !outsideScan.unclosedBrackets.length && outsideScan.found.every(item => isShortPrimitiveArray(item.value) && item.value.length > 0)
    return outsideHarmless ? { ok: true, value: normalizeEmptyEnvelope(onlyFence.value) } : { ok: false, error: direct.error }
  }
  const scan = scanLooseJsonValues(source, budget)
  if (!scan.ok) return { ok: false, error: direct.error }
  const objects = scan.found.filter((entry): entry is LooseJsonValue & { value: Record<string, unknown> } => record(entry.value))
  if (scan.unclosedBrackets.length > 0) {
    if (objects.length !== 1) return { ok: false, error: direct.error }
    const only = objects[0]!
    if (!Array.isArray(only.value.updates) || !scan.found.every(item => item === only || isShortPrimitiveArray(item.value))) {
      return { ok: false, error: direct.error }
    }
    const leadingBrackets = scan.unclosedBrackets.filter(pos => pos < only.start)
    if (leadingBrackets.length > 0 && /^\s*,/u.test(source.slice(only.end + 1))) return { ok: false, error: direct.error }
    for (const bracketPos of leadingBrackets) {
      if (!chargeScanBudget(budget, only.end - bracketPos + 1) || tryParseJsonLoose(`${source.slice(bracketPos, only.end + 1)}]`).ok) {
        return { ok: false, error: direct.error }
      }
    }
    return { ok: true, value: only.value }
  }
  if (scan.found.length === 1) return record(scan.found[0]!.value) ? { ok: true, value: scan.found[0]!.value } : { ok: false, error: direct.error }
  if (objects.length === 1) {
    const only = objects[0]!
    if (Array.isArray(only.value.updates) && scan.found.every(item => item === only || isShortPrimitiveArray(item.value))) return { ok: true, value: only.value }
    if (Object.keys(only.value).length === 0 && scan.found.every(item => item === only || (isShortPrimitiveArray(item.value) && item.value.length > 0))) return { ok: true, value: only.value }
  }
  return { ok: false, error: direct.error }
}

function extractFinalizedCharacterEnvelope(content: string): unknown {
  const trimmed = content.trim()
  const direct = tryParseJsonLoose(trimmed)
  if (direct.ok) return normalizeEmptyEnvelope(direct.value)
  const budget: ScanWorkBudget = { remaining: Math.max(65_536, trimmed.length * 8), exceeded: false }
  const outer = stripOuterThinking(trimmed, budget)
  if (outer !== undefined && !budget.exceeded) {
    const extracted = extractEnvelopeCandidates(outer, budget, outer === trimmed ? direct : undefined)
    if (extracted.ok) return extracted.value
  }
  throw direct.error instanceof SyntaxError ? direct.error : new SyntaxError('Malformed finalized character JSON')
}

function rejectedSnippetOf(value: unknown): string {
  let raw: string
  try { raw = JSON.stringify(value) ?? String(value) } catch {
    try { raw = String(value) } catch { raw = '[unserializable]' }
  }
  const collapsed = raw.replace(/[\r\n\t]+/gu, ' ').trim()
  const chars = [...collapsed]
  return chars.length <= 240 ? collapsed : `${chars.slice(0, 240).join('')}…`
}

function normalizeEvidenceObject(input: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = Object.hasOwn(input, 'evidence') ? input.evidence : input.quote
  if (typeof raw === 'string') return { text: raw }
  if (!record(raw)) return undefined
  return typeof raw.text !== 'string' && typeof raw.quote === 'string' ? { ...raw, text: raw.quote } : raw
}

type AliasedStringResult = { ok: true; value: string } | { ok: false; values: string[] }
function readAliasedString(input: Record<string, unknown>, primary: string, aliases: readonly string[]): AliasedStringResult {
  let firstRaw: string | undefined, firstTrimmed: string | undefined
  const distinct: string[] = []
  for (const key of [primary, ...aliases]) {
    if (!Object.hasOwn(input, key) || typeof input[key] !== 'string') continue
    const trimmed = input[key].trim()
    if (!trimmed) continue
    if (firstTrimmed === undefined) { firstRaw = input[key]; firstTrimmed = trimmed; distinct.push(trimmed) }
    else if (trimmed !== firstTrimmed && !distinct.includes(trimmed)) distinct.push(trimmed)
  }
  if (distinct.length > 1) return { ok: false, values: distinct }
  if (firstRaw !== undefined) return { ok: true, value: firstRaw }
  return { ok: true, value: Object.hasOwn(input, primary) && typeof input[primary] === 'string' ? input[primary] : '' }
}

type NormalizedStateField = { ok: true; kind: 'omit' } | { ok: true; kind: 'value'; value: string } | { ok: false }
function normalizeStateFieldValue(field: CharacterStateTextField, rawValue: unknown): NormalizedStateField {
  if (rawValue == null) return { ok: true, kind: 'omit' }
  if (typeof rawValue === 'string') return { ok: true, kind: 'value', value: rawValue }
  if (Array.isArray(rawValue) && rawValue.every(item => typeof item === 'string')) {
    const parts = rawValue.map(item => item.trim()).filter(Boolean)
    if (!parts.length) return { ok: true, kind: 'omit' }
    const zh = parts.some(part => CJK_SCRIPT.test(part))
    const value = parts.join(field === 'keyItems' ? (zh ? '、' : ', ') : (zh ? '；' : '; '))
    if (field === 'keyItems') {
      const split = splitTopLevelItems(value)
      if (split.length !== parts.length || split.some((part, index) => part !== parts[index])) return { ok: false }
    }
    return { ok: true, kind: 'value', value }
  }
  return { ok: false }
}

type ExtractedCurrentState =
  | { ok: true; currentState: FinalizedCharacterStateValues; rawState: Record<string, unknown> }
  | { ok: false; kind: 'missing' | 'invalid' }
  | { ok: false; kind: 'conflict' | 'invalid-field'; field: CharacterStateTextField }

function extractNormalizedCurrentState(input: Record<string, unknown>, legacySealedReplay: boolean): ExtractedCurrentState {
  const nestedSource = record(input.currentState) ? input.currentState : undefined
  if (!nestedSource && input.currentState != null) return { ok: false, kind: 'invalid' }
  const entries: Array<[CharacterStateTextField, string]> = []
  let hasFlatField = false
  for (const field of CHARACTER_STATE_TEXT_FIELDS) {
    const nestedRaw = nestedSource && Object.hasOwn(nestedSource, field) ? nestedSource[field] : undefined
    const hasFlatKey = !legacySealedReplay && Object.hasOwn(input, field)
    if (hasFlatKey) hasFlatField = true
    const flatRaw = hasFlatKey ? input[field] : undefined
    if (nestedRaw == null && flatRaw == null) continue
    const nestedNorm = nestedRaw != null ? normalizeStateFieldValue(field, nestedRaw) : undefined
    if (nestedNorm && !nestedNorm.ok) return { ok: false, kind: 'invalid-field', field }
    const flatNorm = flatRaw != null ? normalizeStateFieldValue(field, flatRaw) : undefined
    if (flatNorm && !flatNorm.ok) return { ok: false, kind: 'invalid-field', field }
    if (nestedNorm && flatNorm) {
      if (nestedNorm.kind !== flatNorm.kind || (nestedNorm.kind === 'value' && flatNorm.kind === 'value' && nestedNorm.value !== flatNorm.value)) {
        return { ok: false, kind: 'conflict', field }
      }
      if (nestedNorm.kind === 'value') entries.push([field, nestedNorm.value])
      continue
    }
    const chosen = nestedNorm ?? flatNorm!
    if (chosen.kind === 'value') entries.push([field, chosen.value])
  }
  if (!nestedSource && !hasFlatField && input.keyItemsDelta == null) return { ok: false, kind: 'missing' }
  return { ok: true, currentState: Object.fromEntries(entries) as FinalizedCharacterStateValues, rawState: nestedSource ?? {} }
}

const isMatchingChapter = (value: unknown, expected: number): boolean =>
  value === expected || (typeof value === 'string' && value.trim() === String(expected))

const splitRecentEventClauses = (value: string): string[] => value.split(/[；;。]+/u).map(part => part.trim()).filter(Boolean)
const normalizeRecentEventClause = (clause: string): string => clause.replace(/[.]+$/u, '').replace(/\s+/gu, ' ').trim()

function mergeRecentEvents(previous: string, incoming: string): string {
  const a = previous.trim(), b = incoming.trim()
  if (!a) return incoming
  if (!b) return previous
  let lastKey = splitRecentEventClauses(a).map(normalizeRecentEventClause).filter(Boolean).at(-1) ?? ''
  const nextClauses = splitRecentEventClauses(b)
  const additions = nextClauses.filter(clause => {
    const key = normalizeRecentEventClause(clause)
    if (!key || key === lastKey) return false
    lastKey = key
    return true
  })
  if (!additions.length) return previous
  const left = a.replace(/[；;。.]+$/u, '')
  const sep = CJK_SCRIPT.test(left) || CJK_SCRIPT.test(b) ? '；' : '; '
  const right = additions.length === nextClauses.length ? b : additions.join(sep)
  return left ? `${left}${sep}${right}` : right
}

interface CollectedCharacterUpdate {
  updateIndex: number
  update: FinalizedCharacterStateUpdate
  idMeta: { characterId?: string; characterName?: string }
  rawInput: unknown
}

type SameChapterMergeResult =
  | { ok: true; update: FinalizedCharacterStateUpdate }
  | { ok: false; conflictEntry: CollectedCharacterUpdate }

function mergeSameChapterGroup(entries: readonly CollectedCharacterUpdate[]): SameChapterMergeResult {
  if (entries.length === 1) return { ok: true, update: entries[0]!.update }
  const ordered = [...entries].sort((a, b) => a.update.evidence.start - b.update.evidence.start || a.update.evidence.end - b.update.evidence.end)
  const activeByField: Partial<Record<CharacterStateTextField, { end: number; value: string; entry: CollectedCharacterUpdate }>> = {}
  let firstItemEntry: CollectedCharacterUpdate | undefined
  const mergedState: FinalizedCharacterStateValues = {}
  let keyItemsDelta: CharacterKeyItemDelta[] | undefined
  for (const item of ordered) {
    const { update } = item
    if (Object.hasOwn(update.currentState, 'keyItems') || Boolean(update.keyItemsDelta?.length)) {
      if (firstItemEntry) return { ok: false, conflictEntry: firstItemEntry.updateIndex > item.updateIndex ? firstItemEntry : item }
      firstItemEntry = item
    }
    for (const field of CHARACTER_STATE_TEXT_FIELDS) {
      if (!Object.hasOwn(update.currentState, field)) continue
      const rawValue = update.currentState[field]!
      if (field === 'recentEvents') {
        mergedState.recentEvents = mergedState.recentEvents !== undefined ? mergeRecentEvents(mergedState.recentEvents, rawValue) : rawValue
        continue
      }
      const trimmed = rawValue.trim()
      if (trimmed) {
        const active = activeByField[field]
        if (active && update.evidence.start < active.end) {
          if (trimmed !== active.value) return { ok: false, conflictEntry: active.entry.updateIndex > item.updateIndex ? active.entry : item }
          if (update.evidence.end > active.end) { active.end = update.evidence.end; active.entry = item }
        } else activeByField[field] = { end: update.evidence.end, value: trimmed, entry: item }
      }
      if (!trimmed && mergedState[field]?.trim()) continue
      mergedState[field] = rawValue
    }
    if (update.keyItemsDelta?.length) keyItemsDelta = update.keyItemsDelta
  }
  const last = ordered[ordered.length - 1]!
  return { ok: true, update: { characterId: last.update.characterId, currentState: mergedState, ...(keyItemsDelta?.length ? { keyItemsDelta } : {}), evidence: last.update.evidence } }
}

function parseRelationChanges(input: unknown, context: FinalizedCharacterContext, cache: EvidenceLocatorCache, legacySealedReplay: boolean): FinalizedRelationChange[] {
  if (!Array.isArray(input) || context.identityStatus !== 'bound') return []
  const resolve = (ref: unknown) => {
    if (typeof ref !== 'string' || !ref) return undefined
    const byId = context.characters.find(item => item.characterId === ref)
    const named = byId ? [byId] : context.characters.filter(item => item.displayNameSnapshot === ref || item.aliases.includes(ref))
    return named.length === 1 && context.characters.filter(item => item.displayNameSnapshot === named[0].displayNameSnapshot).length === 1 ? named[0] : undefined
  }
  const authorWording = (sourceId: string, targetId: string, relation: string) => !!context.authorRelations?.some(line => line.relation === relation
    && (line.sourceId === sourceId && line.targetId === targetId || line.sourceId === targetId && line.targetId === sourceId))
  const byPair = new Map<string, FinalizedRelationChange>()
  for (const item of input) {
    if (!record(item)) continue
    const rawEvidence = normalizeEvidenceObject(item)
    if (!rawEvidence) continue
    const source = resolve(item.source), target = resolve(item.target)
    const relation = typeof item.relation === 'string' ? item.relation.trim() : ''
    if (!source || !target || source === target || !relation
      || relation.length > 80 && !authorWording(source.characterId, target.characterId, relation)) continue
    const evidence = locateEvidence(rawEvidence, context.content, { cache, characterNames: [source.displayNameSnapshot, ...source.aliases, target.displayNameSnapshot, ...target.aliases], legacySealedReplay })
    if (typeof evidence === 'string') continue
    byPair.set(JSON.stringify([source.characterId, target.characterId]), { sourceId: source.characterId, targetId: target.characterId, relation, evidence })
  }
  return [...byPair.values()]
}

const KNOWN_RAW_STATE_KEYS: ReadonlySet<string> = new Set<string>([...CHARACTER_STATE_TEXT_FIELDS, 'updatedAtChapter'])
const KNOWN_UPDATE_KEYS: ReadonlySet<string> = new Set<string>([
  'characterId', 'character_id', 'id', 'name', 'characterName', 'character_name',
  'currentState', 'keyItemsDelta', 'evidence', 'quote', 'newCharacterProfile', 'updatedAtChapter', ...CHARACTER_STATE_TEXT_FIELDS,
])

const UNKNOWN_VALUE_MAX_DEPTH = 64
const UNKNOWN_VALUE_MAX_NODES = 1_024
type UnknownValueInspection = 'empty' | 'populated' | 'limit-exceeded'

function inspectUnknownValue(root: unknown): UnknownValueInspection {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
  let visited = 0
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!
    if (value == null) continue
    if (typeof value === 'string') { if (value.trim().length > 0) return 'populated'; continue }
    if (Array.isArray(value)) { if (value.length > 0) return 'populated'; continue }
    if (record(value)) {
      const entries = Object.values(value)
      if (!entries.length) continue
      if (depth >= UNKNOWN_VALUE_MAX_DEPTH) return 'limit-exceeded'
      visited += entries.length
      if (visited > UNKNOWN_VALUE_MAX_NODES) return 'limit-exceeded'
      for (const entry of entries) stack.push({ value: entry, depth: depth + 1 })
      continue
    }
    return 'populated'
  }
  return 'empty'
}

interface FinalizedCharacterStateCoreResult {
  result: FinalizedCharacterStateParseResult
  rejectedCharacterIds: Set<string>
}

function parseFinalizedCharacterStateCore(
  content: string,
  context: FinalizedCharacterContext,
  options?: FinalizedCharacterStateParseOptions,
): FinalizedCharacterStateCoreResult {
  const legacySealedReplay = options?.legacySealedReplay === true
  const parsed = extractFinalizedCharacterEnvelope(content)
  if (!record(parsed) || !Array.isArray(parsed.updates) || parsed.updates.length > 1_000) {
    const detail = !record(parsed) ? 'root must be a JSON object' : !Array.isArray(parsed.updates) ? 'updates must be an array' : 'updates exceeds maximum length'
    return {
      result: { updates: [], unresolved: [], relations: [], rejected: [{ updateIndex: -1, code: 'FINALIZED_CHARACTER_UPDATES_INVALID', reasonKind: 'updates-invalid', field: 'updates', detail, rawSnippet: rejectedSnippetOf(parsed) }] },
      rejectedCharacterIds: new Set<string>(),
    }
  }
  const cache: EvidenceLocatorCache = {}
  const result: FinalizedCharacterStateParseResult = { updates: [], unresolved: [], relations: parseRelationChanges(parsed.relations, context, cache, legacySealedReplay), rejected: [] }
  const groupedByCharacterId = new Map<string, CollectedCharacterUpdate[]>()
  const rejectedCharacterIds = new Set<string>()
  const updateQuarantinedIds = new Set<string>()

  for (const [index, input] of parsed.updates.entries()) {
    const pushRejected = (
      code: FinalizedCharacterValidationErrorCode, reasonKind: FinalizedCharacterRejectionReasonKind,
      meta: Partial<Pick<FinalizedCharacterRejectedUpdate, 'characterId' | 'characterName' | 'field' | 'detail' | 'itemIndex' | 'separator'>>,
    ) => {
      if (meta.characterId) {
        rejectedCharacterIds.add(meta.characterId)
        updateQuarantinedIds.add(meta.characterId)
      }
      result.rejected.push({ updateIndex: index, code, reasonKind, ...meta, rawSnippet: rejectedSnippetOf(input) })
    }

    if (!record(input)) { pushRejected('FINALIZED_CHARACTER_UPDATE_INVALID', 'update-invalid', { detail: 'update entry must be an object' }); continue }
    let characterId = typeof input.characterId === 'string' ? input.characterId : ''
    let originalText = typeof input.name === 'string' ? input.name : ''
    if (!legacySealedReplay) {
      const idResult = readAliasedString(input, 'characterId', ['character_id', 'id'])
      const nameResult = readAliasedString(input, 'name', ['characterName', 'character_name'])
      if (!idResult.ok) {
        const hintName = nameResult.ok ? nameResult.value.trim() || undefined : undefined
        const knownConflicting = context.identityStatus === 'bound'
          ? idResult.values.flatMap(id => {
            const candidate = context.characters.find(item => item.characterId === id)
            return candidate ? [candidate] : []
          })
          : []
        const matchedCandidates = hintName
          ? knownConflicting.filter(candidate => candidate.displayNameSnapshot === hintName || candidate.aliases.includes(hintName))
          : []
        if (matchedCandidates.length === 1) {
          pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', {
            characterId: matchedCandidates[0]!.characterId,
            ...(hintName ? { characterName: hintName } : {}),
            field: 'characterId',
            detail: 'conflicting character identity aliases',
          })
        } else {
          for (const conflictingId of idResult.values) updateQuarantinedIds.add(conflictingId)
          if (knownConflicting.length > 0) {
            const rawSnippet = rejectedSnippetOf(input)
            for (const conflicting of knownConflicting) {
              result.rejected.push({
                updateIndex: index,
                code: 'FINALIZED_CHARACTER_FIELD_INVALID',
                reasonKind: 'field-invalid',
                characterId: conflicting.characterId,
                characterName: conflicting.displayNameSnapshot,
                field: 'characterId',
                detail: 'conflicting character identity aliases',
                rawSnippet,
              })
            }
          } else {
            pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...(hintName ? { characterName: hintName } : {}), field: 'characterId', detail: 'conflicting character identity aliases' })
          }
        }
        continue
      }
      characterId = idResult.value.trim()
      if (!nameResult.ok) {
        pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...(characterId ? { characterId } : {}), field: 'name', detail: 'conflicting character name aliases' })
        continue
      }
      originalText = nameResult.value
    }
    const character = context.identityStatus === 'bound' ? context.characters.find(item => item.characterId === characterId) : undefined
    const sharedLabel = Boolean(character && context.characters.filter(item => item.displayNameSnapshot === character.displayNameSnapshot).length > 1)
    const resolvedName = (character && !sharedLabel ? character.displayNameSnapshot : originalText.trim() || character?.displayNameSnapshot) || undefined
    const idMeta = { ...(characterId ? { characterId } : {}), ...(resolvedName ? { characterName: resolvedName } : {}) }

    const extractedState = extractNormalizedCurrentState(input, legacySealedReplay)
    if (!extractedState.ok) {
      if (extractedState.kind === 'conflict') pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: `currentState.${extractedState.field}`, detail: `conflicting nested and flat "${extractedState.field}"` })
      else if (extractedState.kind === 'invalid-field') pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: `currentState.${extractedState.field}`, detail: 'invalid field value type' })
      else pushRejected('FINALIZED_CHARACTER_UPDATE_INVALID', 'update-invalid', { ...idMeta, field: 'currentState', detail: extractedState.kind === 'missing' ? 'missing currentState' : 'currentState must be an object' })
      continue
    }
    const { currentState, rawState } = extractedState

    if (Object.hasOwn(rawState, 'updatedAtChapter') && rawState.updatedAtChapter != null
      && !isMatchingChapter(rawState.updatedAtChapter, context.source.chapterNumber)) {
      pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: 'currentState.updatedAtChapter', detail: `updatedAtChapter must equal ${context.source.chapterNumber}` })
      continue
    }
    if (!legacySealedReplay && Object.hasOwn(input, 'updatedAtChapter') && input.updatedAtChapter != null
      && !isMatchingChapter(input.updatedAtChapter, context.source.chapterNumber)) {
      pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: 'updatedAtChapter', detail: `updatedAtChapter must equal ${context.source.chapterNumber}` })
      continue
    }

    let keyItemsDelta: CharacterKeyItemDelta[] | undefined
    try { keyItemsDelta = parseKeyItemsDelta(input.keyItemsDelta, index, legacySealedReplay ? { legacySealedReplay: true } : undefined) } catch (error) {
      if (error instanceof FinalizedKeyItemSeparatorError) pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'separator-forbidden', { ...idMeta, field: `keyItemsDelta[${error.itemIndex}].item`, itemIndex: error.itemIndex, separator: error.separator, detail: `forbidden separator ${JSON.stringify(error.separator)}` })
      else if (error instanceof FinalizedKeyItemFieldError) pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: error.field, ...(error.itemIndex >= 0 ? { itemIndex: error.itemIndex } : {}), detail: error.detail })
      else pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: 'keyItemsDelta', detail: 'invalid keyItemsDelta' })
      continue
    }
    if (!legacySealedReplay) {
      const unknownStateKey = Object.keys(rawState).find(key => !KNOWN_RAW_STATE_KEYS.has(key) && inspectUnknownValue(rawState[key]) !== 'empty')
      if (unknownStateKey) {
        pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: `currentState.${unknownStateKey}`, detail: `unsupported state field "${unknownStateKey}"` })
        continue
      }
      const unknownInputKey = Object.keys(input).find(key => !KNOWN_UPDATE_KEYS.has(key) && inspectUnknownValue(input[key]) !== 'empty')
      if (unknownInputKey) {
        pushRejected('FINALIZED_CHARACTER_FIELD_INVALID', 'field-invalid', { ...idMeta, field: unknownInputKey, detail: `unsupported update field "${unknownInputKey}"` })
        continue
      }
    }
    if (!Object.keys(currentState).length && !keyItemsDelta) continue

    const rawEvidence = normalizeEvidenceObject(input)
    if (!rawEvidence) { pushRejected('FINALIZED_CHARACTER_EVIDENCE_MISSING', 'evidence-missing', { ...idMeta, field: 'evidence', detail: 'missing evidence' }); continue }
    const characterNames = character && !sharedLabel
      ? [character.displayNameSnapshot, ...character.aliases]
      : originalText.trim() ? [originalText.trim()] : []
    const exactEvidence = locateEvidence(rawEvidence, context.content, { cache, characterNames, legacySealedReplay })
    if (typeof exactEvidence === 'string') {
      const reasonKind: FinalizedCharacterRejectionReasonKind = exactEvidence === 'missing' ? 'evidence-missing' : exactEvidence
      pushRejected(EVIDENCE_FAILURE_CODE[exactEvidence], reasonKind, { ...idMeta, field: 'evidence.text', detail: exactEvidence })
      continue
    }

    if (!character || sharedLabel) {
      if (!originalText.trim() && !characterId) { pushRejected('FINALIZED_CHARACTER_IDENTITY_REQUIRED', 'identity-required', { field: 'characterId', detail: 'both characterId and name are empty' }); continue }
      const newCharacterProfile = character ? undefined : parseNewCharacterProfile(input.newCharacterProfile)
      result.unresolved.push({ selectionKey: `update:${index}`, displayName: originalText.trim() ? originalText : character?.displayNameSnapshot ?? originalText, originalText,
        candidateIds: context.characters.filter(item => item.characterId === characterId || sharedLabel && item.displayNameSnapshot === character?.displayNameSnapshot
          || item.displayNameSnapshot === originalText || item.aliases.includes(originalText)).map(item => item.characterId),
        currentState, ...(keyItemsDelta ? { keyItemsDelta } : {}), evidence: exactEvidence, ...(newCharacterProfile ? { newCharacterProfile } : {}), rawValue: structuredClone(input),
        reason: context.identityStatus === 'legacy' ? 'legacy' : sharedLabel ? 'ambiguous' : characterId ? 'unknown-id' : 'name-only' })
      continue
    }
    const nextUpdate: FinalizedCharacterStateUpdate = { characterId, currentState, ...(keyItemsDelta ? { keyItemsDelta } : {}), evidence: exactEvidence }
    const group = groupedByCharacterId.get(characterId)
    const collected: CollectedCharacterUpdate = { updateIndex: index, update: nextUpdate, idMeta, rawInput: input }
    if (group) group.push(collected)
    else groupedByCharacterId.set(characterId, [collected])
  }
  for (const [characterId, entries] of groupedByCharacterId) {
    const merged = mergeSameChapterGroup(entries)
    if (!merged.ok) {
      const { conflictEntry } = merged
      rejectedCharacterIds.add(characterId)
      updateQuarantinedIds.add(characterId)
      result.rejected.push({ updateIndex: conflictEntry.updateIndex, code: 'FINALIZED_CHARACTER_DUPLICATE_ID', reasonKind: 'duplicate-id', ...conflictEntry.idMeta, field: 'characterId', detail: 'conflicting duplicate update', rawSnippet: rejectedSnippetOf(conflictEntry.rawInput) })
      continue
    }
    if (!updateQuarantinedIds.has(characterId)) result.updates.push(merged.update)
  }
  if (result.rejected.length > 1) result.rejected.sort((left, right) => left.updateIndex - right.updateIndex)
  return { result, rejectedCharacterIds }
}

export function parseFinalizedCharacterStateResponseWithDiagnostics(
  content: string,
  context: FinalizedCharacterContext,
  options?: FinalizedCharacterStateParseOptions,
): FinalizedCharacterStateParseResult {
  return parseFinalizedCharacterStateCore(content, context, options).result
}

function extractExplicitUnresolvedCharacterId(rawValue: unknown, legacySealedReplay: boolean): string | undefined {
  if (!record(rawValue)) return undefined
  if (legacySealedReplay) {
    return typeof rawValue.characterId === 'string' && rawValue.characterId ? rawValue.characterId : undefined
  }
  const idResult = readAliasedString(rawValue, 'characterId', ['character_id', 'id'])
  return idResult.ok ? (idResult.value.trim() || undefined) : undefined
}

export function parseFinalizedCharacterStateResponsePartial(
  content: string,
  context: FinalizedCharacterContext,
  options?: FinalizedCharacterStateParseOptions,
): FinalizedCharacterStatePartialParseResult {
  const legacySealedReplay = options?.legacySealedReplay === true
  let core: FinalizedCharacterStateCoreResult
  try {
    core = parseFinalizedCharacterStateCore(content, context, options)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new SyntaxError('Malformed finalized character JSON') }
  }
  const { result, rejectedCharacterIds } = core
  if (result.rejected.length === 0) {
    return {
      ok: true,
      response: { updates: result.updates, unresolved: result.unresolved, relations: result.relations },
      rejectedItems: [],
    }
  }
  if (result.rejected.some(item => item.updateIndex < 0)) {
    return { ok: false, error: buildStrictParseError(result.rejected) }
  }
  const knownCharacterIds = new Set(context.characters.map(character => character.characterId))
  const relations = rejectedCharacterIds.size === 0
    ? result.relations
    : result.relations.filter(rel => !rejectedCharacterIds.has(rel.sourceId) && !rejectedCharacterIds.has(rel.targetId))
  const unresolved = rejectedCharacterIds.size === 0
    ? result.unresolved
    : result.unresolved.filter(entry => {
      const explicitId = extractExplicitUnresolvedCharacterId(entry.rawValue, legacySealedReplay)
      if (explicitId !== undefined) {
        if (rejectedCharacterIds.has(explicitId)) return false
        if (knownCharacterIds.has(explicitId)) return true
      }
      return entry.candidateIds.length === 0 || !entry.candidateIds.every(id => rejectedCharacterIds.has(id))
    })
  const hasValidPayload = result.updates.length > 0
    || unresolved.some(item => item.displayName.trim().length > 0)
    || relations.length > 0
  if (!hasValidPayload) {
    return { ok: false, error: buildStrictParseError(result.rejected) }
  }
  return {
    ok: true,
    response: { updates: result.updates, unresolved, relations },
    rejectedItems: result.rejected,
  }
}

function buildStrictParseError(rejected: readonly FinalizedCharacterRejectedUpdate[]): Error {
  const first = rejected[0]!
  const error: Error = first.code === 'FINALIZED_CHARACTER_EVIDENCE_MISSING'
    || first.code === 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE'
    || first.code === 'FINALIZED_CHARACTER_EVIDENCE_INVALID'
    ? new FinalizedCharacterEvidenceError(first.code, first.updateIndex,
      first.reasonKind === 'evidence-missing' ? 'missing'
        : first.reasonKind === 'no-exact-match' || first.reasonKind === 'multiple-exact-matches' || first.reasonKind === 'offset-mismatch' ? first.reasonKind : 'offset-mismatch')
    : first.reasonKind === 'separator-forbidden' && first.itemIndex !== undefined && first.separator !== undefined
      ? new FinalizedKeyItemSeparatorError(first.updateIndex, first.itemIndex, first.separator)
      : new FinalizedCharacterValidationError(first.code, rejected)
  REJECTED_BY_ERROR.set(error, rejected)
  return error
}

export function parseFinalizedCharacterStateResponse(
  content: string, context: FinalizedCharacterContext, options?: FinalizedCharacterStateParseOptions,
): FinalizedCharacterStateResponse {
  const parsed = parseFinalizedCharacterStateResponseWithDiagnostics(content, context, options)
  if (parsed.rejected.length > 0) throw buildStrictParseError(parsed.rejected)
  return { updates: parsed.updates, unresolved: parsed.unresolved, relations: parsed.relations }
}

const STATE_OUTPUT_CONTRACT = {
  'en-US': '[Final output contract: this overrides the [JSON output contract] above] Do not copy that example: its newCharacters list and full-field layout do not apply. A person with an existing character card must use that card\'s exact characterId, and every update must include evidence. Every update must include recentEvents (this character\'s latest state at the end of the chapter, within 50 words). The recentEvents of each update states the latest state of this character at the end of the chapter: when later prose corrects, withdraws, or postpones an earlier plan, follow the last correction and prioritize that correction and its current conditions over a more prominent earlier event; do not write the superseded plan or describe a still-pending plan as executed. Without a correction, retain this character\'s relevant event or still-pending plan. Do not apply another character\'s change of plan to this character; evidence quotes the one sentence that directly supports that latest state. List other fields only when the value differs from the existing card and matches the field (location is only the place the chapter prose explicitly states the character is currently in, never an event or progress; when the prose only states a plan, a decision, or an intention to go somewhere, the character is still where they were and must not be written as en route or arrived; when the prose states no clear change of place, do not list location). For inventory or key item changes, prefer returning keyItemsDelta on the update object as [{"op":"acquire|consume|update|remove","item":"item name","detail":"optional quantity or status","quantity":100,"delta":-20,"unit":"optional unit"}] containing only items gained, fully depleted, updated, or lost in this chapter (update only modifies an item already owned—use acquire for newly gained items; consume means full depletion and removes the item unless a partial numeric delta is given; for countable resources such as silver, pills, or charges, include numeric delta or quantity+unit so the program calculates balances deterministically); never drop untouched items from earlier chapters, and omit currentState.keyItems when keyItemsDelta is supplied. Return one JSON object: {"updates":[{"characterId":"exact ID from the frozen list","currentState":{"recentEvents":"this chapter\'s event","location":"new place"},"keyItemsDelta":[{"op":"acquire","item":"brass key"}],"evidence":{"text":"exact source quote"}}]}. Copy a quote that occurs exactly once in the unmodified chapter; return only evidence.text and do not output start or end offsets; the program calculates them automatically. evidence.text must be one contiguous, verbatim span of the frozen chapter that occurs exactly once; never join sentences across paragraphs or blank lines, and do not alter punctuation or whitespace. Only supplied dynamic fields are proposed. Do not infer identity from a name. Unknown or ambiguous people use name without characterId and remain proposals. Only for newly introduced named people not in the existing roster (without characterId), you may attach an optional newCharacterProfile object (role, gender, age, appearance, personality, background; total text within 100 characters; use null for any field not stated in the prose; never invent details; omit newCharacterProfile for existing characters). Do not return author provenance.',
  'zh-CN': '【最终输出合同，覆盖上文【输出格式（JSON）】】不得照抄上文示例：其中的 newCharacters 与全字段写法不适用；现有角色卡中的人物必须使用其精确 characterId，每个 update 都必须含 evidence；每个 update 必须填写 recentEvents（本章结束时该角色的最新状态，50字以内）；每个 update 的 recentEvents 写本章结束时该角色的最新状态：正文后文更正、撤回或推迟了前文安排时，以最后的更正为准，优先保留该更正及当前条件，不得被更显著的旧事件挤掉；不写已被更正的旧安排，也不把仍待执行的计划写成已执行。没有更正时，保留该角色有关事件或仍待执行的安排；不得将其他角色的安排变化套到该角色；evidence 引用直接支持该最新状态的一句。其余字段只在值与现有角色卡不同且名实相符时列出（location 只写正文明确写出的人物当前所在地点，不写事件或进度；正文只写了计划、决定或打算前往某处时，人物仍在原处，不得写成“前往途中”“已到达”；正文没有明确写出地点变化时不要列出 location）。关键物品或资源发生变化时，优先在 update 同级返回 keyItemsDelta：[{"op":"acquire|consume|update|remove","item":"物品名","detail":"可选数量或状态","quantity":100,"delta":-20,"unit":"可选单位"}]，只写本章新增、耗尽、变动或失去的物品（update 只能修改已持有物品，新增物品必须用 acquire；consume 默认表示彻底耗尽并移除该物品；银两、丹药、积分等可量化资源发生增减时，填写数值 delta 或 quantity 与 unit，由程序确定性计算余额），未提及的前章物品由程序自动保留，返回 keyItemsDelta 时可省略 currentState.keyItems。只返回一个 JSON 对象：{"updates":[{"characterId":"冻结名单中的精确ID","currentState":{"recentEvents":"本章事件","location":"新地点"},"keyItemsDelta":[{"op":"acquire","item":"铜钥匙"}],"evidence":{"text":"原文精确引用"}}]}。引用必须在未改写正文中仅出现一次，只需返回 evidence.text，不要输出 start 或 end，位置由程序自动计算。evidence.text 必须是冻结正文中单一连续、逐字、只出现一次的片段；不得跨段落或空行拼接多句，不得删改标点或空白。只提议明确返回的动态字段；不可凭名字推断身份。未知或歧义人物只返回 name、不填 characterId，保留为待确认提议。仅对尚未入库的新出场命名人物（无 characterId），可附加可选字段 newCharacterProfile（含 role、gender、age、appearance、personality、background，总长不超过 100 字，正文未提及填 null，禁止编造；已入库角色不得输出 newCharacterProfile）。不得输出作者来源。',
} as const
const RELATION_OUTPUT_CONTRACT = {
  'en-US': 'Also add a relations array to the same JSON object. List only relationships the prose explicitly shows actually changed in this chapter (allied, broke with, became mentor, fell in love, reconciled). Format: {"updates":[...],"relations":[{"source":"characterId of the character","target":"characterId of the other character","relation":"the relationship after the change, within 6 words","evidence":{"text":"exact source quote"}}]}. relationships on each existing card are what the author has set; do not list one this chapter leaves unchanged, and do not list people merely sharing a scene, talking, or cooperating once. When the relationship after the change is the same relationship as one the author set between these two (in either direction), for example after reconciling back to it, copy the author\'s wording exactly as relation, even past the word limit above, without shortening, rephrasing or adding words. source and target must both be characterIds from the frozen list; leave out anyone not on it. The evidence rules above apply. If no relationship changed, return "relations":[].',
  'zh-CN': '另外，在同一个 JSON 对象里加 relations 数组，只写本章正文明确写出、确实发生变化的人物关系（结盟、决裂、拜师、定情、反目、和解等）。格式：{"updates":[...],"relations":[{"source":"角色的 characterId","target":"对方的 characterId","relation":"变化后的关系，12字以内","evidence":{"text":"原文精确引用"}}]}。现有角色卡的 relationships 是作者写好的关系；本章没有改变它的不要写，只是同场出现、交谈、合作一次也不要写。变化后的关系和这两人之间（任一方向）作者写好的某条关系是同一种关系时（例如和解后回到了作者写的关系），relation 一字不改地照抄作者的写法，不受上面的字数限制，不要缩写、换说法或加修饰。source 和 target 都必须是冻结名单中的 characterId，名单外的人物不要写。evidence 规则同上。本章没有关系变化时写 "relations":[]。',
} as const
export function finalizedCharacterOutputContract(language: WritingLanguage): string {
  const key = language === 'en-US' ? 'en-US' : 'zh-CN'
  return `${STATE_OUTPUT_CONTRACT[key]} ${KEY_ITEM_NAME_RULE[key]} ${RELATION_OUTPUT_CONTRACT[key]}`
}

export interface FinalizedContinuityProjection {
  draftId: number
  currentFinalizedDraftId?: number
  chapterNumber: number
  chapterTitle: string
  chapterNotes: string
  facts?: FinalizedContinuityFact[]
  characterStateCandidates?: FinalizedCharacterStateCandidate[]
  source?: FinalizedSourceIdentity
  sourceStatus?: FinalizedProjectionStatus
}

export interface SaveFinalizedContinuityRequest {
  draftId: number
  chapterNumber: number
  chapterNotes: string
  facts?: FinalizedContinuityFact[]
  projectionGeneration: number
  source: FinalizedSourceIdentity
}

export interface SaveFinalizedCharacterStateCandidatesRequest {
  draftId: number
  chapterNumber: number
  candidates: FinalizedCharacterStateCandidate[]
  projectionGeneration: number
  source: FinalizedSourceIdentity
}
