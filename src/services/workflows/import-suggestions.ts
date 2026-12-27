import type { ProjectSessionContext, NovelConfig } from '../../shared/ipc-channels'
import type { ProjectCoreData } from '../../../electron/repositories/project-core-repository'
import type { CharacterRosterEntry } from '../../shared/character-roster'
import { IMPORT_FILL_FIELDS, isImportFillValueEmpty, type ImportFillField, type ImportFillSuggestion } from '../../shared/import-fill-empty'
import {
  isReferenceIsolatedBlueprintReceipt,
  isReferenceIsolatedEffectReceipt,
  isReferenceIsolatedGlobalFactsReceipt,
  isReferenceIsolatedStyleReceipt,
  type ImportRunEffectReceipt,
  type ReferenceArchiveDetail,
  type ReferenceArchiveLeakCheckSource,
  type ReferenceArchiveSummary,
} from '../../shared/import-run'
import { note } from '../../shared/failure'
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

const SUGGESTION_CONFLICT_NOTE = note(
  '这项设定已被修改，已刷新最新内容，请确认后再试。',
  'This field changed after the preview loaded. Review the refreshed value before copying.',
  'プレビュー取得後にこの設定が変更されました。最新の内容を確認してからコピーしてください。',
)

function normalized(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value
}

function suggestionsOf(effectReceipt: unknown): ImportFillSuggestion[] {
  const receipt = effectReceipt as { mode?: string; suggestions?: ImportFillSuggestion[] } | undefined
  return receipt?.mode === 'fill-empty' && Array.isArray(receipt.suggestions) ? receipt.suggestions : []
}

export type WritingStyleApplyMode = 'replace' | 'append'

export function composeWritingStyleApplication(
  current: string,
  draft: string,
  mode: WritingStyleApplyMode,
): string {
  const nextDraft = draft.trim()
  if (!nextDraft) return current.trim()
  const existing = current.trim()
  if (mode === 'append' && existing) {
    return `${existing}\n\n${nextDraft}`
  }
  return nextDraft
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
  leakCheckSource?: ReferenceArchiveLeakCheckSource
}

