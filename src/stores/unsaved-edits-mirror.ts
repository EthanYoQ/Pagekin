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

const claimedPaths = new Map<string, string>()
const projectVersions = new Map<string, number>()
const rosterRevisions = new Map<string, RosterRevisions>()
const annotationsByProjectId = new Map<string, readonly ChapterAnnotationsSource[]>()
const unsettledReleaseIds = new Set<string>()
const unsettledDeleteIds = new Set<string>()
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
    const tabDocText = tab?.content !== undefined ? normalizeLineEndings(tab.content) : undefined
    const docText = slot.annotationDocText ?? tabDocText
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
  projectId: string,
  entries: readonly ChapterAnnotationsSource[],
): void {
  if (entries.length > 0) annotationsByProjectId.set(projectId, entries)
  else annotationsByProjectId.delete(projectId)
}

function rememberSessionAnnotations(): void {
  const { session, byDraft } = useChapterEphemeralDraftStore.getState()
  if (!session || unsettledDeleteIds.has(session.projectId)) return
  if (claimedPaths.get(session.projectPath) !== session.projectId) return
  setProjectAnnotations(session.projectId, extractSessionAnnotations(session, byDraft))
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

function hasClaimedPathForProjectId(projectId: string): boolean {
  for (const id of claimedPaths.values()) {
    if (id === projectId) return true
  }
  return false
}

function projectKeysOf(projectId: string): Set<string> {
  return new Set([...claimedPaths].filter(([, id]) => id === projectId).map(([key]) => key))
}

function activeAnnotationProjectIds(): Set<string> {
  return new Set([...claimedPaths.values(), ...unsettledReleaseIds])
}

function allTrackedProjectIds(): string[] {
  return [...new Set([...claimedPaths.values(), ...unsettledReleaseIds, ...unsettledDeleteIds])]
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
  const claimedKeys = projectKeysOf(projectId)
  const chapterAnnotations = [...(annotationsByProjectId.get(projectId) ?? [])]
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

function dirtyDraftIdsForProjectId(projectId: string, extraPaths: Iterable<string> = []): Set<number> {
  const paths = new Set<string>(extraPaths)
  for (const [key, id] of claimedPaths.entries()) {
    if (id === projectId) paths.add(key)
  }
  const result = new Set<number>()
  for (const projectPath of paths) {
    for (const draftId of dirtyChapterDraftIds(projectPath)) result.add(draftId)
  }
  return result
}

function survivingAnnotationsAfterDiscardForProjectId(projectId: string): ChapterAnnotationsSource[] {
  const entries = annotationsByProjectId.get(projectId)
  if (!entries || entries.length === 0) return []
  const dirtyIds = dirtyDraftIdsForProjectId(projectId, entries.map(item => item.projectKey))
  return entries.filter(item => item.annotations.length > 0 && !dirtyIds.has(item.draftId))
}

async function finishUnsettledRelease(projectId: string, version: number): Promise<boolean> {
  try {
    await ipc.invoke('unsaved-edits:release', projectId)
    if (
      (projectVersions.get(projectId) ?? 0) === version
      && !hasClaimedPathForProjectId(projectId)
      && !unsettledDeleteIds.has(projectId)
    ) {
      unsettledReleaseIds.delete(projectId)
      annotationsByProjectId.delete(projectId)
      writes.delete(projectId)
    }
    return true
  } catch (error) {
    console.error('[UnsavedEdits] 释放作品留存接管失败:', error)
    return false
  }
}

async function finishUnsettledDelete(projectId: string, version: number): Promise<boolean> {
  try {
    await ipc.invoke('unsaved-edits:release', projectId)
    if (
      (projectVersions.get(projectId) ?? 0) === version
      && !hasClaimedPathForProjectId(projectId)
    ) {
      unsettledDeleteIds.delete(projectId)
      writes.delete(projectId)
    }
    return true
  } catch (error) {
    console.error('[UnsavedEdits] 清理已删作品留存接管失败:', error)
    return false
  }
}

async function flushProjectForNormalMode(projectId: string): Promise<boolean> {
  if (unsettledDeleteIds.has(projectId) && !hasClaimedPathForProjectId(projectId)) {
    const version = projectVersions.get(projectId) ?? 0
    const ok = await writeProjectEdits(projectId, null)
    if (!ok) return false
    if ((projectVersions.get(projectId) ?? 0) !== version || hasClaimedPathForProjectId(projectId)) {
      unsettledDeleteIds.delete(projectId)
      return true
    }
    return finishUnsettledDelete(projectId, version)
  }
  const retryRelease = unsettledReleaseIds.has(projectId) && !hasClaimedPathForProjectId(projectId)
  const version = projectVersions.get(projectId) ?? 0
  const ok = await writeProject(projectId)
  if (!ok) return false
  if (
    retryRelease
    && unsettledReleaseIds.has(projectId)
    && !hasClaimedPathForProjectId(projectId)
    && !unsettledDeleteIds.has(projectId)
    && (projectVersions.get(projectId) ?? 0) === version
  ) {
    return finishUnsettledRelease(projectId, version)
  }
  return true
}

async function flushProjectForDiscardMode(projectId: string): Promise<boolean> {
  if (unsettledDeleteIds.has(projectId) && !hasClaimedPathForProjectId(projectId)) {
    const version = projectVersions.get(projectId) ?? 0
    const ok = await writeProjectEdits(projectId, null)
    if (!ok) return false
    if ((projectVersions.get(projectId) ?? 0) !== version || hasClaimedPathForProjectId(projectId)) {
      unsettledDeleteIds.delete(projectId)
      return true
    }
    return finishUnsettledDelete(projectId, version)
  }
  const retryRelease = unsettledReleaseIds.has(projectId) && !hasClaimedPathForProjectId(projectId)
  const version = projectVersions.get(projectId) ?? 0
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
  const ok = await writeProjectEdits(projectId, edits)
  if (!ok) return false
  if (
    retryRelease
    && unsettledReleaseIds.has(projectId)
    && !hasClaimedPathForProjectId(projectId)
    && !unsettledDeleteIds.has(projectId)
    && (projectVersions.get(projectId) ?? 0) === version
  ) {
    return finishUnsettledRelease(projectId, version)
  }
  return true
}

export function hasPendingChapterAnnotations(): boolean {
  rememberSessionAnnotations()
  for (const projectId of activeAnnotationProjectIds()) {
    const entries = annotationsByProjectId.get(projectId)
    if (entries?.some(item => item.annotations.length > 0)) return true
  }
  return false
}

export function hasSurvivingCleanChapterAnnotationsOnDiscard(): boolean {
  rememberSessionAnnotations()
  for (const projectId of activeAnnotationProjectIds()) {
    if (survivingAnnotationsAfterDiscardForProjectId(projectId).length > 0) return true
  }
  return false
}

export async function flushUnsavedEdits(): Promise<boolean> {
  clearTimeout(nextWrite)
  nextWrite = undefined
  rememberRosterRevisions()
  rememberSessionAnnotations()
  const results = await Promise.all(allTrackedProjectIds().map(flushProjectForNormalMode))
  return results.every(Boolean)
}

export async function flushUnsavedEditsForDiscardExit(): Promise<boolean> {
  clearTimeout(nextWrite)
  nextWrite = undefined
  rememberSessionAnnotations()
  const projectIds = allTrackedProjectIds()
  if (projectIds.length === 0) return true
  const results = await Promise.all(projectIds.map(flushProjectForDiscardMode))
  return results.every(Boolean)
}

export function prepareProjectUnloadAnnotations(session: ProjectSessionContext, discardDirty: boolean): void {
  if (discardDirty) {
    const ephemeral = useChapterEphemeralDraftStore.getState()
    const dirtyIds = dirtyChapterDraftIds(session.projectPath)
    for (const draftId of dirtyIds) {
      ephemeral.clearDraftInlineAnnotations(session, draftId)
    }
    const cached = annotationsByProjectId.get(session.projectId)
    if (cached) {
      setProjectAnnotations(
        session.projectId,
        cached.filter(item => !dirtyIds.has(item.draftId)),
      )
    }
  }
  rememberSessionAnnotations()
}

export function getRetainedChapterAnnotationsForReopen(
  session: ProjectSessionContext,
  options?: { excludeDirtyTabs?: boolean },
): UnsavedChapterAnnotations[] {
  const { session: liveSession, byDraft } = useChapterEphemeralDraftStore.getState()
  const entries = liveSession && sameProjectPathKey(liveSession.projectPath, session.projectPath)
    ? extractSessionAnnotations(liveSession, byDraft)
    : (annotationsByProjectId.get(session.projectId) ?? [])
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
    if (item.annotations.length === 0 || isExcluded(item)) return []
    return [{
      draftId: item.draftId,
      chapterNumber: item.chapterNumber,
      docText: normalizeLineEndings(item.docText),
      savedContent: item.savedContent,
      annotations: item.annotations.map(annotation => ({ ...annotation })),
    }]
  })
}

