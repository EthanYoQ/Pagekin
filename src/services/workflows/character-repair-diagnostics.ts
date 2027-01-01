import { authorError } from '../../i18n/app-errors'
import type { ErrorDisplayLocale } from '../../i18n/types'
import { AuthorError, note } from '../../shared/failure'
import { truncateFinalizedCharacterRepairExcerpt, type FinalizedCharacterRepairFailedItem, type FinalizedCharacterRepairRecord } from '../../shared/finalization-character-repair'
import { latestFinalizationCandidate } from '../../shared/finalization-generation'
import { describeFinalizedCharacterRejectionReason, finalizationStepErrorCode } from '../../shared/finalization-step-error'
import { parseFinalizedCharacterStateResponseWithDiagnostics, type FinalizedCharacterContext, type FinalizedCharacterValidationErrorCode, type FinalizedSourceIdentity } from '../../shared/finalized-continuity'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { ipc } from '../ipc-client'

export const FINALIZED_CHARACTER_VALIDATION_WHITELIST: ReadonlySet<FinalizedCharacterValidationErrorCode> = new Set([
  'FINALIZED_CHARACTER_UPDATES_INVALID', 'FINALIZED_CHARACTER_UPDATE_INVALID',
  'FINALIZED_CHARACTER_EVIDENCE_MISSING', 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
  'FINALIZED_CHARACTER_EVIDENCE_INVALID', 'FINALIZED_CHARACTER_FIELD_INVALID',
  'FINALIZED_CHARACTER_IDENTITY_REQUIRED', 'FINALIZED_CHARACTER_DUPLICATE_ID',
])

export const CIRCUIT_BREAKER_FALLBACK_CODE: FinalizedCharacterValidationErrorCode = 'FINALIZED_CHARACTER_UPDATES_INVALID'

let activeRepairSessionKey: string | null = null
const keyOf = (s: ProjectSessionContext | null | undefined) => s ? `${s.projectId}:${s.leaseId}:${s.projectPath}` : null
export const setActiveCharacterRepairSession = (session: ProjectSessionContext | null): void => { activeRepairSessionKey = keyOf(session) }
export const isCharacterRepairRunningForSession = (session: ProjectSessionContext | null | undefined): boolean => {
  const key = keyOf(session)
  return key !== null && activeRepairSessionKey === key
}

export function assertNoActiveCharacterRepair(session: ProjectSessionContext | null | undefined, locale: ErrorDisplayLocale): void {
  if (!isCharacterRepairRunningForSession(session)) return
  throw authorError(locale, { note: note('正在补修角色状态，完成后即可继续操作', 'Character state repair is running; try again once it finishes.', '人物状態を補修中です。完了後に再実行してください') })
}

export function whitelistedCharacterValidationCode(error: unknown): FinalizedCharacterValidationErrorCode | null {
  const raw = error instanceof Error
    ? [error instanceof AuthorError ? error.code ?? '' : '', typeof error.cause === 'string' ? error.cause : error.cause instanceof Error ? error.cause.message : '', error.message]
    : typeof error === 'string' ? [error] : []
  for (const candidate of raw) {
    if (!candidate) continue
    const normalized = finalizationStepErrorCode(candidate) ?? candidate
    if (FINALIZED_CHARACTER_VALIDATION_WHITELIST.has(normalized as FinalizedCharacterValidationErrorCode)) return normalized as FinalizedCharacterValidationErrorCode
  }
  return null
}

function isCharacterContextSnapshot(value: unknown): value is FinalizedCharacterContext {
  if (!value || typeof value !== 'object') return false
  const c = value as Record<string, unknown>
  return typeof c.content === 'string' && Array.isArray(c.characters)
    && (c.identityStatus === 'bound' || c.identityStatus === 'legacy')
    && Boolean(c.source) && typeof c.source === 'object' && typeof (c.source as Record<string, unknown>).chapterNumber === 'number'
}

