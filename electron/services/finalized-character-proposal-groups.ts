import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import {
  characterProposalItemDecisionStatus,
  type ApproveCharacterProposalRequest,
  type CharacterIdentitySnapshot,
  type CharacterProposalBatch,
  type CharacterProposalItem,
  type CharacterProposalItemDecision,
  type CharacterProposalSource,
  type CharacterStaticFields,
  type FinalizedProposalItemRef,
  type PendingFinalizedCharacterGroup,
  type PendingFinalizedCharacterOccurrence,
  type ResolveFinalizedCharacterGroupRequest,
  type ResolveFinalizedCharacterGroupResult,
} from '../../src/shared/character-proposal'
import type { CharacterStaticProvenance } from '../../src/shared/character-identity'
import type { ArchitectureDerivationVersion } from '../../src/shared/character-proposal-parser'
import { extractProposalStatePreview } from '../../src/shared/character-proposal-state'
import { CHARACTER_ROLES } from '../../src/shared/character-role'
import { characterRosterIdentityKey, normalizeCharacterAliases } from '../../src/shared/character-roster'
import { FINALIZED_NEW_CHARACTER_PROFILE_FIELDS, type FinalizedCharacterContext, type KeyItemsReplayNotice } from '../../src/shared/finalized-continuity'
import {
  applyFinalizedProposalCharacterStatesAcrossChapters,
  type FinalizedProposalChapterReplayEntry,
} from '../repositories/character-proposal-state-repository'
import { readFinalizedProposalNotesStatus } from '../repositories/finalized-character-state-helpers'
import {
  CharacterRosterRepository,
  commitCharacterIdentities,
  refreshCharacterIdentityProjection,
  type CharacterIdentityCommitRequest,
} from '../repositories/character-roster-repository'
import { textHash } from '../repositories/generation-run-repository'

export interface CharacterProposalProof {
  items: Omit<CharacterProposalItem, 'resolution'>[]
  sourceHash: string
  provenance: CharacterStaticProvenance | null
}

export interface NormalizedGroupRequestPayload {
  action: 'create' | 'map' | 'reject'
  expectedRevision: number
  occurrenceRefs: FinalizedProposalItemRef[]
  characterId?: string
  fields?: Partial<CharacterStaticFields>
  recordAlias?: { addAlias: boolean; aliasName?: string }
}

export interface FinalizedGroupReceipt {
  payload: NormalizedGroupRequestPayload
  result: ResolveFinalizedCharacterGroupResult
}

export interface CharacterProposalEnvelope {
  version: 1
  architectureDerivationVersion?: 2
  projectId: string
  proof: CharacterProposalProof
  batch: CharacterProposalBatch
  decision?: ApproveCharacterProposalRequest
  created?: { selectionKey: string; characterId: string }[]
  appliedGeneratedContent?: boolean
  keyItemsRecheckNotices?: KeyItemsReplayNotice[]
  approvalProof?: { payloadHash: string; receiptHash: string }
  authorEditProof?: { payloadHash: string; receiptHash: string }
  lastApproval?: {
    operationId: string
    revision: number
    decision: ApproveCharacterProposalRequest
    created?: { selectionKey: string; characterId: string }[]
    appliedGeneratedContent?: boolean
    keyItemsRecheckNotices?: KeyItemsReplayNotice[]
  }
  partialReceipts?: Record<string, {
    decision: ApproveCharacterProposalRequest
    created: { selectionKey: string; characterId: string }[]
    appliedGeneratedContent: boolean
    keyItemsRecheckNotices?: KeyItemsReplayNotice[]
  }>
  groupReceipts?: Record<string, FinalizedGroupReceipt>
}

export interface FinalizedProposalBatchHost {
  readonly db: Database.Database
  readonly projectId: string
  revision(): number
  identitySnapshot(): CharacterIdentitySnapshot
  transferOrigin(): string | undefined
  readEnvelope(proposalBatchId: string): CharacterProposalEnvelope
  readEnvelopeWithContext(proposalBatchId: string, requireCurrentFinalizedSource?: boolean): {
    envelope: CharacterProposalEnvelope
    finalizedContext: FinalizedCharacterContext | null
  }
  sourceProof(source: CharacterProposalSource, forWrite: boolean, version: ArchitectureDerivationVersion): CharacterProposalProof
  readFinalizedProposalGeneration(source: Extract<CharacterProposalSource, { kind: 'finalized-generation' }>): number | undefined
  resolveItems(proof: CharacterProposalProof, snapshot: CharacterIdentitySnapshot): CharacterProposalItem[]
  write(envelope: CharacterProposalEnvelope): void
}

