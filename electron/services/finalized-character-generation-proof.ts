import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import type { MainGenerationRunHandle } from '../../src/services/generation/generation-runtime'
import type { FinalizedCharacterArtifact } from '../../src/shared/finalized-character-generation'
import type { FinalizationGenerationContext } from '../../src/shared/finalization-generation'
import type { CharacterProposalItem, CharacterProposalSource } from '../../src/shared/character-proposal'
import {
  FinalizedCharacterEvidenceError,
  FinalizedCharacterValidationError,
  parseFinalizedCharacterStateResponse,
  parseFinalizedCharacterStateResponsePartial,
  type FinalizedCharacterContext,
  type FinalizedCharacterRejectedItem,
  type FinalizedCharacterStateResponse,
} from '../../src/shared/finalized-continuity'
import type { GenerationAuthorInput } from '../../src/shared/generation-owner-contract'
import type { SafeGenerationModelReceipt } from './generation-source-binding'
import { GenerationRunRepository, textHash } from '../repositories/generation-run-repository'

type FinalizedProposalSource = Extract<CharacterProposalSource, { kind: 'finalized-generation' }>
interface PersistedFinalizedProposalProof { canonicalSource: FinalizedProposalSource; sourceHash: string }

export function buildFinalizedProposalItems(
  finalizationId: string,
  artifactId: string,
  unresolved: FinalizedCharacterStateResponse['unresolved'],
): Omit<CharacterProposalItem, 'resolution'>[] {
  return unresolved.filter(item => item.displayName.trim()).map(item => ({
    selectionKey: item.selectionKey,
    sourceId: `${finalizationId}:${artifactId}:${item.selectionKey}`,
    fields: item.reason !== 'ambiguous' && item.newCharacterProfile ? { name: item.displayName, ...item.newCharacterProfile } : { name: item.displayName },
    relationships: [],
    rawValue: structuredClone(item),
  }))
}

function computeFinalizedProposalSourceHash(
  canonicalSource: FinalizedProposalSource,
  finalizationId: string,
  artifactId: string,
  unresolved: FinalizedCharacterStateResponse['unresolved'],
): string {
  return textHash(JSON.stringify([canonicalSource, buildFinalizedProposalItems(finalizationId, artifactId, unresolved)]))
}

function parseCharacterArtifact(
  text: string,
  context: FinalizedCharacterContext,
  allowLegacySealedReplay = false,
  persistedProposal: PersistedFinalizedProposalProof | null = null,
) {
  try {
    const strict = parseFinalizedCharacterStateResponse(text, context)
    if (allowLegacySealedReplay && persistedProposal) {
      const strictHash = computeFinalizedProposalSourceHash(
        persistedProposal.canonicalSource, context.source.finalizationId, persistedProposal.canonicalSource.artifact.artifactId, strict.unresolved,
      )
      if (strictHash !== persistedProposal.sourceHash) {
        try {
          const legacy = parseFinalizedCharacterStateResponse(text, context, { legacySealedReplay: true })
          const legacyHash = computeFinalizedProposalSourceHash(
            persistedProposal.canonicalSource, context.source.finalizationId, persistedProposal.canonicalSource.artifact.artifactId, legacy.unresolved,
          )
          if (legacyHash === persistedProposal.sourceHash) return legacy
        } catch {
          return strict
        }
      }
    }
    return strict
  } catch (error) {
    if (allowLegacySealedReplay && (
      (error instanceof FinalizedCharacterValidationError && (error.code === 'FINALIZED_CHARACTER_FIELD_INVALID' || error.code === 'FINALIZED_CHARACTER_DUPLICATE_ID'))
      || (error instanceof FinalizedCharacterEvidenceError && error.code === 'FINALIZED_CHARACTER_EVIDENCE_INVALID')
    )) {
      return parseFinalizedCharacterStateResponse(text, context, { legacySealedReplay: true })
    }
    if (error instanceof SyntaxError) throw new Error('FINALIZED_CHARACTER_UPDATES_INVALID')
    throw error
  }
}

