import { AuthorError } from '../../shared/failure'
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
): Promise<{ summary: string; failedItems: FinalizedCharacterRepairFailedItem[]; rawExcerpt?: string }> {
  const fallbackReason = describeFinalizedCharacterRejectionReason(code, undefined, localText)
  const fallbackItem: FinalizedCharacterRepairFailedItem = {
    characterName: localText(`第 ${finalizedSource.chapterNumber} 章`, `Chapter ${finalizedSource.chapterNumber}`, `第${finalizedSource.chapterNumber}章`), code, reason: fallbackReason,
  }
  const recovery = await ipc.invokeWithProjectSession(session, 'finalization-generation:read', {
    slot: { source: finalizedSource, stepKey: 'character_cards' },
  }).catch(() => null)
  const candidateText = recovery ? latestFinalizationCandidate(recovery.view)?.text : undefined
  const rawExcerpt = truncateFinalizedCharacterRepairExcerpt(candidateText)
  const excerptField = rawExcerpt ? { rawExcerpt } : {}
  if (!candidateText || !recovery || !isCharacterContextSnapshot(recovery.context.identity)) {
    return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField }
  }
  try {
    const parsed = parseFinalizedCharacterStateResponseWithDiagnostics(candidateText, recovery.context.identity)
    if (parsed.rejected.length === 0) return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField }
    const byId = new Map(recovery.context.identity.characters.map(item => [item.characterId, item.displayNameSnapshot]))
    const failedItems: FinalizedCharacterRepairFailedItem[] = parsed.rejected.map(item => ({
      ...(item.characterId ? { characterId: item.characterId } : {}),
      characterName: item.characterName?.trim() || (item.characterId ? byId.get(item.characterId) : undefined) || item.characterId || fallbackItem.characterName,
      code: item.code, ...(item.field ? { field: item.field } : {}),
      reason: describeFinalizedCharacterRejectionReason(item.code, item.reasonKind, localText),
    }))
    return { summary: failedItems[0]!.reason, failedItems, ...excerptField }
  } catch {
    return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField }
  }
}

export async function recordCharacterFailedRepair(
  session: ProjectSessionContext,
  finalizedSource: FinalizedSourceIdentity,
  chapterTitle: string,
  code: FinalizedCharacterValidationErrorCode,
  localText: (zhCNText: string, enUSText: string, jaJPText: string) => string,
): Promise<{ record: FinalizedCharacterRepairRecord; summary: string; failedItems: FinalizedCharacterRepairFailedItem[]; rawExcerpt?: string }> {
  const details = await buildCharacterFailedRepairDetails(session, finalizedSource, code, localText)
  const record = await ipc.invokeWithProjectSession(session, 'finalization:character-repairs-record', {
    finalizationId: finalizedSource.finalizationId, draftId: finalizedSource.draftId,
    chapterNumber: finalizedSource.chapterNumber, chapterTitle, kind: 'chapter-failed',
    failureCode: code, summary: details.summary, failedItems: details.failedItems,
    ...(details.rawExcerpt ? { rawExcerpt: details.rawExcerpt } : {}),
  })
  return { record, ...details }
}