export const CHARACTER_STATIC_FIELD_KEYS = [
  'name', 'role', 'gender', 'age', 'appearance', 'personality', 'background', 'abilities', 'motivation', 'arc', 'notes',
] as const

export const MUTABLE_CHARACTER_STATIC_FIELD_KEYS = [
  'role', 'gender', 'age', 'appearance', 'personality', 'background', 'abilities', 'motivation', 'arc', 'notes',
] as const

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

export function sanitizeStaticProfileFields(
  rawFields: unknown,
  options: { requireName: true },
): CharacterStaticFields
export function sanitizeStaticProfileFields(
  rawFields: unknown,
  options: { requireName: false },
): Partial<Omit<CharacterStaticFields, 'name'>>
export function sanitizeStaticProfileFields(
  rawFields: unknown,
  options: { requireName: boolean },
): CharacterStaticFields | Partial<Omit<CharacterStaticFields, 'name'>> {
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) {
    throw new Error('CHARACTER_FIELDS_INVALID')
  }
  const source = rawFields as Record<string, unknown>
  const clean: Partial<CharacterStaticFields> = {}
  if (options.requireName) {
    if (!nonempty(source.name)) throw new Error('CHARACTER_FIELDS_INVALID')
    clean.name = source.name.trim()
  }
  for (const key of MUTABLE_CHARACTER_STATIC_FIELD_KEYS) {
    const value = source[key]
    if (value === undefined || value === '') continue
    if (typeof value !== 'string') throw new Error('CHARACTER_FIELDS_INVALID')
    const trimmed = value.trim()
    if (!trimmed) continue
    if (key === 'role') {
      if (!CHARACTER_ROLES.includes(trimmed as typeof CHARACTER_ROLES[number])) {
        throw new Error('CHARACTER_FIELDS_INVALID')
      }
      clean.role = trimmed as CharacterStaticFields['role']
    } else {
      clean[key] = trimmed
    }
  }
  return options.requireName ? clean as CharacterStaticFields : clean as Partial<Omit<CharacterStaticFields, 'name'>>
}

export function buildFillEmptyStaticPatch(
  candidateFields: Partial<CharacterStaticFields>,
  existingFields: CharacterStaticFields,
  keys: readonly (keyof Omit<CharacterStaticFields, 'name'>)[] = MUTABLE_CHARACTER_STATIC_FIELD_KEYS,
): Partial<CharacterStaticFields> {
  const fillEmpty: Partial<CharacterStaticFields> = {}
  for (const key of keys) {
    const candidateValue = candidateFields[key]
    if (typeof candidateValue !== 'string' || !candidateValue.trim()) continue
    const currentValue = existingFields[key] ?? ''
    if (currentValue.trim()) continue
    const trimmed = candidateValue.trim()
    if (key === 'role') fillEmpty.role = trimmed as CharacterStaticFields['role']
    else fillEmpty[key] = trimmed
  }
  return fillEmpty
}

export interface ApplyFinalizedItemDecisionsInput {
  envelope: CharacterProposalEnvelope
  itemDecisionsUpdate: Record<string, CharacterProposalItemDecision>
  approval?: {
    operationId: string
    revision: number
    decision: ApproveCharacterProposalRequest
    created: { selectionKey: string; characterId: string }[]
    appliedGeneratedContent: boolean
    keyItemsRecheckNotices?: KeyItemsReplayNotice[]
  }
  resolveItems?: (proof: CharacterProposalProof) => CharacterProposalItem[]
  partialReceipt?: {
    operationId: string
    decision: ApproveCharacterProposalRequest
    created: { selectionKey: string; characterId: string }[]
    appliedGeneratedContent: boolean
    keyItemsRecheckNotices?: KeyItemsReplayNotice[]
  }
  groupReceipt?: {
    operationId: string
    receipt: FinalizedGroupReceipt
  }
  omitItemDecisionsIfCompleteAndUnset?: boolean
}