interface ActivePartialCommitScope {
  db: Database.Database
  runId: string
  reference: FinalizedCharacterArtifact
}

const activePartialCommitScopes: ActivePartialCommitScope[] = []

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
}

export function withPartialFinalizedCharacterCommitScope<T>(
  db: Database.Database,
  runId: string,
  reference: FinalizedCharacterArtifact,
  fn: () => T & (T extends PromiseLike<unknown> ? never : unknown),
): T {
  activePartialCommitScopes.push({ db, runId, reference: structuredClone(reference) })
  try {
    const result = fn()
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch(() => undefined)
      throw new Error('FINALIZED_CHARACTER_TRANSACTION_REQUIRED')
    }
    return result
  } finally {
    activePartialCommitScopes.pop()
  }
}

function isInActivePartialCommitScope(
  db: Database.Database,
  runId: string,
  reference: FinalizedCharacterArtifact,
): boolean {
  return activePartialCommitScopes.some(scope =>
    scope.db === db
    && scope.runId === runId
    && scope.reference.artifactId === reference.artifactId
    && scope.reference.revision === reference.revision
    && scope.reference.textHash === reference.textHash,
  )
}

function readVerifiedSealedFinalizationEffect(
  db: Database.Database, attemptId: string, reference: FinalizedCharacterArtifact, manifest: Record<string, unknown>, dedicated: boolean,
): Record<string, unknown> | null {
  const usageJson = db.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(attemptId) as string | undefined
  if (!usageJson) return null
  let effect: Record<string, unknown> | undefined
  try {
    const raw = (JSON.parse(usageJson) as { finalizationEffect?: unknown }).finalizationEffect
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) effect = raw as Record<string, unknown>
  } catch { return null }
  const receipt = effect?.receipt as { stepKey?: unknown; success?: unknown } | undefined
  const valid = Boolean(effect && effect.version === 1 && isDeepStrictEqual(effect.artifact, reference)
    && receipt?.stepKey === 'character_cards' && receipt.success === true
    && textHash(JSON.stringify(receipt)) === effect.receiptHash
    && (!dedicated || effect.contextHash === manifest.finalizationGenerationContextHash))
  return valid ? effect! : null
}

function hasSealedFinalizationEffect(
  db: Database.Database, attemptId: string, reference: FinalizedCharacterArtifact, manifest: Record<string, unknown>, dedicated: boolean,
): boolean {
  return readVerifiedSealedFinalizationEffect(db, attemptId, reference, manifest, dedicated) !== null
}

function hasSealedPartialFinalizationEffect(
  db: Database.Database, attemptId: string, reference: FinalizedCharacterArtifact, manifest: Record<string, unknown>, dedicated: boolean,
): boolean {
  const effect = readVerifiedSealedFinalizationEffect(db, attemptId, reference, manifest, dedicated)
  if (!effect) return false
  const partial = (effect.receipt as { partialRepair?: unknown } | undefined)?.partialRepair
  if (!partial || typeof partial !== 'object' || Array.isArray(partial)) return false
  const record = partial as { recordId?: unknown; failedCount?: unknown }
  return typeof record.recordId === 'string' && Boolean(record.recordId.trim())
    && Number.isSafeInteger(record.failedCount) && (record.failedCount as number) > 0
}

function readPersistedFinalizedProposalProof(
  db: Database.Database, projectId: string, sourceHandle: MainGenerationRunHandle, reference: FinalizedCharacterArtifact,
): PersistedFinalizedProposalProof | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name='character_identity_proposals'").get()) return null
  const canonicalSource: FinalizedProposalSource = {
    kind: 'finalized-generation', handle: sourceHandle,
    artifact: { artifactId: reference.artifactId, revision: reference.revision, textHash: reference.textHash },
  }
  const proposalBatchId = `cpb:${textHash(JSON.stringify([projectId, canonicalSource]))}`
  const row = db.prepare('SELECT source_key,source_hash,raw_value FROM character_identity_proposals WHERE proposal_id=?').get(proposalBatchId) as {
    source_key: string; source_hash: string; raw_value: string
  } | undefined
  if (!row || row.source_key !== `character-proposal-v1:${projectId}` || textHash(row.raw_value) !== row.source_hash) return null
  let parsed: { version?: unknown; projectId?: unknown; batch?: { proposalBatchId?: unknown; source?: unknown }; proof?: { sourceHash?: unknown } }
  try { parsed = JSON.parse(row.raw_value) as typeof parsed } catch { return null }
  if (parsed?.version !== 1 || parsed.projectId !== projectId || parsed.batch?.proposalBatchId !== proposalBatchId
    || typeof parsed.proof?.sourceHash !== 'string' || !isDeepStrictEqual(parsed.batch.source, canonicalSource)) return null
  return { canonicalSource: parsed.batch.source as FinalizedProposalSource, sourceHash: parsed.proof.sourceHash }
}

