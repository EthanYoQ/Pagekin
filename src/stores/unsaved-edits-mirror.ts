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

interface CachedProjectAnnotations {
  projectId: string
  entries: readonly ChapterAnnotationsSource[]
}

const projectIdByKey = new Map<string, string>()
const claimVersions = new Map<string, number>()
const rosterRevisions = new Map<string, RosterRevisions>()
const annotationsByProject = new Map<string, CachedProjectAnnotations>()
const parsedLedgers = new Map<LedgerKey, { content: string; entries: readonly LedgerEntry[] }>()
const writes = new Map<string, { content: string; done: Promise<boolean> }>()
const pendingReleases = new Map<string, Promise<unknown>>()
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

function setProjectAnnotations(
  projectPath: string,
  projectId: string,
  entries: readonly ChapterAnnotationsSource[],
): void {
  annotationsByProject.delete(projectPath)
  if (entries.length > 0) annotationsByProject.set(projectPath, { projectId, entries })
}

function clearAnnotationsForProjectId(projectId: string): void {
  for (const [key, record] of annotationsByProject.entries()) {
    if (record.projectId === projectId) annotationsByProject.delete(key)
  }
}

function annotationsForProjectId(projectId: string): ChapterAnnotationsSource[] {
  const byDraftId = new Map<number, ChapterAnnotationsSource>()
  const livePath = useChapterEphemeralDraftStore.getState().session?.projectPath
  let liveEntries: readonly ChapterAnnotationsSource[] | undefined
  for (const [key, record] of annotationsByProject.entries()) {
    if (record.projectId !== projectId) continue
    if (livePath && sameProjectPathKey(key, livePath)) {
      liveEntries = record.entries
      continue
    }
    for (const item of record.entries) {
      if (item.annotations.length > 0) byDraftId.set(item.draftId, item)
    }
  }
  if (liveEntries) {
    for (const item of liveEntries) {
      if (item.annotations.length > 0) byDraftId.set(item.draftId, item)
    }
  }
  return [...byDraftId.values()]
}

function rememberSessionAnnotations(): void {
  const { session, byDraft } = useChapterEphemeralDraftStore.getState()
  if (!session) return
  setProjectAnnotations(session.projectPath, session.projectId, extractSessionAnnotations(session, byDraft))
}

