export type SameNameChoice = 'replace' | 'keep' | 'cancel'

export interface PlanningReplacement {
  id: string
  contentHash: string | null
}

export interface PlanningImportOutcome {
  docId?: string
  replaced?: string[]
  contentUnchanged?: true
}

export interface PlanningImportConflict {
  materialIndex: number
  fileName: string
  documents: Array<PlanningReplacement & { importedAt: string; edited: boolean }>
}
