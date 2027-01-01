import type { MainGenerationRunHandle, MainGenerationRunView, MainGenerationExecuteReceipt } from '../services/generation/generation-runtime'
import type { GenerationTask } from '../services/generation/generation-harness'
import type { ProjectCoreData } from '../../electron/repositories/project-core-repository'
import type { PromptTemplate } from '../services/prompt-templates'
import type { ManuscriptCastIndex } from './import-cast-index'
import type { ImportRunExecutionAuthority } from './import-run'

export const IMPORT_SLOT_MAX_REQUESTS = 32
export const IMPORT_PRIOR_BLUEPRINT_WINDOW = 5

export interface PriorImportBlueprintSummary {
  chapterNumber: number
  title: string
  keyEvents: string
  purpose?: string
  endState?: string
}

export interface ImportGenerationSlot {
  runId: string
  stage: 'global' | 'style' | 'blueprints'
  batchId: string
}
export interface ImportGenerationContext {
  slot: ImportGenerationSlot
  manifestFingerprint: string
  totalChapters: number
  totalWords: number
  core: ProjectCoreData
  prompts: Record<string, PromptTemplate>
  chapters: { number: number; title: string; content: string; contentFingerprint: string; wordCount: number }[]
  quantileChapters?: { number: number; title: string; content: string; contentFingerprint: string; wordCount: number }[]
  referenceIsolated?: boolean
  castIndex?: ManuscriptCastIndex
  priorBlueprints?: PriorImportBlueprintSummary[]
}
export interface ImportGenerationRecovery {
  view: MainGenerationRunView
  modelId: string
  frozenContext: ImportGenerationContext
  blueprintRetryMode?: 'compact-single'
}
export interface ImportGenerationChannels {
  'import-generation:read': { args: [{ slot: ImportGenerationSlot; runId?: string; recoverPendingBlueprintSplit?: boolean; preferredModelId?: string }]; return: ImportGenerationRecovery | null }
  'import-generation:execute': { args: [{ handle: MainGenerationRunHandle; ordinal: number; task: GenerationTask; execution?: ImportRunExecutionAuthority }]; return: MainGenerationExecuteReceipt }
  'import-generation:split-blueprint-slot': { args: [{ handle: MainGenerationRunHandle; execution: ImportRunExecutionAuthority }]; return: { retired: true; splitAt: number } }
}
