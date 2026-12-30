import type { MainGenerationRunHandle } from '../services/generation/generation-runtime'
import type { CharacterStaticProvenance, ScopedCharacterResolution } from './character-identity'
import type { CharacterRole } from './character-role'
import type { CharacterStateTextField } from './character-roster'
import type { KeyItemsReplayNotice } from './finalized-continuity'
import type { ImportPurpose } from './import-run'

export interface CharacterStaticFields {
  name: string
  role?: CharacterRole
  gender?: string
  age?: string
  appearance?: string
  personality?: string
  background?: string
  abilities?: string
  motivation?: string
  arc?: string
  notes?: string
}
export type CharacterProposalSource =
  | { kind: 'generation'; inputKind: 'architecture' | 'planning-material'; handle: MainGenerationRunHandle;
      artifacts: { artifactId: string; revision: number; textHash: string }[]; manifestArtifactId?: string }
  | { kind: 'directory'; operationId: string }
  | { kind: 'import'; operationId: string }
  | { kind: 'finalized-generation'; handle: MainGenerationRunHandle;
      artifact: { artifactId: string; revision: number; textHash: string } }
  | { kind: 'legacy-roster-generation'; handle: MainGenerationRunHandle;
      artifact: { artifactId: string; revision: number; textHash: string } }
export const directoryProposalSelectionKey = (chapterNumber: number, index: number) => `${chapterNumber}:${index}`
export const directoryProposalChapter = (selectionKey: string) => Number(selectionKey.slice(0, selectionKey.indexOf(':')))

export interface CharacterProposalStageEvidence { proposalBatchId: string; sourceHash: string }
export interface CharacterProposalItem {
  selectionKey: string
  sourceId: string
  fields: CharacterStaticFields
  relationships: { targetSelectionKey?: string; targetName?: string; relation: string; raw?: unknown }[]
  rawValue?: unknown
  resolution: ScopedCharacterResolution
}
export type CharacterProposalItemDecisionStatus = 'pending' | 'approved' | 'rejected'

export interface CharacterProposalItemDecision {
  status: CharacterProposalItemDecisionStatus
  resolvedCharacterId?: string
  resolvedAt?: string
  resolvedOperationId?: string
}

export interface CharacterProposalBatch {
  proposalBatchId: string
  revision: number
  status: 'pending-approval' | 'approved' | 'cancelled'
  items: CharacterProposalItem[]
  source: CharacterProposalSource
  approvalOperationId?: string
  itemDecisions?: Record<string, CharacterProposalItemDecision>
}

export function characterProposalItemDecisionStatus(
  batch: Pick<CharacterProposalBatch, 'status' | 'itemDecisions'>,
  selectionKey: string,
): CharacterProposalItemDecisionStatus {
  const explicit = batch.itemDecisions?.[selectionKey]?.status
  if (explicit) return explicit
  if (batch.status === 'pending-approval') return 'pending'
  if (batch.status === 'cancelled') return 'rejected'
  return 'approved'
}
export type CharacterProposalDecision =
  | { selectionKey: string; action: 'create' }
  | { selectionKey: string; action: 'map'; characterId: string }
  | { selectionKey: string; action: 'keep-unresolved' }
export interface ApproveCharacterProposalRequest {
  proposalBatchId: string
  expectedRevision: number
  operationId: string
  selections: CharacterProposalDecision[]
  materialGroups?: MaterialGroupDecision[]
  relationships?: { sourceSelectionKey: string; targetSelectionKey?: string; targetCharacterId?: string; relation: string }[]
  edits?: { selectionKey: string; fields: Partial<CharacterStaticFields> }[]
}
export interface MaterialGroupDecision {
  selectionKey: string
  mode: 'merge' | 'separate'
}
export interface CancelCharacterProposalRequest {
  proposalBatchId: string
  expectedRevision: number
}
export type PendingFinalizedCharacterProposalSummary = {
  proposalBatchId: string
  revision: number
} & ({ finalizationId: string; chapterNumber: number; characterNames: string[]; importOperationId?: never; blueprintChapters?: never }
  | { importOperationId: string; importPurpose?: ImportPurpose; itemCount: number; finalizationId?: never; blueprintChapters?: never }
  | { blueprintChapters: { from: number; to: number }; itemCount: number; finalizationId?: never; importOperationId?: never })
export interface CharacterIdentitySnapshot {
  revision: number
  characters: { characterId: string; fields: CharacterStaticFields; retired: boolean; revision: number;
    provenance: CharacterStaticProvenance | Record<string, unknown> }[]
  aliases: { characterId: string; name: string; sourceKey: string; validFrom: number; validThrough: number | null }[]
  relationships: { relationshipId: string; sourceCharacterId: string; targetCharacterId: string; relation: string }[]
}
export interface PendingFinalizedCharacterOccurrence {
  proposalBatchId: string
  revision: number
  selectionKey: string
  finalizationId: string
  chapterNumber: number
  displayName: string
  fields: CharacterStaticFields
  currentState: Partial<Record<CharacterStateTextField, string>>
  evidenceText?: string
  candidateIds: string[]
}

export interface PendingFinalizedCharacterGroup {
  groupKey: string
  displayName: string
  firstChapter: number
  lastChapter: number
  chapterCount: number
  candidateIds: string[]
  mergedProfile: Partial<Omit<CharacterStaticFields, 'name'>>
  occurrences: PendingFinalizedCharacterOccurrence[]
}

export interface FinalizedProposalItemRef {
  proposalBatchId: string
  selectionKey: string
}

export type ResolveFinalizedCharacterGroupRequest =
  | {
      operationId: string
      expectedRevision: number
      items: FinalizedProposalItemRef[]
      action: 'create'
      fields: CharacterStaticFields
    }
  | {
      operationId: string
      expectedRevision: number
      items: FinalizedProposalItemRef[]
      action: 'map'
      characterId: string
      addAlias?: boolean
      aliasName?: string
      fields?: Partial<Omit<CharacterStaticFields, 'name'>>
    }
  | {
      operationId: string
      expectedRevision: number
      items: FinalizedProposalItemRef[]
      action: 'reject'
    }

export interface ResolveFinalizedCharacterGroupResult {
  action: 'create' | 'map' | 'reject'
  characterId?: string
  resolvedCount: number
  appliedStates: number
  revision: number
  keyItemsRecheckNotices?: KeyItemsReplayNotice[]
}

export interface CharacterProposalChannels {
  'character-proposal:stage': { args: [{ source: CharacterProposalSource }]; return: CharacterProposalBatch }
  'character-proposal:read': { args: [{ proposalBatchId: string }]; return: CharacterProposalBatch }
  'character-proposal:list-pending-finalized': { args: []; return: PendingFinalizedCharacterProposalSummary[] }
  'character-proposal:list-pending-finalized-groups': { args: []; return: PendingFinalizedCharacterGroup[] }
  'character-proposal:read-pending-finalized': { args: [{ proposalBatchId: string }]; return: CharacterProposalBatch }
  'character-proposal:approve': { args: [ApproveCharacterProposalRequest]; return: { batch: CharacterProposalBatch; created: { selectionKey: string; characterId: string }[]; appliedGeneratedContent?: boolean; keyItemsRecheckNotices?: KeyItemsReplayNotice[] } }
  'character-proposal:resolve-finalized-group': { args: [ResolveFinalizedCharacterGroupRequest]; return: ResolveFinalizedCharacterGroupResult }
  'character-proposal:cancel': { args: [CancelCharacterProposalRequest]; return: CharacterProposalBatch }
  'character-identity:read': { args: []; return: CharacterIdentitySnapshot }
}
