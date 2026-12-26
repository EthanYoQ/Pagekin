import { ipc } from '../services/ipc-client'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import { sameProjectPathKey, sameProjectSessionContext } from '../shared/project-session-context'
import {
  buildUnsavedEdits,
  LEDGER_KEYS,
  ledgerEntries,
  normalizeLineEndings,
  type ChapterAnnotationsSource,
  type LedgerEntry,
  type LedgerKey,
  type RosterRevisions,
  type UnsavedChapterAnnotations,
  type UnsavedEdits,
} from '../shared/unsaved-edits'
import {
  draftIdOfChapterTab,
  findChapterDraftTab,
  useChapterEphemeralDraftStore,
  type DraftEphemeralSlot,
} from './chapter-ephemeral-draft-store'
import { useCharacterStore } from './character-store'
import { useEditorStore } from './editor-store'

const WRITE_INTERVAL_MS = 3_000

type EditorContents = Pick<ReturnType<typeof useEditorStore.getState>, 'tabs' | 'draftLedgers'>
type EphemeralContents = Pick<ReturnType<typeof useChapterEphemeralDraftStore.getState>, 'session' | 'byDraft'>

const projectIdByKey = new Map<string, string>()
const rosterRevisions = new Map<string, RosterRevisions>()
const annotationsByProject = new Map<string, readonly ChapterAnnotationsSource[]>()
const parsedLedgers = new Map<LedgerKey, { content: string; entries: readonly LedgerEntry[] }>()
const writes = new Map<string, { content: string; done: Promise<boolean> }>()
const pendingReleases = new Map<string, Promise<void>>()
let nextWrite: ReturnType<typeof setTimeout> | undefined
let unsubscribe: (() => void) | undefined

function rememberRosterRevisions(): void {
  const { dataProjectKey, rosterRevision, identityRevision } = useCharacterStore.getState()
  if (dataProjectKey && rosterRevision !== null) rosterRevisions.set(dataProjectKey, { rosterRevision, identityRevision })
}

function extractSessionAnnotations(
  session: ProjectSessionContext,
  byDraft: Readonly<Record<number, DraftEphemeralSlot>>,
): ChapterAnnotationsSource[] {
  const { tabs } = useEditorStore.getState()
  const result: ChapterAnnotationsSource[] = []
  for (const [rawDraftId, slot] of Object.entries(byDraft)) {
    const draftId = Number(rawDraftId)
    if (!Number.isSafeInteger(draftId) || draftId <= 0 || !slot.annotations?.length) continue
    const tab = findChapterDraftTab(tabs, session.projectPath, draftId)
    const docText = slot.annotationDocText ?? (tab?.content !== undefined ? normalizeLineEndings(tab.content) : undefined)
    if (docText === undefined) continue
    const savedContent = tab?.savedContent ?? slot.annotationSavedContent ?? docText
    result.push({
      projectKey: session.projectPath,
      draftId,
      chapterNumber: slot.chapterNumber,
      docText,
      savedContent,
      annotations: slot.annotations.map(annotation => ({ ...annotation })),
    })
  }
  return result
}

function setProjectAnnotations(projectPath: string, entries: readonly ChapterAnnotationsSource[]): void {
  if (entries.length > 0) annotationsByProject.set(projectPath, entries)
  else annotationsByProject.delete(projectPath)
}

function rememberSessionAnnotations(): void {
  const { session, byDraft } = useChapterEphemeralDraftStore.getState()
  if (!session) return
  setProjectAnnotations(session.projectPath, extractSessionAnnotations(session, byDraft))
}

function dirtyChapterDraftIds(projectPath?: string): Set<number> {
  const result = new Set<number>()
  for (const tab of useEditorStore.getState().tabs) {
    if (!tab.dirty) continue
    if (projectPath !== undefined && tab.projectKey !== undefined && !sameProjectPathKey(tab.projectKey, projectPath)) {
      continue
    }
    const draftId = draftIdOfChapterTab(tab)
    if (draftId !== null) result.add(draftId)
  }
  return result
}

function currentLedgers(): Partial<Record<LedgerKey, readonly LedgerEntry[]>> {
  const { draftLedgers } = useEditorStore.getState()
  return Object.fromEntries(LEDGER_KEYS.flatMap(key => {
    const content = draftLedgers[key]
    if (!content) return []
    const parsed = parsedLedgers.get(key)
    if (parsed?.content === content) return [[key, parsed.entries]]
    const entries = ledgerEntries(key, content)
    parsedLedgers.set(key, { content, entries })
    return [[key, entries]]
  }))
}

function projectKeysOf(projectId: string): Set<string> {
  return new Set([...projectIdByKey].filter(([, id]) => id === projectId).map(([key]) => key))
}