export function releaseUnsavedEditsProject(session: ProjectSessionContext): Promise<boolean> {
  const { projectId, projectPath } = session
  if (claimedPaths.get(projectPath) !== projectId) return Promise.resolve(true)
  const { session: liveSession, byDraft } = useChapterEphemeralDraftStore.getState()
  if (liveSession && sameProjectPathKey(liveSession.projectPath, projectPath)) {
    setProjectAnnotations(projectId, extractSessionAnnotations(liveSession, byDraft))
  }
  claimedPaths.delete(projectPath)
  rosterRevisions.delete(projectPath)
  if (hasClaimedPathForProjectId(projectId)) {
    const releasing = writeProject(projectId).finally(() => {
      if (pendingReleases.get(projectId) === releasing) pendingReleases.delete(projectId)
    })
    pendingReleases.set(projectId, releasing)
    return releasing
  }
  const version = (projectVersions.get(projectId) ?? 0) + 1
  projectVersions.set(projectId, version)
  unsettledReleaseIds.add(projectId)
  const releasing = writeProject(projectId).then(async (ok) => {
    if (!ok) return false
    if ((projectVersions.get(projectId) ?? 0) !== version || hasClaimedPathForProjectId(projectId)) {
      unsettledReleaseIds.delete(projectId)
      return true
    }
    if (unsettledDeleteIds.has(projectId)) {
      unsettledReleaseIds.delete(projectId)
      return true
    }
    return finishUnsettledRelease(projectId, version)
  }).finally(() => {
    if (pendingReleases.get(projectId) === releasing) pendingReleases.delete(projectId)
  })
  pendingReleases.set(projectId, releasing)
  return releasing
}

