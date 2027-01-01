import type { FinalizationSnapshot } from '../services/finalization-snapshot'

export type FinalizationCommitSnapshot = FinalizationSnapshot & {
  readonly expectedDraftContentHash?: string
}
