import type { ProjectSessionContext } from '../../shared/ipc-channels'
import type { NovelConfig } from '../../shared/ipc-channels'
import type { ProjectCoreData } from '../../../electron/repositories/project-core-repository'
import type { CharacterRosterEntry } from '../../shared/character-roster'
import { IMPORT_FILL_FIELDS, isImportFillValueEmpty, type ImportFillField, type ImportFillSuggestion } from '../../shared/import-fill-empty'
import type { ImportGlobalFactsCore } from '../../shared/import-global-facts'
import type { ImportRunEffectReceipt } from '../../shared/import-run'
import { ipc } from '../ipc-client'
import { specificWriteFailure } from '../specific-write-failure'
import { authorError } from '../../i18n/app-errors'
import { currentInterfaceLocale } from '../../stores/locale-store'
import { useProjectStore } from '../../stores/project-store'
import { useEditorStore } from '../../stores/editor-store'
import { createProjectArchTabId, shouldSyncProjectArchTab } from '../../components/editor/arch-file-refresh-policy'
import { isProjectSessionCurrent } from '../../components/project-session-gate'
import { globalEventBus } from '../../shared/event-bus'

const SUGGESTION_STAGES = ['global', 'style'] as const

function normalized(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value
}

function suggestionsOf(effectReceipt: unknown): ImportFillSuggestion[] {
  const receipt = effectReceipt as { mode?: string; suggestions?: ImportFillSuggestion[] } | undefined
  return receipt?.mode === 'fill-empty' && Array.isArray(receipt.suggestions) ? receipt.suggestions : []
}

export interface ReferenceIsolatedBlueprintSample {
  chapterNumber: number
  title: string
  keyEvents: string
}

export interface ReferenceIsolatedArchive {
  fields: ImportFillSuggestion[]
  characters: CharacterRosterEntry[]
  blueprints: ReferenceIsolatedBlueprintSample[]
}

export type ImportRunSuggestionsOutcome =
  | { kind: 'fill-empty'; suggestions: ImportFillSuggestion[] }
  | { kind: 'reference-isolated'; archive: ReferenceIsolatedArchive }

function isReferenceIsolatedReceipt(effectReceipt: unknown): effectReceipt is Record<string, unknown> {
  return typeof effectReceipt === 'object'
    && effectReceipt !== null
    && (effectReceipt as { mode?: unknown }).mode === 'reference-isolated'
}

function extractIsolatedArchive(
  receipts: readonly ImportRunEffectReceipt[],
  core: ProjectCoreData | null,
): ReferenceIsolatedArchive {
  const fields: ImportFillSuggestion[] = []
  const seenFields = new Set<ImportFillField>()
  const characters: CharacterRosterEntry[] = []
  const blueprints: ReferenceIsolatedBlueprintSample[] = []

  const addField = (field: ImportFillField, value: unknown) => {
    if (seenFields.has(field) || isImportFillValueEmpty(field, value)) return
    seenFields.add(field)
    const currentRaw = core ? core[field] : ''
    const current = typeof currentRaw === 'number' || typeof currentRaw === 'string'
      ? (normalized(currentRaw) as string | number)
      : ''
    fields.push({
      field,
      current,
      inferred: normalized(value) as string | number,
    })
  }

  for (const receipt of receipts) {
    if (receipt.state !== 'committed' || !isReferenceIsolatedReceipt(receipt.effectReceipt)) continue
    const data = receipt.effectReceipt
    if (receipt.kind === 'project-writing-style' && typeof data.writingStyle === 'string') {
      addField('writingStyle', data.writingStyle)
    } else if (receipt.kind === 'project-global-facts') {
      const isolatedCore = data.core as Partial<ImportGlobalFactsCore> | undefined
      if (isolatedCore) {
        for (const field of IMPORT_FILL_FIELDS) {
          if (field === 'writingStyle' || field === 'totalChapters') continue
          addField(field, isolatedCore[field])
        }
      }
      if (Array.isArray(data.characterEntries)) {
        characters.push(...(data.characterEntries as CharacterRosterEntry[]))
      }
    } else if (receipt.kind === 'chapter-blueprint-range' && Array.isArray(data.blueprints)) {
      for (const item of data.blueprints as Array<{ chapterNumber?: unknown; title?: unknown; keyEvents?: unknown }>) {
        if (typeof item.chapterNumber === 'number') {
          blueprints.push({
            chapterNumber: item.chapterNumber,
            title: typeof item.title === 'string' ? item.title : '',
            keyEvents: typeof item.keyEvents === 'string' ? item.keyEvents : '',
          })
        }
      }
    }
  }

  blueprints.sort((left, right) => left.chapterNumber - right.chapterNumber)
  return { fields, characters, blueprints }
}