export function applyFinalizedItemDecisions(input: ApplyFinalizedItemDecisionsInput): CharacterProposalBatch {
  const { envelope, itemDecisionsUpdate, approval, resolveItems, partialReceipt, groupReceipt, omitItemDecisionsIfCompleteAndUnset } = input
  const batch = envelope.batch
  const nextItemDecisions: Record<string, CharacterProposalItemDecision> = {
    ...(batch.itemDecisions ?? {}),
    ...itemDecisionsUpdate,
  }
  const hasPendingRemaining = batch.items.some(item =>
    (nextItemDecisions[item.selectionKey]?.status ?? 'pending') === 'pending',
  )

  if (groupReceipt) {
    envelope.groupReceipts = {
      ...(envelope.groupReceipts ?? {}),
      [groupReceipt.operationId]: structuredClone(groupReceipt.receipt),
    }
  }

  if (hasPendingRemaining) {
    if (approval) {
      envelope.batch = {
        ...batch,
        status: 'pending-approval',
        revision: approval.revision,
        ...(resolveItems ? { items: resolveItems(envelope.proof) } : {}),
        itemDecisions: nextItemDecisions,
      }
      envelope.lastApproval = {
        operationId: approval.operationId,
        revision: approval.revision,
        decision: structuredClone(approval.decision),
        created: structuredClone(approval.created),
        appliedGeneratedContent: approval.appliedGeneratedContent,
        ...(approval.keyItemsRecheckNotices?.length
          ? { keyItemsRecheckNotices: structuredClone(approval.keyItemsRecheckNotices) }
          : {}),
      }
      if (partialReceipt) {
        envelope.partialReceipts = {
          ...(envelope.partialReceipts ?? {}),
          [partialReceipt.operationId]: {
            decision: structuredClone(partialReceipt.decision),
            created: structuredClone(partialReceipt.created),
            appliedGeneratedContent: partialReceipt.appliedGeneratedContent,
            ...(partialReceipt.keyItemsRecheckNotices?.length
              ? { keyItemsRecheckNotices: structuredClone(partialReceipt.keyItemsRecheckNotices) }
              : {}),
          },
        }
      }
    } else {
      envelope.batch = { ...batch, itemDecisions: nextItemDecisions }
    }
    return envelope.batch
  }

  const terminalApproval = approval ?? envelope.lastApproval
  if (terminalApproval) {
    const includeItemDecisions = !omitItemDecisionsIfCompleteAndUnset || Boolean(batch.itemDecisions)
    envelope.batch = {
      ...batch,
      status: 'approved',
      revision: terminalApproval.revision,
      approvalOperationId: terminalApproval.operationId,
      ...(includeItemDecisions ? { itemDecisions: nextItemDecisions } : {}),
    }
    envelope.decision = structuredClone(terminalApproval.decision)
    envelope.created = terminalApproval.created ? structuredClone(terminalApproval.created) : []
    envelope.appliedGeneratedContent = terminalApproval.appliedGeneratedContent
    if (terminalApproval.keyItemsRecheckNotices?.length) {
      envelope.keyItemsRecheckNotices = structuredClone(terminalApproval.keyItemsRecheckNotices)
    } else {
      delete envelope.keyItemsRecheckNotices
    }
    return envelope.batch
  }

  envelope.batch = {
    ...batch,
    status: 'cancelled',
    itemDecisions: nextItemDecisions,
  }
  return envelope.batch
}

export function rejectRemainingPendingFinalizedItems(envelope: CharacterProposalEnvelope): CharacterProposalBatch {
  const resolvedAt = new Date().toISOString()
  const itemDecisionsUpdate: Record<string, CharacterProposalItemDecision> = {}
  for (const item of envelope.batch.items) {
    if (characterProposalItemDecisionStatus(envelope.batch, item.selectionKey) === 'pending') {
      itemDecisionsUpdate[item.selectionKey] = { status: 'rejected', resolvedAt }
    }
  }
  return applyFinalizedItemDecisions({ envelope, itemDecisionsUpdate })
}

export interface PendingFinalizedBatchRecord {
  proposalBatchId: string
  envelope: CharacterProposalEnvelope
  finalizationId: string
  draftId: number
  chapterNumber: number
  pendingItems: CharacterProposalItem[]
}

export function collectCurrentPendingFinalizedBatches(host: FinalizedProposalBatchHost): PendingFinalizedBatchRecord[] {
  const rows = host.db.prepare('SELECT proposal_id FROM character_identity_proposals WHERE source_key=? ORDER BY proposal_id')
    .all(`character-proposal-v1:${host.projectId}`) as { proposal_id: string }[]
  const results: PendingFinalizedBatchRecord[] = []
  for (const { proposal_id } of rows) {
    try {
      const envelope = host.readEnvelope(proposal_id)
      const provenance = envelope.proof.provenance
      const source = provenance && 'source' in provenance ? provenance.source : undefined
      if (envelope.batch.status !== 'pending-approval' || envelope.batch.source.kind !== 'finalized-generation' || !source) continue
      const pendingItems = envelope.batch.items.filter(item =>
        characterProposalItemDecisionStatus(envelope.batch, item.selectionKey) === 'pending',
      )
      if (!pendingItems.length) continue
      const finalized = host.db.prepare('SELECT f.draft_id AS draftId, d.chapter_number AS chapterNumber FROM finalization_outbox f JOIN drafts d ON d.id=f.draft_id WHERE f.finalization_id=?')
        .get(source.sourceId) as { draftId: number; chapterNumber: number } | undefined
      if (!finalized) continue
      const proposalGeneration = host.readFinalizedProposalGeneration(envelope.batch.source)
      if (readFinalizedProposalNotesStatus(host.db, finalized.draftId, proposalGeneration).kind === 'stale') continue
      results.push({
        proposalBatchId: proposal_id,
        envelope,
        finalizationId: source.sourceId,
        draftId: finalized.draftId,
        chapterNumber: finalized.chapterNumber,
        pendingItems,
      })
    } catch { continue }
  }
  return results
}

