import type { MainGenerationRunHandle, MainGenerationRunView, MainGenerationExecuteReceipt } from '../services/generation/generation-runtime'
import type { GenerationTask } from '../services/generation/generation-harness'
import type { ProjectCoreData } from '../../electron/repositories/project-core-repository'
import type { PromptTemplate } from '../services/prompt-templates'
import type { ManuscriptCastIndex } from './import-cast-index'
import type { ImportRunExecutionAuthority } from './import-run'

export const IMPORT_SLOT_MAX_REQUESTS = 32
export const IMPORT_PRIOR_BLUEPRINT_WINDOW = 5
export const MAX_PRIOR_BLUEPRINT_TITLE_CHARS = 120
export const MAX_PRIOR_BLUEPRINT_FIELD_CHARS = 400

export interface PriorImportBlueprintSummary {
  chapterNumber: number
  title: string
  keyEvents: string
  purpose?: string
  endState?: string
}

function clipPriorBlueprintText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\s+/gu, ' ').trim()
  if (!normalized) return ''
  const chars = Array.from(normalized)
  return chars.length <= maxChars ? normalized : `${chars.slice(0, maxChars).join('')}…`
}

export function toPriorImportBlueprintSummary(candidate: {
  chapterNumber?: unknown
  title?: unknown
  keyEvents?: unknown
  purpose?: unknown
  endState?: unknown
}): PriorImportBlueprintSummary | null {
  if (
    typeof candidate.chapterNumber !== 'number'
    || !Number.isSafeInteger(candidate.chapterNumber)
    || candidate.chapterNumber < 1
  ) {
    return null
  }
  const title = clipPriorBlueprintText(candidate.title, MAX_PRIOR_BLUEPRINT_TITLE_CHARS)
  const keyEvents = clipPriorBlueprintText(candidate.keyEvents, MAX_PRIOR_BLUEPRINT_FIELD_CHARS)
  const purpose = clipPriorBlueprintText(candidate.purpose, MAX_PRIOR_BLUEPRINT_FIELD_CHARS)
  const endState = clipPriorBlueprintText(candidate.endState, MAX_PRIOR_BLUEPRINT_FIELD_CHARS)
  if (!keyEvents && !purpose && !endState) return null
  return {
    chapterNumber: candidate.chapterNumber,
    title,
    keyEvents,
    ...(purpose ? { purpose } : {}),
    ...(endState ? { endState } : {}),
  }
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
  modelContextWindowTokens?: number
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