function rememberAnnotationsForPath(projectPath: string, projectId: string): void {
  const { session: liveSession, byDraft } = useChapterEphemeralDraftStore.getState()
  if (liveSession && sameProjectPathKey(liveSession.projectPath, projectPath)) {
    setProjectAnnotations(projectPath, projectId, extractSessionAnnotations(liveSession, byDraft))
  }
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

function writeProject(projectId: string, excludingPath?: string): Promise<boolean> {
  const { tabs } = useEditorStore.getState()
  const claimedKeys = projectKeysOf(projectId)
  if (excludingPath !== undefined) claimedKeys.delete(excludingPath)
  const chapterAnnotations = annotationsForProjectId(projectId)
  const allKeys = new Set(claimedKeys)
  for (const item of chapterAnnotations) allKeys.add(item.projectKey)
  const scopedTabs = tabs.filter(tab => tab.projectKey !== undefined && claimedKeys.has(tab.projectKey))
  const scopedLedgers = Object.fromEntries(
    Object.entries(currentLedgers()).map(([key, entries]) => [
      key,
      (entries ?? []).filter(entry => typeof entry.projectKey === 'string' && claimedKeys.has(entry.projectKey)),
    ]),
  )
  const edits = buildUnsavedEdits({
    projectKeys: allKeys,
    tabs: scopedTabs,
    ledgers: scopedLedgers,
    rosterRevisions,
    chapterAnnotations,
  })
  return writeProjectEdits(projectId, edits)
}

function survivingAnnotationsAfterDiscardForProjectId(projectId: string): ChapterAnnotationsSource[] {
  const byDraftId = new Map<number, ChapterAnnotationsSource>()
  const livePath = useChapterEphemeralDraftStore.getState().session?.projectPath
  let liveRecord: [string, CachedProjectAnnotations] | undefined
  const collect = (key: string, record: CachedProjectAnnotations) => {
    const dirtyIds = dirtyChapterDraftIds(key)
    for (const item of record.entries) {
      if (item.annotations.length === 0) continue
      if (dirtyIds.has(item.draftId)) byDraftId.delete(item.draftId)
      else byDraftId.set(item.draftId, item)
    }
  }
  for (const [key, record] of annotationsByProject.entries()) {
    if (record.projectId !== projectId) continue
    if (livePath && sameProjectPathKey(key, livePath)) {
      liveRecord = [key, record]
      continue
    }
    collect(key, record)
  }
  if (liveRecord) collect(liveRecord[0], liveRecord[1])
  return [...byDraftId.values()]
}

export function hasPendingChapterAnnotations(): boolean {
  rememberSessionAnnotations()
  const activeProjectIds = new Set(projectIdByKey.values())
  for (const record of annotationsByProject.values()) {
    if (activeProjectIds.has(record.projectId) && record.entries.some(item => item.annotations.length > 0)) {
      return true
    }
  }
  return false
}

export function hasSurvivingCleanChapterAnnotationsOnDiscard(): boolean {
  rememberSessionAnnotations()
  for (const projectId of new Set(projectIdByKey.values())) {
    if (survivingAnnotationsAfterDiscardForProjectId(projectId).length > 0) return true
  }
  return false
}

export async function flushUnsavedEdits(): Promise<boolean> {
  clearTimeout(nextWrite)
  nextWrite = undefined
  rememberRosterRevisions()
  rememberSessionAnnotations()
  const results = await Promise.all([...new Set(projectIdByKey.values())].map(projectId => writeProject(projectId)))
  return results.every(Boolean)
}

export async function flushUnsavedEditsForDiscardExit(): Promise<boolean> {
  clearTimeout(nextWrite)
  nextWrite = undefined
  rememberSessionAnnotations()
  const projectIds = [...new Set(projectIdByKey.values())]
  if (projectIds.length === 0) return true
  const results = await Promise.all(projectIds.map(projectId => {
    const surviving = survivingAnnotationsAfterDiscardForProjectId(projectId)
    const allKeys = new Set(projectKeysOf(projectId))
    for (const item of surviving) allKeys.add(item.projectKey)
    const edits = buildUnsavedEdits({
      projectKeys: allKeys,
      tabs: [],
      ledgers: {},
      rosterRevisions,
      chapterAnnotations: surviving,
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
        session.projectId,
        cached.entries.filter(item => !dirtyIds.has(item.draftId)),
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
  return [...annotationsByProject.entries()].flatMap(([key, record]) => (
    sameProjectPathKey(key, projectPath) ? record.entries : []
  ))
}

export function getRetainedChapterAnnotationsForReopen(
  session: ProjectSessionContext,
  options?: { excludeDirtyTabs?: boolean },
): UnsavedChapterAnnotations[] {
  const seenDraftIds = new Set<number>()
  const entries: ChapterAnnotationsSource[] = []
  for (const item of retainedAnnotationsForPath(session.projectPath)) {
    if (item.annotations.length === 0 || seenDraftIds.has(item.draftId)) continue
    seenDraftIds.add(item.draftId)
    entries.push(item)
  }
  for (const item of annotationsForProjectId(session.projectId)) {
    if (sameProjectPathKey(item.projectKey, session.projectPath)) continue
    if (item.annotations.length === 0 || seenDraftIds.has(item.draftId)) continue
    seenDraftIds.add(item.draftId)
    entries.push(item)
  }
  const excludeDirty = Boolean(options?.excludeDirtyTabs)
  const sessionDirty = excludeDirty ? dirtyChapterDraftIds(session.projectPath) : null
  const dirtyByKey = new Map<string, Set<number>>()
  const isExcluded = (item: ChapterAnnotationsSource): boolean => {
    if (!excludeDirty) return false
    if (sessionDirty?.has(item.draftId)) return true
    let keyDirty = dirtyByKey.get(item.projectKey)
    if (!keyDirty) {
      keyDirty = dirtyChapterDraftIds(item.projectKey)
      dirtyByKey.set(item.projectKey, keyDirty)
    }
    return keyDirty.has(item.draftId)
  }
  return entries.flatMap(item => {
    if (isExcluded(item)) return []
    return [{
      draftId: item.draftId,
      chapterNumber: item.chapterNumber,
      docText: normalizeLineEndings(item.docText),
      savedContent: item.savedContent,
      annotations: item.annotations.map(annotation => ({ ...annotation })),
    }]
  })
}

function hasOtherClaimedPath(projectId: string, excludingPath: string): boolean {
  for (const [key, id] of projectIdByKey.entries()) {
    if (id === projectId && key !== excludingPath) return true
  }
  return false
}

export function releaseUnsavedEditsProject(session: ProjectSessionContext): Promise<boolean> {
  if (projectIdByKey.get(session.projectPath) !== session.projectId) return Promise.resolve(true)
  const { projectId, projectPath } = session
  const releaseVersion = claimVersions.get(projectPath) ?? 0
  rememberAnnotationsForPath(projectPath, projectId)
  const flushed = writeProject(projectId)
  const releasing = flushed.then(async (ok) => {
    if (!ok) return false
    if ((claimVersions.get(projectPath) ?? 0) !== releaseVersion) return true
    if (projectIdByKey.get(projectPath) !== projectId) return true
    if (hasOtherClaimedPath(projectId, projectPath)) {
      projectIdByKey.delete(projectPath)
      rosterRevisions.delete(projectPath)
      return true
    }
    try {
      await ipc.invoke('unsaved-edits:release', projectId)
      if ((claimVersions.get(projectPath) ?? 0) !== releaseVersion) return true
      if (projectIdByKey.get(projectPath) !== projectId) return true
      projectIdByKey.delete(projectPath)
      rosterRevisions.delete(projectPath)
      if (!hasOtherClaimedPath(projectId, projectPath)) {
        clearAnnotationsForProjectId(projectId)
        writes.delete(projectId)
      }
      return true
    } catch (error) {
      console.error('[UnsavedEdits] 释放作品留存接管失败:', error)
      return false
    }
  }).finally(() => {
    if (pendingReleases.get(projectId) === releasing) pendingReleases.delete(projectId)
  })
  pendingReleases.set(projectId, releasing)
  return releasing
}

export function discardDeletedUnsavedEditsProject(session: ProjectSessionContext): Promise<boolean> {
  const { projectId, projectPath } = session
  useChapterEphemeralDraftStore.getState().clearProjectEphemeralDrafts(session)
  annotationsByProject.delete(projectPath)
  rosterRevisions.delete(projectPath)
  if (projectIdByKey.get(projectPath) !== projectId) return Promise.resolve(true)
  const releaseVersion = claimVersions.get(projectPath) ?? 0
  if (hasOtherClaimedPath(projectId, projectPath)) {
    const discarding = writeProject(projectId, projectPath).then((ok) => {
      if (!ok) return false
      if ((claimVersions.get(projectPath) ?? 0) === releaseVersion && projectIdByKey.get(projectPath) === projectId) {
        projectIdByKey.delete(projectPath)
      }
      return true
    }).finally(() => {
      if (pendingReleases.get(projectId) === discarding) pendingReleases.delete(projectId)
    })
    pendingReleases.set(projectId, discarding)
    return discarding
  }
  clearAnnotationsForProjectId(projectId)
  const discarding = writeProjectEdits(projectId, null).then(async (ok) => {
    if (!ok) return false
    if ((claimVersions.get(projectPath) ?? 0) !== releaseVersion || projectIdByKey.get(projectPath) !== projectId) {
      return true
    }
    if (hasOtherClaimedPath(projectId, projectPath)) {
      projectIdByKey.delete(projectPath)
      return true
    }
    try {
      await ipc.invoke('unsaved-edits:release', projectId)
      if ((claimVersions.get(projectPath) ?? 0) === releaseVersion && projectIdByKey.get(projectPath) === projectId) {
        projectIdByKey.delete(projectPath)
        if (!hasOtherClaimedPath(projectId, projectPath)) writes.delete(projectId)
      }
      return true
    } catch (error) {
      console.error('[UnsavedEdits] 清理已删作品留存接管失败:', error)
      return false
    }
  }).finally(() => {
    if (pendingReleases.get(projectId) === discarding) pendingReleases.delete(projectId)
  })
  pendingReleases.set(projectId, discarding)
  return discarding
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
  claimVersions.set(projectPath, (claimVersions.get(projectPath) ?? 0) + 1)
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
  claimVersions.clear()
  rosterRevisions.clear()
  annotationsByProject.clear()
  parsedLedgers.clear()
  writes.clear()
  pendingReleases.clear()
}