export function listPendingFinalizedGroups(host: FinalizedProposalBatchHost): PendingFinalizedCharacterGroup[] {
  const snapshot = host.identitySnapshot()
  const occurrencesByGroup = new Map<string, PendingFinalizedCharacterOccurrence[]>()
  for (const record of collectCurrentPendingFinalizedBatches(host)) {
    const resolvedItems = host.resolveItems(record.envelope.proof, snapshot)
    for (const item of resolvedItems) {
      if (characterProposalItemDecisionStatus(record.envelope.batch, item.selectionKey) !== 'pending') continue
      const groupKey = characterRosterIdentityKey(item.fields.name)
      if (!groupKey) continue
      const preview = extractProposalStatePreview('finalized-generation', item.rawValue)
      const candidateIds = item.resolution.status === 'resolved' ? [item.resolution.characterId] : item.resolution.candidateIds
      const list = occurrencesByGroup.get(groupKey) ?? []
      list.push({
        proposalBatchId: record.proposalBatchId,
        revision: snapshot.revision,
        selectionKey: item.selectionKey,
        finalizationId: record.finalizationId,
        chapterNumber: record.chapterNumber,
        displayName: item.fields.name,
        fields: structuredClone(item.fields),
        currentState: preview ? structuredClone(preview.fields) : {},
        ...(preview?.evidenceText ? { evidenceText: preview.evidenceText } : {}),
        candidateIds: [...candidateIds],
      })
      occurrencesByGroup.set(groupKey, list)
    }
  }
  const groups: PendingFinalizedCharacterGroup[] = []
  for (const [groupKey, list] of occurrencesByGroup) {
    list.sort((a, b) =>
      a.chapterNumber - b.chapterNumber
      || a.proposalBatchId.localeCompare(b.proposalBatchId, 'en-US')
      || a.selectionKey.localeCompare(b.selectionKey, 'en-US'),
    )
    const mergedProfile: Partial<Omit<CharacterStaticFields, 'name'>> = {}
    const candidateSet = new Set<string>()
    const chapterSet = new Set<number>()
    for (const occurrence of list) {
      chapterSet.add(occurrence.chapterNumber)
      for (const id of occurrence.candidateIds) candidateSet.add(id)
      for (const field of FINALIZED_NEW_CHARACTER_PROFILE_FIELDS) {
        if (field === 'role') {
          if (!mergedProfile.role && occurrence.fields.role) mergedProfile.role = occurrence.fields.role
        } else {
          const val = occurrence.fields[field]
          if (!mergedProfile[field] && typeof val === 'string' && val.trim()) {
            mergedProfile[field] = val.trim()
          }
        }
      }
    }
    groups.push({
      groupKey,
      displayName: list[0]!.displayName,
      firstChapter: list[0]!.chapterNumber,
      lastChapter: list.at(-1)!.chapterNumber,
      chapterCount: chapterSet.size,
      candidateIds: [...candidateSet].sort(),
      mergedProfile,
      occurrences: list,
    })
  }
  groups.sort((a, b) =>
    a.firstChapter - b.firstChapter
    || a.displayName.localeCompare(b.displayName, 'zh-CN')
    || a.groupKey.localeCompare(b.groupKey, 'en-US'),
  )
  return groups
}

interface OrderedGroupEntry {
  proposalBatchId: string
  selectionKey: string
  chapterNumber: number
  item: CharacterProposalItem
  envelope: CharacterProposalEnvelope
  finalizedContext: FinalizedCharacterContext
  proposalGeneration: number | undefined
}

interface PartitionedStaticFields {
  primaryDerivedFields: Partial<CharacterStaticFields>
  laterDerivedGroups: Array<{ provenance: CharacterStaticProvenance; fields: Partial<CharacterStaticFields> }>
  authorEditedFields: Partial<CharacterStaticFields>
}