export type ProveFinalizedCharacterGenerationOptions =
  | { allowLegacySealedReplay: true; allowPartial?: false }
  | { allowLegacySealedReplay?: false; allowPartial?: boolean }

export function proveFinalizedCharacterGeneration(db: Database.Database, runs: GenerationRunRepository,
  projectId: string, handle: MainGenerationRunHandle, reference: FinalizedCharacterArtifact,
  options?: ProveFinalizedCharacterGenerationOptions) {
  if (!handle || Object.keys(handle).some(key => !['projectId', 'epoch', 'rootActionId', 'runId'].includes(key)))
    throw new Error('CHARACTER_PROPOSAL_SOURCE_INVALID')
  const run = runs.get(handle.runId)
  const currentHandle = { projectId: run.binding.projectId, epoch: run.binding.epoch, rootActionId: run.rootActionId, runId: run.runId }
  const manifest = run.binding.sourceManifest
  const dedicated = ['finalizationGenerationContext', 'finalizationGenerationContextHash', 'finalizationGenerationOriginEpoch']
    .some(key => Object.hasOwn(manifest, key))
  if (handle.projectId !== projectId || handle.projectId !== currentHandle.projectId || handle.rootActionId !== currentHandle.rootActionId
    || manifest.operation !== 'finalized-character-state' || !dedicated && !isDeepStrictEqual(handle, currentHandle))
    throw new Error('CHARACTER_PROPOSAL_SOURCE_INVALID')
  const inputs = run.binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined
  const serialized = inputs?.find(input => input.id === 'finalized-character-context')?.text
  if (!serialized || run.binding.sourceManifest.finalizedCharacterContextHash !== textHash(serialized))
    throw new Error('CHARACTER_PROPOSAL_CONTEXT_UNPROVEN')
  const context = JSON.parse(serialized) as FinalizedCharacterContext
  if (dedicated) {
    const finalization = manifest.finalizationGenerationContext as FinalizationGenerationContext | undefined
    const originEpoch = manifest.finalizationGenerationOriginEpoch
    if (!finalization || typeof originEpoch !== 'string' || !originEpoch.trim()
      || manifest.finalizationGenerationContextHash !== textHash(JSON.stringify(finalization))
      || originEpoch !== context.epoch || !isDeepStrictEqual(finalization.identity, context)
      || finalization.slot?.stepKey !== 'character_cards' || !isDeepStrictEqual(finalization.slot.source, context.source)
      || context.characters.some(character => character.fields.some(field => field.projectId !== context.projectId
        || field.epoch !== context.epoch || field.characterId !== character.characterId)))
      throw new Error('CHARACTER_PROPOSAL_CONTEXT_UNPROVEN')
    if (handle.epoch !== currentHandle.epoch && handle.epoch !== originEpoch) throw new Error('CHARACTER_PROPOSAL_SOURCE_INVALID')
  }
  if (context.projectId !== projectId || !dedicated && context.epoch !== handle.epoch || textHash(context.content) !== context.source.contentHash
    || !isDeepStrictEqual(run.binding.sourceManifest.selectedFinalizedDraftIds, [context.source.draftId])
    || !run.binding.sourceRefs.some(ref => ref.sourceId === `finalized:${context.source.draftId}:${context.source.finalizationId}`
      && ref.contentHash === context.source.contentHash))
    throw new Error('CHARACTER_PROPOSAL_CONTEXT_UNPROVEN')
  if (!reference || Object.keys(reference).some(key => !['artifactId', 'revision', 'textHash'].includes(key)))
    throw new Error('CHARACTER_PROPOSAL_ARTIFACT_INVALID')
  const row = db.prepare('SELECT run_id,attempt_id,status FROM generation_artifacts WHERE artifact_id=?').get(reference.artifactId) as {
    run_id: string; attempt_id: string; status: string
  } | undefined
  if (!row || row.run_id !== run.runId || row.status === 'discarded') throw new Error('CHARACTER_PROPOSAL_ARTIFACT_INVALID')
  const receipt = runs.receipt(row.attempt_id), artifact = receipt.artifact
  if (!artifact || artifact.revision !== reference.revision || artifact.textHash !== reference.textHash
    || textHash(artifact.text) !== reference.textHash || receipt.failureCode
    || !['settled', 'unknown'].includes(receipt.attempt.status) || receipt.result?.finishReason !== 'stop')
    throw new Error('CHARACTER_PROPOSAL_ARTIFACT_INVALID')
  const sourceHandle = dedicated ? { ...currentHandle, epoch: context.epoch } : currentHandle
  const allowPartial = options?.allowPartial === true
    || (options?.allowPartial === undefined
      && (isInActivePartialCommitScope(db, run.runId, reference)
        || hasSealedPartialFinalizationEffect(db, row.attempt_id, reference, manifest, dedicated)))
  if (allowPartial && options?.allowLegacySealedReplay === true) {
    throw new Error('CHARACTER_PROPOSAL_SOURCE_INVALID')
  }
  let response: FinalizedCharacterStateResponse
  let rejected: FinalizedCharacterRejectedItem[] = []
  if (allowPartial) {
    const partial = parseFinalizedCharacterStateResponsePartial(artifact.text, context, { legacySealedReplay: false })
    if (!partial.ok) {
      if (partial.error instanceof SyntaxError) throw new Error('FINALIZED_CHARACTER_UPDATES_INVALID')
      throw partial.error
    }
    response = partial.response
    rejected = partial.rejectedItems
  } else {
    const persistedProposal = options?.allowLegacySealedReplay === false
      ? null
      : readPersistedFinalizedProposalProof(db, projectId, sourceHandle, reference)
    const allowLegacyReplay = options?.allowLegacySealedReplay === true
      || (options?.allowLegacySealedReplay === undefined
        && (hasSealedFinalizationEffect(db, row.attempt_id, reference, manifest, dedicated)
          || persistedProposal !== null))
    response = parseCharacterArtifact(artifact.text, context, allowLegacyReplay, persistedProposal)
  }
  const model = run.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt
  if (!model || !/^[a-f0-9]{64}$/u.test(model.modelRevision)) throw new Error('CHARACTER_PROPOSAL_PROVENANCE_REQUIRED')
  return { context, response, rejected, model, run, artifact, currentHandle, sourceHandle, stableFinalizationSource: dedicated }
}

export function normalizeFinalizedCharacterProposalSource(db: Database.Database, runs: GenerationRunRepository, projectId: string,
  source: Extract<CharacterProposalSource, { kind: 'finalized-generation' }>) {
  if (!source || source.kind !== 'finalized-generation' || Object.keys(source).some(key => !['kind', 'handle', 'artifact'].includes(key)))
    throw new Error('CHARACTER_PROPOSAL_SOURCE_INVALID')
  const proof = proveFinalizedCharacterGeneration(db, runs, projectId, source.handle, source.artifact)
  const normalized: typeof source = proof.stableFinalizationSource ? {
    kind: 'finalized-generation', handle: proof.sourceHandle,
    artifact: { artifactId: source.artifact.artifactId, revision: source.artifact.revision, textHash: source.artifact.textHash },
  } : structuredClone(source)
  return { source: normalized, currentHandle: proof.currentHandle, stableFinalizationSource: proof.stableFinalizationSource }
}