export function discardDeletedUnsavedEditsProject(session: ProjectSessionContext): Promise<boolean> {
  const { projectId, projectPath } = session
  const wasClaimedPath = claimedPaths.get(projectPath) === projectId
  const wasUnsettled = unsettledReleaseIds.has(projectId) || unsettledDeleteIds.has(projectId)
  useChapterEphemeralDraftStore.getState().clearProjectEphemeralDrafts(session)
  claimedPaths.delete(projectPath)
  rosterRevisions.delete(projectPath)
  if (!wasClaimedPath && !wasUnsettled) return Promise.resolve(true)
  if (hasClaimedPathForProjectId(projectId)) {
    const existing = annotationsByProjectId.get(projectId)
    if (existing) {
      setProjectAnnotations(
        projectId,
        existing.filter(item => !sameProjectPathKey(item.projectKey, projectPath)),
      )
    }
    const discarding = writeProject(projectId).finally(() => {
      if (pendingReleases.get(projectId) === discarding) pendingReleases.delete(projectId)
    })
    pendingReleases.set(projectId, discarding)
    return discarding
  }
  const version = (projectVersions.get(projectId) ?? 0) + 1
  projectVersions.set(projectId, version)
  annotationsByProjectId.delete(projectId)
  unsettledReleaseIds.delete(projectId)
  unsettledDeleteIds.add(projectId)
  const discarding = writeProjectEdits(projectId, null).then(async (ok) => {
    if (!ok) return false
    if ((projectVersions.get(projectId) ?? 0) !== version || hasClaimedPathForProjectId(projectId)) {
      unsettledDeleteIds.delete(projectId)
      return true
    }
    return finishUnsettledDelete(projectId, version)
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
  projectVersions.set(projectId, (projectVersions.get(projectId) ?? 0) + 1)
  claimedPaths.set(projectPath, projectId)
  unsettledReleaseIds.delete(projectId)
  unsettledDeleteIds.delete(projectId)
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
          for (const claimedProjectId of new Set(claimedPaths.values())) {
            void writeProject(claimedProjectId)
          }
        }
        return
      }
      if (!current.session || claimedPaths.get(current.session.projectPath) !== current.session.projectId) return
      if (!annotationsChanged(current.byDraft, previous.byDraft)) return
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
  claimedPaths.clear()
  projectVersions.clear()
  rosterRevisions.clear()
  annotationsByProjectId.clear()
  unsettledReleaseIds.clear()
  unsettledDeleteIds.clear()
  parsedLedgers.clear()
  writes.clear()
  pendingReleases.clear()
}