export async function buildCharacterFailedRepairDetails(
  session: ProjectSessionContext,
  finalizedSource: FinalizedSourceIdentity,
  code: FinalizedCharacterValidationErrorCode,
  localText: (zhCNText: string, enUSText: string, jaJPText: string) => string,
): Promise<{ summary: string; failedItems: FinalizedCharacterRepairFailedItem[]; rawExcerpt?: string; hasSealedEffect: boolean }> {
  const fallbackReason = describeFinalizedCharacterRejectionReason(code, undefined, localText)
  const fallbackItem: FinalizedCharacterRepairFailedItem = {
    characterName: localText(`第 ${finalizedSource.chapterNumber} 章`, `Chapter ${finalizedSource.chapterNumber}`, `第${finalizedSource.chapterNumber}章`), code, reason: fallbackReason,
  }
  const recovery = await ipc.invokeWithProjectSession(session, 'finalization-generation:read', {
    slot: { source: finalizedSource, stepKey: 'character_cards' },
  }).catch(() => null)
  const hasSealedEffect = Boolean(recovery?.effect)
  const target = recovery?.latestRefresh ?? recovery
  const candidateText = target ? latestFinalizationCandidate(target.view)?.text : undefined
  const rawExcerpt = truncateFinalizedCharacterRepairExcerpt(candidateText)
  const excerptField = rawExcerpt ? { rawExcerpt } : {}
  if (!candidateText || !target || !isCharacterContextSnapshot(target.context.identity)) {
    return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField, hasSealedEffect }
  }
  try {
    const parsed = parseFinalizedCharacterStateResponseWithDiagnostics(candidateText, target.context.identity)
    if (parsed.rejected.length === 0) return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField, hasSealedEffect }
    const byId = new Map(target.context.identity.characters.map(item => [item.characterId, item.displayNameSnapshot]))
    const failedItems: FinalizedCharacterRepairFailedItem[] = parsed.rejected.map(item => ({
      ...(item.characterId ? { characterId: item.characterId } : {}),
      characterName: item.characterName?.trim() || (item.characterId ? byId.get(item.characterId) : undefined) || item.characterId || fallbackItem.characterName,
      code: item.code, ...(item.field ? { field: item.field } : {}),
      reason: describeFinalizedCharacterRejectionReason(item.code, item.reasonKind, localText),
    }))
    return { summary: failedItems[0]!.reason, failedItems, ...excerptField, hasSealedEffect }
  } catch {
    return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField, hasSealedEffect }
  }
}

export async function recordCharacterFailedRepair(
  session: ProjectSessionContext,
  finalizedSource: FinalizedSourceIdentity,
  chapterTitle: string,
  code: FinalizedCharacterValidationErrorCode,
  localText: (zhCNText: string, enUSText: string, jaJPText: string) => string,
  existing?: Pick<FinalizedCharacterRepairRecord, 'kind' | 'appliedCharacterNames'>,
): Promise<{ record: FinalizedCharacterRepairRecord; summary: string; failedItems: FinalizedCharacterRepairFailedItem[]; rawExcerpt?: string }> {
  const details = await buildCharacterFailedRepairDetails(session, finalizedSource, code, localText)
  const keepPartial = existing?.kind === 'partial' || details.hasSealedEffect
  const applied = keepPartial && existing?.appliedCharacterNames?.length ? { appliedCharacterNames: [...existing.appliedCharacterNames] } : {}
  const record = await ipc.invokeWithProjectSession(session, 'finalization:character-repairs-record', {
    finalizationId: finalizedSource.finalizationId, draftId: finalizedSource.draftId,
    chapterNumber: finalizedSource.chapterNumber, chapterTitle, kind: keepPartial ? 'partial' : 'chapter-failed',
    failureCode: code, summary: details.summary, failedItems: details.failedItems, ...applied,
    ...(details.rawExcerpt ? { rawExcerpt: details.rawExcerpt } : {}),
  })
  return { record, summary: details.summary, failedItems: details.failedItems, ...(details.rawExcerpt ? { rawExcerpt: details.rawExcerpt } : {}) }
}