function writeProjectEdits(projectId: string, edits: UnsavedEdits | null): Promise<boolean> {
  const content = JSON.stringify(edits)
  const latest = writes.get(projectId)
  if (latest?.content === content) return latest.done
  const write = { content, done: Promise.resolve(true) }
  write.done = ipc.invoke('unsaved-edits:write', projectId, edits).then(({ success }) => {
    if (!success && writes.get(projectId) === write) writes.delete(projectId)
    return success
  }).catch(error => {
    if (writes.get(projectId) === write) writes.delete(projectId)
    console.error('[UnsavedEdits] 未保存内容没有写进本机留存:', error)
    return false
  })
  writes.set(projectId, write)
  return write.done
}

function writeProject(projectId: string): Promise<boolean> {
  const { tabs } = useEditorStore.getState()
  const projectKeys = projectKeysOf(projectId)
  const chapterAnnotations = [...annotationsByProject.entries()].flatMap(([key, items]) => (
    projectKeys.has(key) ? items : []
  ))
  const edits = buildUnsavedEdits({
    projectKeys,
    tabs,
    ledgers: currentLedgers(),
    rosterRevisions,
    chapterAnnotations,
  })
  return writeProjectEdits(projectId, edits)
}

function survivingAnnotationsAfterDiscardForKeys(projectKeys: ReadonlySet<string>): ChapterAnnotationsSource[] {
  const result: ChapterAnnotationsSource[] = []
  for (const [key, items] of annotationsByProject.entries()) {
    if (!projectKeys.has(key)) continue
    const dirtyIds = dirtyChapterDraftIds(key)
    for (const item of items) {
      if (!dirtyIds.has(item.draftId) && item.annotations.length > 0) result.push(item)
    }
  }
  return result
}

export function hasPendingChapterAnnotations(): boolean {
  rememberSessionAnnotations()
  for (const [key, items] of annotationsByProject.entries()) {
    if (projectIdByKey.has(key) && items.some(item => item.annotations.length > 0)) return true
  }
  return false
}

export function hasSurvivingCleanChapterAnnotationsOnDiscard(): boolean {
  rememberSessionAnnotations()
  for (const projectId of new Set(projectIdByKey.values())) {
    if (survivingAnnotationsAfterDiscardForKeys(projectKeysOf(projectId)).length > 0) return true
  }
  return false
}

export async function flushUnsavedEdits(): Promise<boolean> {
  clearTimeout(nextWrite)
  nextWrite = undefined
  rememberRosterRevisions()
  rememberSessionAnnotations()
  const results = await Promise.all([...new Set(projectIdByKey.values())].map(writeProject))
  return results.every(Boolean)
}

export async function flushUnsavedEditsForDiscardExit(): Promise<boolean> {
  clearTimeout(nextWrite)
  nextWrite = undefined
  rememberSessionAnnotations()
  const projectIds = [...new Set(projectIdByKey.values())]
  if (projectIds.length === 0) return true
  const results = await Promise.all(projectIds.map(projectId => {
    const projectKeys = projectKeysOf(projectId)
    const edits = buildUnsavedEdits({
      projectKeys,
      tabs: [],
      ledgers: {},
      rosterRevisions,
      chapterAnnotations: survivingAnnotationsAfterDiscardForKeys(projectKeys),
    })
    return writeProjectEdits(projectId, edits)
  }))
  return results.every(Boolean)
}

export function prepareProjectUnloadAnnotations(session: ProjectSessionContext, discardDirty: boolean): void {
  if (discardDirty) {
    const ephemeral = useChapterEphemeralDraftStore.getState()
    const dirtyIds = dirtyChapterDraftIds(session.projectPath)
    for (const draftId of dirtyIds) {
      ephemeral.clearDraftInlineAnnotations(session, draftId)
    }
    const cached = annotationsByProject.get(session.projectPath)
    if (cached) {
      setProjectAnnotations(
        session.projectPath,
        cached.filter(item => !dirtyIds.has(item.draftId)),
      )
    }
  }
  rememberSessionAnnotations()
}

function retainedAnnotationsForPath(projectPath: string): readonly ChapterAnnotationsSource[] {
  const { session: liveSession, byDraft } = useChapterEphemeralDraftStore.getState()
  if (liveSession && sameProjectPathKey(liveSession.projectPath, projectPath)) {
    return extractSessionAnnotations(liveSession, byDraft)
  }
  return [...annotationsByProject.entries()].flatMap(([key, items]) => (
    sameProjectPathKey(key, projectPath) ? items : []
  ))
}

export function getRetainedChapterAnnotationsForReopen(
  session: ProjectSessionContext,
  options?: { excludeDirtyTabs?: boolean },
): UnsavedChapterAnnotations[] {
  const entries = retainedAnnotationsForPath(session.projectPath)
  const excluded = options?.excludeDirtyTabs ? dirtyChapterDraftIds(session.projectPath) : null
  return entries.flatMap(item => {
    if (excluded?.has(item.draftId) || item.annotations.length === 0) return []
    return [{
      draftId: item.draftId,
      chapterNumber: item.chapterNumber,
      docText: normalizeLineEndings(item.docText),
      savedContent: item.savedContent,
      annotations: item.annotations.map(annotation => ({ ...annotation })),
    }]
  })
}