export async function loadImportRunOutcome(
  runId: string,
  session: ProjectSessionContext,
  projectPath: string,
): Promise<ImportRunSuggestionsOutcome> {
  const receipts = await Promise.all(SUGGESTION_STAGES.map(stage => ipc.invokeWithProjectSession(
    session, 'db:import-run-effect-receipt-get', runId, stage, 'done', projectPath,
  )))
  const committed = receipts.filter((receipt): receipt is ImportRunEffectReceipt => receipt?.state === 'committed')
  const hasFillEmpty = committed.some(receipt => (receipt.effectReceipt as { mode?: string } | undefined)?.mode === 'fill-empty')
  if (hasFillEmpty) {
    const suggestions = committed.flatMap(receipt => suggestionsOf(receipt.effectReceipt))
    if (suggestions.length === 0) return { kind: 'fill-empty', suggestions: [] }
    const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
    if (!core) return { kind: 'fill-empty', suggestions: [] }
    return {
      kind: 'fill-empty',
      suggestions: suggestions
        .map(item => ({ ...item, current: normalized(core[item.field]) as string | number }))
        .filter(item => item.current !== item.inferred),
    }
  }
  const hasIsolated = committed.some(receipt => isReferenceIsolatedReceipt(receipt.effectReceipt))
  let allReceipts: ImportRunEffectReceipt[] = committed
  if (hasIsolated || committed.length === 0) {
    try {
      const listed = await ipc.invokeWithProjectSession(
        session, 'db:import-run-list-effect-receipts', runId, projectPath,
      )
      if (Array.isArray(listed) && listed.length > 0) allReceipts = listed
    } catch {
      if (!hasIsolated) return { kind: 'fill-empty', suggestions: [] }
    }
  }
  if (!allReceipts.some(receipt => receipt.state === 'committed' && isReferenceIsolatedReceipt(receipt.effectReceipt))) {
    return { kind: 'fill-empty', suggestions: [] }
  }
  const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
  return {
    kind: 'reference-isolated',
    archive: extractIsolatedArchive(allReceipts, core),
  }
}

export async function loadPendingImportSuggestions(
  runId: string,
  session: ProjectSessionContext,
  projectPath: string,
): Promise<ImportFillSuggestion[]> {
  const outcome = await loadImportRunOutcome(runId, session, projectPath)
  return outcome.kind === 'fill-empty' ? outcome.suggestions : []
}

export function configFieldsFromCore(core: ProjectCoreData): Partial<NovelConfig> {
  return {
    genre: core.genre,
    subGenre: core.subGenre,
    targetAudience: core.targetAudience,
    totalChapters: core.totalChapters,
    wordsPerChapter: core.wordsPerChapter,
    plotStructure: core.plotStructure as NovelConfig['plotStructure'],
    narrativePOV: core.narrativePov as NovelConfig['narrativePOV'],
    writingStyle: core.writingStyle,
    globalGuidance: core.globalGuidance,
    goldenFinger: core.goldenFinger,
    coreOutline: core.coreOutline,
    worldSetting: core.worldSetting,
    protagonistProfile: core.protagonistProfile,
  }
}

const ARCH_FIELDS = ['premise', 'worldbuilding', 'synopsis'] as const

function publishAdoptedArchitecture(core: ProjectCoreData, fields: ReadonlySet<string>, session: ProjectSessionContext, runId: string): void {
  const store = useEditorStore.getState()
  for (const field of ARCH_FIELDS) {
    if (!fields.has(field)) continue
    const tabId = createProjectArchTabId(session.projectPath, `ai-novel://core/${field}`)
    const tab = store.tabs.find(item => item.id === tabId)
    if (tab && shouldSyncProjectArchTab(tab, session.projectPath)) {
      const content = core[field] ?? ''
      store.syncTabContent(tabId, content)
      store.markTabSaved(tabId, content)
    }
    globalEventBus.emit('ARCH_FILE_UPDATED', { fileName: `${field}.md`, projectPath: session.projectPath, projectSession: session, runId })
  }
}

export async function adoptImportSuggestions(
  items: readonly ImportFillSuggestion[],
  session: ProjectSessionContext,
  projectPath: string,
  runId: string,
): Promise<void> {
  const atClick = useProjectStore.getState().currentProject?.novelConfig
  const patch = Object.fromEntries(items.map(item => [item.field, item.inferred])) as Partial<Record<ImportFillField, string | number>>
  const result = await ipc.invokeWithProjectSession(session, 'db:project-core-update', patch as Partial<ProjectCoreData>, projectPath)
  if (!result.success) throw authorError(currentInterfaceLocale(), specificWriteFailure(result) ?? { code: 'PROJECT_CORE_UPDATE_FAILED' })
  const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
  if (core) {
    const keys = new Set<string>(items.map(item => item.field === 'narrativePov' ? 'narrativePOV' : item.field))
    const adopted = Object.entries(configFieldsFromCore(core)).filter(([key]) => keys.has(key)) as [keyof NovelConfig, unknown][]
    const now = useProjectStore.getState().currentProject?.novelConfig
    const editedSinceClick = ([key]: [keyof NovelConfig, unknown]) => JSON.stringify(now?.[key]) !== JSON.stringify(atClick?.[key])
    const publish = (entries: [keyof NovelConfig, unknown][], keep: 'none' | 'current') => {
      if (entries.length > 0) useProjectStore.getState().publishSavedNovelConfig(Object.fromEntries(entries), session, keep)
    }
    publish(adopted.filter(entry => !editedSinceClick(entry)), 'none')
    publish(adopted.filter(editedSinceClick), 'current')
    if (isProjectSessionCurrent(session)) publishAdoptedArchitecture(core, new Set(items.map(item => item.field)), session, runId)
  }
}
