import { ipc } from '../services/ipc-client'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import { sameProjectPathKey, sameProjectSessionContext } from '../shared/project-session-context'
import {
  buildUnsavedEdits,
  LEDGER_KEYS,
  ledgerEntries,
  type ChapterAnnotationsSource,
  type LedgerEntry,
  type LedgerKey,
  type RosterRevisions,
} from '../shared/unsaved-edits'
import {
  normalizeEditorDocText,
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
const writes = new Map<string, { content: string; done: Promise<void> }>()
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
    const uri = `ai-novel://draft/${draftId}`
    const tab = tabs.find(candidate => (
      candidate.projectKey !== undefined
      && sameProjectPathKey(candidate.projectKey, session.projectPath)
      && (candidate.draftId === draftId || candidate.filePath === uri)
    ))
    const docText = slot.annotationDocText ?? (tab?.content !== undefined ? normalizeEditorDocText(tab.content) : undefined)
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

function rememberSessionAnnotations(): void {
  const { session, byDraft } = useChapterEphemeralDraftStore.getState()
  if (!session) return
  const entries = extractSessionAnnotations(session, byDraft)
  if (entries.length > 0) annotationsByProject.set(session.projectPath, entries)
  else annotationsByProject.delete(session.projectPath)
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

function writeProject(projectId: string): Promise<void> {
  const { tabs } = useEditorStore.getState()
  const projectKeys = new Set([...projectIdByKey].filter(([, id]) => id === projectId).map(([key]) => key))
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
  const content = JSON.stringify(edits)
  const latest = writes.get(projectId)
  if (latest?.content === content) return latest.done
  const write = { content, done: Promise.resolve() }
  write.done = ipc.invoke('unsaved-edits:write', projectId, edits).then(({ success }) => {
    if (!success && writes.get(projectId) === write) writes.delete(projectId)
  }).catch(error => {
    if (writes.get(projectId) === write) writes.delete(projectId)
    console.error('[UnsavedEdits] 未保存内容没有写进本机留存:', error)
  })
  writes.set(projectId, write)
  return write.done
}

export async function flushUnsavedEdits(): Promise<void> {
  clearTimeout(nextWrite)
  nextWrite = undefined
  rememberRosterRevisions()
  rememberSessionAnnotations()
  await Promise.all([...new Set(projectIdByKey.values())].map(writeProject))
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

function annotationCount(byDraft: Readonly<Record<number, DraftEphemeralSlot>>): number {
  let total = 0
  for (const slot of Object.values(byDraft)) total += slot.annotations?.length ?? 0
  return total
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
  if (annotationCount(current) < annotationCount(previous)) return true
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
        if (nextWrite !== undefined && previous.session && projectIdByKey.has(previous.session.projectPath)) {
          clearTimeout(nextWrite)
          nextWrite = undefined
          void writeProject(projectIdByKey.get(previous.session.projectPath)!)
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
}