function buildExtractedFieldSources(
  orderedEntries: readonly OrderedGroupEntry[],
): Map<keyof CharacterStaticFields, { value: string; provenance: CharacterStaticProvenance }> {
  const sources = new Map<keyof CharacterStaticFields, { value: string; provenance: CharacterStaticProvenance }>()
  for (const entry of orderedEntries) {
    const provenance = entry.envelope.proof.provenance
    if (!provenance || !['generated', 'derived'].includes(provenance.kind)) continue
    for (const key of CHARACTER_STATIC_FIELD_KEYS) {
      if (sources.has(key)) continue
      const raw = entry.item.fields[key]
      if (typeof raw === 'string' && raw.trim()) {
        sources.set(key, { value: raw.trim(), provenance })
      }
    }
  }
  return sources
}

function partitionFieldsByProvenance(
  submittedFields: Partial<CharacterStaticFields>,
  primaryProvenance: CharacterStaticProvenance,
  extractedSources: ReadonlyMap<keyof CharacterStaticFields, { value: string; provenance: CharacterStaticProvenance }>,
): PartitionedStaticFields {
  const primaryDerivedFields: Partial<CharacterStaticFields> = {}
  const authorEditedFields: Partial<CharacterStaticFields> = {}
  const laterByProvenanceKey = new Map<string, { provenance: CharacterStaticProvenance; fields: Partial<CharacterStaticFields> }>()

  for (const key of CHARACTER_STATIC_FIELD_KEYS) {
    const value = submittedFields[key]
    if (typeof value !== 'string' || !value.trim()) continue
    const extracted = extractedSources.get(key)
    if (!extracted || extracted.value !== value) {
      if (key === 'role') authorEditedFields.role = value as CharacterStaticFields['role']
      else authorEditedFields[key] = value
      continue
    }
    if (isDeepStrictEqual(extracted.provenance, primaryProvenance)) {
      if (key === 'role') primaryDerivedFields.role = value as CharacterStaticFields['role']
      else primaryDerivedFields[key] = value
      continue
    }
    const provKey = JSON.stringify(extracted.provenance)
    let group = laterByProvenanceKey.get(provKey)
    if (!group) {
      group = { provenance: extracted.provenance, fields: {} }
      laterByProvenanceKey.set(provKey, group)
    }
    if (key === 'role') group.fields.role = value as CharacterStaticFields['role']
    else group.fields[key] = value
  }

  return {
    primaryDerivedFields,
    laterDerivedGroups: [...laterByProvenanceKey.values()],
    authorEditedFields,
  }
}

function normalizeGroupRequestPayload(
  request: ResolveFinalizedCharacterGroupRequest,
  earliestDisplayName: string,
): {
  payload: NormalizedGroupRequestPayload
  createFields?: CharacterStaticFields
  mapFields?: Partial<Omit<CharacterStaticFields, 'name'>>
} {
  const occurrenceRefs = [...request.items]
    .map(ref => ({ proposalBatchId: ref.proposalBatchId, selectionKey: ref.selectionKey }))
    .sort((a, b) => a.proposalBatchId.localeCompare(b.proposalBatchId, 'en-US') || a.selectionKey.localeCompare(b.selectionKey, 'en-US'))

  if (request.action === 'reject') {
    return {
      payload: {
        action: 'reject',
        expectedRevision: request.expectedRevision,
        occurrenceRefs,
      },
    }
  }

  if (request.action === 'create') {
    const createFields = sanitizeStaticProfileFields(request.fields, { requireName: true })
    return {
      payload: {
        action: 'create',
        expectedRevision: request.expectedRevision,
        occurrenceRefs,
        fields: createFields,
      },
      createFields,
    }
  }

  if (!nonempty(request.characterId)) throw new Error('CHARACTER_APPROVAL_INVALID')
  const mapFields = request.fields !== undefined
    ? sanitizeStaticProfileFields(request.fields, { requireName: false })
    : {}
  const addAlias = Boolean(request.addAlias)
  const aliasName = addAlias ? (request.aliasName ?? earliestDisplayName).trim() : undefined
  return {
    payload: {
      action: 'map',
      expectedRevision: request.expectedRevision,
      occurrenceRefs,
      characterId: request.characterId,
      ...(Object.keys(mapFields).length > 0 ? { fields: mapFields } : {}),
      recordAlias: {
        addAlias,
        ...(aliasName ? { aliasName } : {}),
      },
    },
    mapFields,
  }
}