export function releaseUnsavedEditsProject(session: ProjectSessionContext): Promise<void> {
  if (!projectIdByKey.has(session.projectPath)) return Promise.resolve()
  const { projectId, projectPath } = session
  const flushed = writeProject(projectId)
  projectIdByKey.delete(projectPath)
  rosterRevisions.delete(projectPath)
  const stillClaimed = [...projectIdByKey.values()].includes(projectId)
  if (stillClaimed) {
    annotationsByProject.delete(projectPath)
    return flushed.then(() => undefined)
  }
  const releasing = flushed.then(async (ok) => {
    if (!ok) return
    try {
      await ipc.invoke('unsaved-edits:release', projectId)
      annotationsByProject.delete(projectPath)
      writes.delete(projectId)
    } catch (error) {
      console.error('[UnsavedEdits] 释放作品留存接管失败:', error)
    }
  }).finally(() => {
    if (pendingReleases.get(projectId) === releasing) pendingReleases.delete(projectId)
  })
  pendingReleases.set(projectId, releasing)
  return releasing
}

export async function waitForPendingUnsavedEditsRelease(projectId: string): Promise<void> {
  await pendingReleases.get(projectId)
}

function ledgerItems(content: string): number {
  return content.split('"projectKey":').length - 1
}

function savedOrDiscarded(current: EditorContents, previous: EditorContents): boolean {
  return previous.tabs.some(tab => {
    if (!tab.dirty) return false
    const now = current.tabs.find(candidate => candidate.id === tab.id)
    return !now?.dirty || now.savedContent !== tab.savedContent
  }) || Object.entries(previous.draftLedgers).some(([key, content]) => {
    const now = current.draftLedgers[key] ?? ''
    return now.length < content.length && ledgerItems(now) < ledgerItems(content)
  })
}

function annotationsChanged(
  current: Readonly<Record<number, DraftEphemeralSlot>>,
  previous: Readonly<Record<number, DraftEphemeralSlot>>,
): boolean {
  const ids = new Set([...Object.keys(current), ...Object.keys(previous)])
  for (const id of ids) {
    const draftId = Number(id)
    const now = current[draftId]
    const prev = previous[draftId]
    if (
      now?.annotations !== prev?.annotations
      || now?.annotationDocText !== prev?.annotationDocText
      || now?.annotationSavedContent !== prev?.annotationSavedContent
    ) {
      return true
    }
  }
  return false
}

function annotationsReduced(
  current: Readonly<Record<number, DraftEphemeralSlot>>,
  previous: Readonly<Record<number, DraftEphemeralSlot>>,
): boolean {
  return Object.entries(previous).some(([rawId, prev]) => {
    const prevCount = prev.annotations?.length ?? 0
    if (prevCount === 0) return false
    const nowCount = current[Number(rawId)]?.annotations?.length ?? 0
    return nowCount < prevCount
  })
}

export function claimUnsavedEdits({ projectPath, projectId }: ProjectSessionContext, restoredRevisions?: RosterRevisions): void {
  projectIdByKey.set(projectPath, projectId)
  if (restoredRevisions) rosterRevisions.set(projectPath, restoredRevisions)
  if (!unsubscribe) {
    const unsubEditor = useEditorStore.subscribe((current, previous) => {
      if (current.tabs === previous.tabs && current.draftLedgers === previous.draftLedgers) return
      rememberRosterRevisions()
      rememberSessionAnnotations()
      if (savedOrDiscarded(current, previous)) void flushUnsavedEdits()
      else nextWrite ??= setTimeout(() => void flushUnsavedEdits(), WRITE_INTERVAL_MS)
    })
    const unsubEphemeral = useChapterEphemeralDraftStore.subscribe((current: EphemeralContents, previous: EphemeralContents) => {
      if (!sameProjectSessionContext(current.session, previous.session)) {
        if (nextWrite !== undefined) {
          clearTimeout(nextWrite)
          nextWrite = undefined
          rememberRosterRevisions()
          for (const claimedProjectId of new Set(projectIdByKey.values())) {
            void writeProject(claimedProjectId)
          }
        }
        return
      }
      if (!current.session || !annotationsChanged(current.byDraft, previous.byDraft)) return
      rememberSessionAnnotations()
      if (annotationsReduced(current.byDraft, previous.byDraft)) void flushUnsavedEdits()
      else nextWrite ??= setTimeout(() => void flushUnsavedEdits(), WRITE_INTERVAL_MS)
    })
    unsubscribe = () => {
      unsubEditor()
      unsubEphemeral()
    }
  }
  void flushUnsavedEdits()
}

export function stopUnsavedEditsMirror(): void {
  unsubscribe?.()
  unsubscribe = undefined
  clearTimeout(nextWrite)
  nextWrite = undefined
  projectIdByKey.clear()
  rosterRevisions.clear()
  annotationsByProject.clear()
  parsedLedgers.clear()
  writes.clear()
  pendingReleases.clear()
}
