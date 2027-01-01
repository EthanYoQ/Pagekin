export const FINALIZED_CHARACTER_REPAIR_SOURCE_KEY = 'finalized-character-repair:v1'
export const FINALIZED_CHARACTER_REPAIR_PROPOSAL_PREFIX = 'fcr:'
export const MAX_FINALIZED_CHARACTER_REPAIR_EXCERPT_CHARS = 1200

export type FinalizedCharacterRepairKind = 'partial' | 'chapter-failed' | 'circuit-broken'
export type FinalizedCharacterRepairStatus = 'open' | 'handled'

export interface FinalizedCharacterRepairFailedItem {
  characterId?: string
  characterName: string
  code: string
  field?: string
  reason: string
}

export interface FinalizedCharacterRepairRecord {
  version: 1
  finalizationId: string
  draftId: number
  chapterNumber: number
  chapterTitle: string
  kind: FinalizedCharacterRepairKind
  status: FinalizedCharacterRepairStatus
  failureCode: string
  summary: string
  failedItems: FinalizedCharacterRepairFailedItem[]
  appliedCharacterNames: string[]
  rawExcerpt?: string
  createdAt: string
  updatedAt: string
}

export interface FinalizedCharacterRepairRecordInput {
  finalizationId: string
  draftId: number
  chapterNumber: number
  chapterTitle: string
  kind: FinalizedCharacterRepairKind
  failureCode: string
  summary: string
  failedItems: FinalizedCharacterRepairFailedItem[]
  appliedCharacterNames?: string[]
  rawExcerpt?: string
}

export interface FinalizedCharacterPartialRepairSummary {
  recordId: string
  failedCount: number
  failedItems: FinalizedCharacterRepairFailedItem[]
}

export interface FinalizedCharacterRepairChannels {
  'finalization:character-repairs-list': {
    args: []
    return: FinalizedCharacterRepairRecord[]
  }
  'finalization:character-repairs-record': {
    args: [input: FinalizedCharacterRepairRecordInput]
    return: FinalizedCharacterRepairRecord
  }
  'finalization:character-repairs-mark-handled': {
    args: [finalizationId: string]
    return: { handled: boolean; record: FinalizedCharacterRepairRecord | null }
  }
}

export function finalizedCharacterRepairProposalId(finalizationId: string): string {
  return `${FINALIZED_CHARACTER_REPAIR_PROPOSAL_PREFIX}${finalizationId}`
}

export function truncateFinalizedCharacterRepairExcerpt(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.split('\u0000').join('').trim()
  if (!cleaned) return undefined
  const chars = [...cleaned]
  return chars.length <= MAX_FINALIZED_CHARACTER_REPAIR_EXCERPT_CHARS
    ? cleaned
    : chars.slice(0, MAX_FINALIZED_CHARACTER_REPAIR_EXCERPT_CHARS).join('')
}
