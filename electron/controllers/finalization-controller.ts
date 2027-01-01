import { handle } from '../ipc/handle'
import { getCurrentProjectPath, getProjectDb } from '../database'
import { projectAccess } from '../services/project-access'
import { FinalizationService, type FinalizationIpcResult, type FinalizationResult } from '../services/finalization-service'
import {
  isFinalizedCharacterRepairRecordInput,
  listOpenFinalizedCharacterRepairs,
  markFinalizedCharacterRepairHandled,
  upsertFinalizedCharacterRepair,
} from '../services/finalized-character-repair-store'
import { IPC_HANDLER_FAILED, registeredErrorCode } from '../../src/i18n/app-errors'
import type { FailureCode } from '../../src/shared/failure'
import type { ProjectSessionContext } from '../../src/shared/ipc-channels'
import { isProjectSessionContext } from '../../src/shared/project-session-context'
import { isContentHash } from '../../src/shared/source-ref'
import type { FinalizationCommitSnapshot } from '../../src/shared/finalization-snapshot'

const finalizationService = new FinalizationService()

function isFinalizationSnapshot(value: unknown): value is FinalizationCommitSnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as Partial<FinalizationCommitSnapshot>
  return (
    typeof snapshot.tabId === 'string'
    && typeof snapshot.projectPath === 'string'
    && isProjectSessionContext(snapshot.projectSession)
    && Number.isInteger(snapshot.draftId)
    && Number.isInteger(snapshot.chapterNumber)
    && typeof snapshot.chapterTitle === 'string'
    && typeof snapshot.content === 'string'
    && Number.isInteger(snapshot.contentRevision)
    && (
      snapshot.expectedDraftContentHash === undefined
      || (typeof snapshot.expectedDraftContentHash === 'string' && isContentHash(snapshot.expectedDraftContentHash))
    )
  )
}

function snapshotMatchesContext(
  snapshot: FinalizationCommitSnapshot,
  context: ProjectSessionContext,
): boolean {
  return snapshot.projectPath === context.projectPath
    && snapshot.projectSession.projectId === context.projectId
    && snapshot.projectSession.leaseId === context.leaseId
    && snapshot.projectSession.projectPath === context.projectPath
}

function publicResult(channel: string, { error, ...result }: FinalizationResult): FinalizationIpcResult {
  if (error === undefined) return result
  const code = registeredErrorCode(error) as FailureCode | undefined
  if (!code) console.error(`[AI Novel IPC] ${channel} 失败：`, error)
  return { ...result, failure: { code: code ?? IPC_HANDLER_FAILED } }
}

export function registerFinalizationController(): void {
  handle('finalization:commit', async (
    _event,
    candidate: unknown,
    context: unknown,
  ) => {
    try {
      if (!isFinalizationSnapshot(candidate)) {
        throw new Error('FINALIZATION_SNAPSHOT_INVALID')
      }
      if (!isProjectSessionContext(context) || !snapshotMatchesContext(candidate, context)) {
        throw new Error('FINALIZATION_SNAPSHOT_SESSION_MISMATCH')
      }
      const active = projectAccess.assertCurrentProjectContext(context, getCurrentProjectPath())
      return publicResult('finalization:commit', await finalizationService.finalize({
        projectRoot: active.rootPath,
        draftId: candidate.draftId,
        chapterNumber: candidate.chapterNumber,
        chapterTitle: candidate.chapterTitle,
        content: candidate.content,
        contentRevision: candidate.contentRevision,
        ...(candidate.expectedDraftContentHash !== undefined
          ? { expectedDraftContentHash: candidate.expectedDraftContentHash }
          : {}),
      }))
    } catch (error) {
      return publicResult('finalization:commit', { success: false, committed: false, error: String(error) })
    }
  })

  handle('finalization:retry', async (
    _event,
    finalizationId: unknown,
    context: unknown,
  ) => {
    try {
      if (typeof finalizationId !== 'string' || !finalizationId) {
        throw new Error('FINALIZATION_COMMIT_ID_REQUIRED')
      }
      if (!isProjectSessionContext(context)) {
        throw new Error('PROJECT_SESSION_REQUIRED')
      }
      const active = projectAccess.assertCurrentProjectContext(context, getCurrentProjectPath())
      return publicResult('finalization:retry', await finalizationService.retry({
        projectRoot: active.rootPath,
        finalizationId,
      }))
    } catch (error) {
      return publicResult('finalization:retry', { success: false, committed: false, error: String(error) })
    }
  })

  const requireAuthorizedProjectDb = (context: unknown) => {
    if (!isProjectSessionContext(context)) {
      throw new Error('PROJECT_SESSION_REQUIRED')
    }
    projectAccess.assertCurrentProjectContext(context, getCurrentProjectPath())
    const db = getProjectDb()
    if (!db) {
      throw new Error('PROJECT_NOT_OPEN')
    }
    return db
  }

  handle('finalization:character-repairs-list', async (_event, context: unknown) => {
    const db = requireAuthorizedProjectDb(context)
    return listOpenFinalizedCharacterRepairs(db)
  })

  handle('finalization:character-repairs-record', async (_event, input: unknown, context: unknown) => {
    const db = requireAuthorizedProjectDb(context)
    if (!isFinalizedCharacterRepairRecordInput(input)) {
      throw new Error('FINALIZED_CHARACTER_UPDATES_INVALID')
    }
    return upsertFinalizedCharacterRepair(db, input)
  })

  handle('finalization:character-repairs-mark-handled', async (_event, finalizationId: unknown, context: unknown) => {
    const db = requireAuthorizedProjectDb(context)
    if (typeof finalizationId !== 'string' || !finalizationId.trim()) {
      throw new Error('FINALIZED_CHARACTER_UPDATES_INVALID')
    }
    const record = markFinalizedCharacterRepairHandled(db, finalizationId)
    return { handled: record !== null, record }
  })
}