export type ImportRunSuggestionsOutcome =
  | { kind: 'fill-empty'; suggestions: ImportFillSuggestion[] }
  | { kind: 'reference-isolated'; archive: ReferenceIsolatedArchive }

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
    if (receipt.state !== 'committed' || !isReferenceIsolatedEffectReceipt(receipt.effectReceipt)) continue
    const data = receipt.effectReceipt
    if (receipt.kind === 'project-writing-style' && isReferenceIsolatedStyleReceipt(data)) {
      addField('writingStyle', data.writingStyle)
    } else if (receipt.kind === 'project-global-facts' && isReferenceIsolatedGlobalFactsReceipt(data)) {
      for (const field of IMPORT_FILL_FIELDS) {
        if (field === 'writingStyle' || field === 'totalChapters') continue
        addField(field, data.core[field])
      }
      characters.push(...data.characterEntries)
    } else if (receipt.kind === 'chapter-blueprint-range' && isReferenceIsolatedBlueprintReceipt(data)) {
      for (const item of data.blueprints) {
        blueprints.push({
          chapterNumber: item.chapterNumber,
          title: item.title,
          keyEvents: item.keyEvents,
        })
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
  const hasIsolated = committed.some(receipt => isReferenceIsolatedEffectReceipt(receipt.effectReceipt))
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
  if (!allReceipts.some(receipt => receipt.state === 'committed' && isReferenceIsolatedEffectReceipt(receipt.effectReceipt))) {
    return { kind: 'fill-empty', suggestions: [] }
  }
  const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
  const archive = extractIsolatedArchive(allReceipts, core)
  let leakCheckSource: ReferenceArchiveLeakCheckSource | undefined
  try {
    const detail = await ipc.invokeWithProjectSession(
      session, 'db:import-run-get-reference-archive', runId, projectPath,
    )
    if (detail?.leakCheckSource) leakCheckSource = detail.leakCheckSource
  } catch {
    leakCheckSource = undefined
  }
  if (!leakCheckSource && archive.characters.length > 0) {
    leakCheckSource = {
      sourceTitle: '',
      sourceFileNames: [],
      chapterTitles: archive.blueprints.map(item => item.title).filter(Boolean),
      sampleTexts: [],
      characterNames: archive.characters.map(item => item.name).filter(Boolean),
    }
  }
  return {
    kind: 'reference-isolated',
    archive: leakCheckSource ? { ...archive, leakCheckSource } : archive,
  }
}

export async function listReferenceArchives(
  session: ProjectSessionContext,
  projectPath: string,
): Promise<ReferenceArchiveSummary[]> {
  return ipc.invokeWithProjectSession(
    session,
    'db:import-run-list-reference-archives',
    projectPath,
  )
}

export interface LoadedReferenceArchive {
  detail: ReferenceArchiveDetail
  fields: ImportFillSuggestion[]
}

export async function loadReferenceArchive(
  runId: string,
  session: ProjectSessionContext,
  projectPath: string,
): Promise<LoadedReferenceArchive | null> {
  const [detail, core] = await Promise.all([
    ipc.invokeWithProjectSession(session, 'db:import-run-get-reference-archive', runId, projectPath),
    ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath),
  ])
  if (!detail) return null
  const fields: ImportFillSuggestion[] = []
  const pushField = (field: ImportFillField, value: unknown) => {
    if (isImportFillValueEmpty(field, value)) return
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
  if (detail.writingStyle.trim()) pushField('writingStyle', detail.writingStyle)
  for (const field of IMPORT_FILL_FIELDS) {
    if (field === 'writingStyle' || field === 'totalChapters') continue
    pushField(field, detail.core[field])
  }
  return { detail, fields }
}

export async function deleteReferenceArchive(
  runId: string,
  session: ProjectSessionContext,
  projectPath: string,
): Promise<boolean> {
  const result = await ipc.invokeWithProjectSession(
    session,
    'db:import-run-delete-reference-archive',
    runId,
    projectPath,
  )
  if (!result.success) {
    throw authorError(currentInterfaceLocale(), specificWriteFailure(result) ?? { code: 'IMPORT_RUN_CHECK_FAILED' })
  }
  return result.deleted === true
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
const ARCH_FIELD_SET: ReadonlySet<string> = new Set(ARCH_FIELDS)

function novelConfigKeyForField(field: ImportFillField): keyof NovelConfig | null {
  if (ARCH_FIELD_SET.has(field)) return null
  if (field === 'narrativePov') return 'narrativePOV'
  return field as keyof NovelConfig
}

function assertNoUnsavedEditsForSuggestions(
  items: readonly ImportFillSuggestion[],
  session: ProjectSessionContext,
): void {
  if (!isProjectSessionCurrent(session)) return
  const currentConfig = useProjectStore.getState().currentProject?.novelConfig
  const editorTabs = useEditorStore.getState().tabs
  for (const item of items) {
    const configKey = novelConfigKeyForField(item.field)
    if (configKey && currentConfig && configKey in currentConfig) {
      const storeValue = currentConfig[configKey]
      if (storeValue !== undefined && normalized(storeValue) !== normalized(item.current)) {
        throw authorError(currentInterfaceLocale(), { code: 'PROJECT_CORE_CONFLICT', note: SUGGESTION_CONFLICT_NOTE })
      }
    }
    if (ARCH_FIELD_SET.has(item.field)) {
      const tabId = createProjectArchTabId(session.projectPath, `ai-novel://core/${item.field}`)
      const tab = editorTabs.find(candidate => candidate.id === tabId)
      if (tab && (tab.dirty || normalized(tab.content) !== normalized(item.current))) {
        throw authorError(currentInterfaceLocale(), { code: 'PROJECT_CORE_CONFLICT', note: SUGGESTION_CONFLICT_NOTE })
      }
    }
  }
}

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
  options?: { rejectUnsavedEdits?: boolean; onCommitted?: () => void },
): Promise<void> {
  if (options?.rejectUnsavedEdits) {
    assertNoUnsavedEditsForSuggestions(items, session)
  }
  const atClick = useProjectStore.getState().currentProject?.novelConfig
  const patch = Object.fromEntries(items.map(item => [item.field, item.inferred])) as Partial<Record<ImportFillField, string | number>>
  const expected = Object.fromEntries(items.map(item => [item.field, item.current])) as Partial<Record<ImportFillField, string | number>>
  const result = await ipc.invokeWithProjectSession(
    session,
    'db:project-core-update',
    patch as Partial<ProjectCoreData>,
    projectPath,
    expected as Partial<ProjectCoreData>,
  )
  if (!result.success) {
    if (result.failure?.code === 'PROJECT_CORE_CONFLICT') {
      throw authorError(currentInterfaceLocale(), { code: 'PROJECT_CORE_CONFLICT', note: SUGGESTION_CONFLICT_NOTE })
    }
    throw authorError(currentInterfaceLocale(), specificWriteFailure(result) ?? { code: 'PROJECT_CORE_UPDATE_FAILED' })
  }
  if (isProjectSessionCurrent(session)) options?.onCommitted?.()
  const publishCommittedConfig = (source: Partial<NovelConfig>) => {
    const keys = new Set<string>(items.map(item => item.field === 'narrativePov' ? 'narrativePOV' : item.field))
    const adopted = Object.entries(source).filter(([key]) => keys.has(key)) as [keyof NovelConfig, unknown][]
    const now = useProjectStore.getState().currentProject?.novelConfig
    const editedSinceClick = ([key]: [keyof NovelConfig, unknown]) => JSON.stringify(now?.[key]) !== JSON.stringify(atClick?.[key])
    const publish = (entries: [keyof NovelConfig, unknown][], keep: 'none' | 'current') => {
      if (entries.length > 0) useProjectStore.getState().publishSavedNovelConfig(Object.fromEntries(entries), session, keep)
    }
    publish(adopted.filter(entry => !editedSinceClick(entry)), 'none')
    publish(adopted.filter(editedSinceClick), 'current')
  }
  const committedPatchConfig: Partial<NovelConfig> = {}
  for (const item of items) {
    const configKey = novelConfigKeyForField(item.field)
    if (configKey) (committedPatchConfig as Record<string, unknown>)[configKey] = item.inferred
  }
  let core: ProjectCoreData | null
  try {
    core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
  } catch (caught) {
    if (isProjectSessionCurrent(session)) publishCommittedConfig(committedPatchConfig)
    throw caught
  }
  if (core) {
    publishCommittedConfig(configFieldsFromCore(core))
    if (isProjectSessionCurrent(session)) publishAdoptedArchitecture(core, new Set(items.map(item => item.field)), session, runId)
  } else if (isProjectSessionCurrent(session)) {
    publishCommittedConfig(committedPatchConfig)
  }
}