export function resolveFinalizedGroup(
  host: FinalizedProposalBatchHost,
  request: ResolveFinalizedCharacterGroupRequest,
): ResolveFinalizedCharacterGroupResult {
  if (!request || !nonempty(request.operationId) || request.operationId.length > 256
    || !Number.isSafeInteger(request.expectedRevision)
    || !Array.isArray(request.items) || request.items.length === 0
    || !['create', 'map', 'reject'].includes(request.action)) {
    throw new Error('CHARACTER_APPROVAL_INVALID')
  }
  const seenRefs = new Set<string>()
  for (const ref of request.items) {
    if (!ref || !nonempty(ref.proposalBatchId) || !nonempty(ref.selectionKey)) {
      throw new Error('CHARACTER_APPROVAL_SELECTION_INVALID')
    }
    const key = `${ref.proposalBatchId}\u0000${ref.selectionKey}`
    if (seenRefs.has(key)) throw new Error('CHARACTER_APPROVAL_SELECTION_INVALID')
    seenRefs.add(key)
  }

  return host.db.transaction(() => {
    const byBatchId = new Map<string, {
      envelope: CharacterProposalEnvelope
      finalizedContext: FinalizedCharacterContext
      proposalGeneration: number | undefined
      selectionKeys: string[]
    }>()
    const orderedEntries: OrderedGroupEntry[] = []

    for (const ref of request.items) {
      let entry = byBatchId.get(ref.proposalBatchId)
      if (!entry) {
        const { envelope, finalizedContext } = host.readEnvelopeWithContext(ref.proposalBatchId)
        if (envelope.batch.source.kind !== 'finalized-generation' || !finalizedContext) {
          throw new Error('CHARACTER_PROPOSAL_NOT_PENDING_FINALIZED')
        }
        const proposalGeneration = host.readFinalizedProposalGeneration(envelope.batch.source)
        if (readFinalizedProposalNotesStatus(host.db, finalizedContext.source.draftId, proposalGeneration).kind === 'stale') {
          throw new Error('CHARACTER_PROPOSAL_SOURCE_CHANGED')
        }
        entry = { envelope, finalizedContext, proposalGeneration, selectionKeys: [] }
        byBatchId.set(ref.proposalBatchId, entry)
      }
      const item = entry.envelope.batch.items.find(candidate => candidate.selectionKey === ref.selectionKey)
      if (!item) throw new Error('CHARACTER_APPROVAL_SELECTION_INVALID')
      entry.selectionKeys.push(ref.selectionKey)
      orderedEntries.push({
        proposalBatchId: ref.proposalBatchId,
        selectionKey: ref.selectionKey,
        chapterNumber: entry.finalizedContext.source.chapterNumber,
        item,
        envelope: entry.envelope,
        finalizedContext: entry.finalizedContext,
        proposalGeneration: entry.proposalGeneration,
      })
    }

    const expectedGroupKey = characterRosterIdentityKey(orderedEntries[0]!.item.fields.name)
    if (!expectedGroupKey || orderedEntries.some(entry => characterRosterIdentityKey(entry.item.fields.name) !== expectedGroupKey)) {
      throw new Error('CHARACTER_APPROVAL_SELECTION_INVALID')
    }

    orderedEntries.sort((a, b) =>
      a.chapterNumber - b.chapterNumber
      || a.proposalBatchId.localeCompare(b.proposalBatchId, 'en-US')
      || a.selectionKey.localeCompare(b.selectionKey, 'en-US'),
    )

    const earliest = orderedEntries[0]!
    const normalized = normalizeGroupRequestPayload(request, earliest.item.fields.name)

    const savedReceipts = [...byBatchId.values()]
      .map(entry => entry.envelope.groupReceipts?.[request.operationId])
      .filter((item): item is FinalizedGroupReceipt => item !== undefined)
    if (savedReceipts.length > 0) {
      const allBatchesHaveMatchingReceipt = savedReceipts.length === byBatchId.size
        && savedReceipts.every(saved => isDeepStrictEqual(saved.payload, normalized.payload))
      const allEntriesMatchOperation = orderedEntries.every(({ envelope, selectionKey }) =>
        envelope.batch.itemDecisions?.[selectionKey]?.resolvedOperationId === request.operationId,
      )
      if (!allBatchesHaveMatchingReceipt || !allEntriesMatchOperation) {
        throw new Error('CHARACTER_APPROVAL_NONCE_CONFLICT')
      }
      return structuredClone(savedReceipts[0]!.result)
    }

    if (orderedEntries.some(({ envelope, selectionKey }) =>
      envelope.batch.itemDecisions?.[selectionKey]?.resolvedOperationId === request.operationId,
    )) {
      throw new Error('CHARACTER_APPROVAL_NONCE_CONFLICT')
    }

    if (request.action === 'reject' && host.db.prepare('SELECT 1 FROM character_identity_approvals WHERE operation_id=?').get(request.operationId)) {
      throw new Error('CHARACTER_APPROVAL_NONCE_CONFLICT')
    }

    if (request.action !== 'reject' && !['ready', 'empty'].includes(CharacterRosterRepository.read(host.db).status)) {
      throw new Error('CHARACTER_AUTHOR_ROSTER_NOT_READY')
    }
    if (host.revision() !== request.expectedRevision) throw new Error('CHARACTER_ID_REVISION_CONFLICT')

    for (const { envelope, selectionKey } of orderedEntries) {
      if (envelope.batch.status !== 'pending-approval') throw new Error('CHARACTER_PROPOSAL_ALREADY_APPROVED')
      if (characterProposalItemDecisionStatus(envelope.batch, selectionKey) !== 'pending') {
        throw new Error('CHARACTER_PROPOSAL_ALREADY_APPROVED')
      }
    }

    for (const { envelope } of byBatchId.values()) {
      const proof = host.sourceProof(envelope.batch.source, true, 1)
      if (!proof.provenance || !['generated', 'derived'].includes(proof.provenance.kind)) {
        throw new Error('CHARACTER_PROPOSAL_PROVENANCE_REQUIRED')
      }
    }

    const resolvedAt = new Date().toISOString()

    if (request.action === 'reject') {
      const result: ResolveFinalizedCharacterGroupResult = {
        action: 'reject',
        resolvedCount: orderedEntries.length,
        appliedStates: 0,
        revision: host.revision(),
      }
      const receipt: FinalizedGroupReceipt = { payload: normalized.payload, result }
      for (const { envelope, selectionKeys } of byBatchId.values()) {
        const itemDecisionsUpdate: Record<string, CharacterProposalItemDecision> = {}
        for (const key of selectionKeys) {
          itemDecisionsUpdate[key] = { status: 'rejected', resolvedAt, resolvedOperationId: request.operationId }
        }
        applyFinalizedItemDecisions({
          envelope,
          itemDecisionsUpdate,
          groupReceipt: { operationId: request.operationId, receipt },
        })
        host.write(envelope)
      }
      return result
    }

    const primaryProvenance = earliest.envelope.proof.provenance
    if (!primaryProvenance || !['generated', 'derived'].includes(primaryProvenance.kind)) {
      throw new Error('CHARACTER_PROPOSAL_PROVENANCE_REQUIRED')
    }
    const extractedSources = buildExtractedFieldSources(orderedEntries)

    const commitStep = (commitRequest: CharacterIdentityCommitRequest) => {
      const frozen = JSON.stringify(commitRequest)
      return commitCharacterIdentities(host.db, commitRequest, candidate => JSON.stringify(candidate) === frozen)
    }

    let targetCharacterId: string
    let currentRevision: number
    let lastCommitOperationId: string
    let laterDerivedGroups: Array<{ provenance: CharacterStaticProvenance; fields: Partial<CharacterStaticFields> }>
    let authorEditedFields: Partial<CharacterStaticFields>

    if (request.action === 'create') {
      const createFields = normalized.createFields!
      const partitioned = partitionFieldsByProvenance(createFields, primaryProvenance, extractedSources)
      laterDerivedGroups = partitioned.laterDerivedGroups
      authorEditedFields = partitioned.authorEditedFields
      const creationFields: CharacterStaticFields = {
        ...partitioned.primaryDerivedFields,
        name: createFields.name,
      }
      const receipt = commitStep({
        approval: {
          operationId: request.operationId,
          expectedRevision: request.expectedRevision,
          source: primaryProvenance,
          action: 'adopt-import',
        },
        changes: [],
        creations: [{ selectionKey: 'group:create', fields: creationFields }],
        retireIds: [],
        relationships: [],
        resolutions: [],
      })
      targetCharacterId = receipt.created[0]!.characterId
      currentRevision = receipt.revision
      lastCommitOperationId = receipt.operationId
    } else {
      const existing = host.identitySnapshot().characters.find(c => c.characterId === request.characterId && !c.retired)
      if (!existing) throw new Error('CHARACTER_ID_UNKNOWN')
      const fillEmpty = buildFillEmptyStaticPatch(normalized.mapFields ?? {}, existing.fields)
      const partitioned = partitionFieldsByProvenance(fillEmpty, primaryProvenance, extractedSources)
      laterDerivedGroups = partitioned.laterDerivedGroups
      authorEditedFields = partitioned.authorEditedFields
      const aliasSource = normalized.payload.recordAlias?.addAlias
        ? (normalized.payload.recordAlias.aliasName ?? '')
        : ''
      const aliases = aliasSource ? (normalizeCharacterAliases([aliasSource], existing.fields.name) ?? []) : []
      const changes = Object.keys(partitioned.primaryDerivedFields).length > 0 || aliases.length > 0
        ? [{
            characterId: request.characterId,
            fields: partitioned.primaryDerivedFields,
            ...(aliases.length ? { aliases } : {}),
          }]
        : []
      const receipt = commitStep({
        approval: {
          operationId: request.operationId,
          expectedRevision: request.expectedRevision,
          source: primaryProvenance,
          action: 'adopt-import',
        },
        changes,
        creations: [],
        retireIds: [],
        relationships: [],
        resolutions: [],
      })
      targetCharacterId = request.characterId
      currentRevision = receipt.revision
      lastCommitOperationId = receipt.operationId
    }

    for (let index = 0; index < laterDerivedGroups.length; index++) {
      const derivedGroup = laterDerivedGroups[index]!
      const derivedReceipt = commitStep({
        approval: {
          operationId: `${request.operationId}:derived:${index + 1}`,
          expectedRevision: currentRevision,
          source: derivedGroup.provenance,
          action: 'adopt-import',
        },
        changes: [{ characterId: targetCharacterId, fields: derivedGroup.fields }],
        creations: [],
        retireIds: [],
        relationships: [],
        resolutions: [],
      })
      currentRevision = derivedReceipt.revision
      lastCommitOperationId = derivedReceipt.operationId
    }

    if (Object.keys(authorEditedFields).length > 0) {
      const earliestSource = earliest.envelope.batch.source
      const epoch = earliestSource.kind === 'finalized-generation' ? earliestSource.handle.epoch : ''
      const authorReceipt = commitStep({
        approval: {
          operationId: `${request.operationId}:author-edit`,
          expectedRevision: currentRevision,
          source: {
            kind: 'author',
            source: {
              projectId: host.projectId,
              epoch,
              sourceId: `finalized-group-edit:${request.operationId}`,
              revision: currentRevision,
              contentHash: textHash(JSON.stringify(authorEditedFields)),
            },
          },
          action: 'author-edit',
        },
        changes: [{ characterId: targetCharacterId, fields: authorEditedFields }],
        creations: [],
        retireIds: [],
        relationships: [],
        resolutions: [],
      })
      currentRevision = authorReceipt.revision
      lastCommitOperationId = authorReceipt.operationId
    }

    const chapterReplays: FinalizedProposalChapterReplayEntry[] = []
    for (const { envelope, finalizedContext, proposalGeneration, selectionKeys } of byBatchId.values()) {
      const keySet = new Set(selectionKeys)
      const selectedItems = envelope.batch.items.filter(item => keySet.has(item.selectionKey))
      chapterReplays.push({
        context: finalizedContext,
        proposalGeneration,
        items: selectedItems,
        selections: selectedItems.map(item => ({ selectionKey: item.selectionKey, action: 'map' as const, characterId: targetCharacterId })),
        created: [],
      })
    }

    const stateResult = applyFinalizedProposalCharacterStatesAcrossChapters(host.db, {
      projectId: host.projectId,
      originProjectId: host.transferOrigin(),
      operationId: request.operationId,
      chapters: chapterReplays,
    })

    refreshCharacterIdentityProjection(host.db)
    const freshSnapshot = host.identitySnapshot()

    const result: ResolveFinalizedCharacterGroupResult = {
      action: request.action,
      characterId: targetCharacterId,
      resolvedCount: orderedEntries.length,
      appliedStates: stateResult.applied,
      revision: currentRevision,
      ...(stateResult.keyItemsRecheckNotices?.length
        ? { keyItemsRecheckNotices: structuredClone(stateResult.keyItemsRecheckNotices) }
        : {}),
    }
    const groupReceipt: FinalizedGroupReceipt = { payload: normalized.payload, result }

    for (const { envelope, selectionKeys } of byBatchId.values()) {
      const itemDecisionsUpdate: Record<string, CharacterProposalItemDecision> = {}
      for (const key of selectionKeys) {
        itemDecisionsUpdate[key] = {
          status: 'approved',
          resolvedCharacterId: targetCharacterId,
          resolvedAt,
          resolvedOperationId: request.operationId,
        }
      }
      const syntheticDecision: ApproveCharacterProposalRequest = {
        proposalBatchId: envelope.batch.proposalBatchId,
        expectedRevision: request.expectedRevision,
        operationId: lastCommitOperationId,
        selections: selectionKeys.map(selectionKey => ({ selectionKey, action: 'map' as const, characterId: targetCharacterId })),
      }
      const createdList = request.action === 'create'
        ? [{ selectionKey: selectionKeys[0]!, characterId: targetCharacterId }]
        : []
      applyFinalizedItemDecisions({
        envelope,
        itemDecisionsUpdate,
        approval: {
          operationId: lastCommitOperationId,
          revision: currentRevision,
          decision: syntheticDecision,
          created: createdList,
          appliedGeneratedContent: true,
        },
        resolveItems: proof => host.resolveItems(proof, freshSnapshot),
        groupReceipt: { operationId: request.operationId, receipt: groupReceipt },
      })
      host.write(envelope)
    }

    return result
  }).immediate()
}
