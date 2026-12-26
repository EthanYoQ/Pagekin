import { EDITOR_INLINE_ANNOTATION_MAX_COUNT, type EditorInlineAnnotation } from './editor-inline-generation'
import { parseJsonOrUndefined } from './ignore-failure'
import { parseResourceUri } from './project-paths'

export type UnsavedTab =
  | { kind: 'resource'; uri: string; name: string; content: string; savedContent: string }
  | { kind: 'copy'; name: string; content: string }

export interface RosterRevisions {
  rosterRevision: number | null
  identityRevision: number | null
}

export type LedgerEntry = Readonly<Record<string, unknown>>

export type UnsavedLedger =
  | { key: 'character-editor-drafts'; entry: LedgerEntry; revisions: RosterRevisions }
  | { key: 'config' | 'chapter-card-editor'; entry: LedgerEntry }

export interface UnsavedChapterAnnotations {
  draftId: number
  chapterNumber: number
  docText: string
  savedContent: string
  annotations: EditorInlineAnnotation[]
}

export interface StaleAnnotationWarning {
  invalidatedCount: number
  snippets: string[]
}

export interface UnsavedEdits {
  version: 1
  tabs: UnsavedTab[]
  ledgers: UnsavedLedger[]
  chapterAnnotations?: UnsavedChapterAnnotations[]
}

export type UnsavedEditsProblem = 'damaged' | 'newer' | 'unreadable'

export interface UnsavedEditsChannels {
  'unsaved-edits:read': { args: [projectId: string]; return: UnsavedEdits | Exclude<UnsavedEditsProblem, 'unreadable'> | null }
  'unsaved-edits:set-aside': { args: [projectId: string]; return: void }
  'unsaved-edits:write': { args: [projectId: string, edits: UnsavedEdits | null]; return: { success: boolean } }
  'unsaved-edits:release': { args: [projectId: string]; return: void }
}

export interface EditorTabSource {
  name: string
  type: string
  projectKey?: string
  filePath?: string
  content?: string
  savedContent?: string
  dirty?: boolean
  planningRecovery?: unknown
  knowledgeDraft?: { content: string }
}

export interface ChapterAnnotationsSource {
  projectKey: string
  draftId: number
  chapterNumber: number
  docText: string
  savedContent: string
  annotations: readonly EditorInlineAnnotation[]
}

export const LEDGER_KEYS = ['character-editor-drafts', 'config', 'chapter-card-editor'] as const
export type LedgerKey = typeof LEDGER_KEYS[number]
const LEDGER_TAB_TYPES: ReadonlySet<string> = new Set(['character', 'config', 'chapter-card'])
const STALE_SNIPPET_MAX_CHARS = 32

export function normalizeLineEndings(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function snippetOf(selectedText: string): string {
  const collapsed = selectedText.replace(/\s+/g, ' ').trim()
  const chars = Array.from(collapsed)
  return chars.length > STALE_SNIPPET_MAX_CHARS
    ? `${chars.slice(0, STALE_SNIPPET_MAX_CHARS).join('')}…`
    : collapsed
}

function validateAnnotation(
  raw: unknown,
  normalizedDocText: string,
  seenIds: Set<string>,
): EditorInlineAnnotation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('UNSAVED_EDITS_CHAPTER_ANNOTATIONS_INVALID')
  }
  const { id, from, to, selectedText, instruction } = raw as Record<string, unknown>
  if (
    typeof id !== 'string'
    || !id.trim()
    || seenIds.has(id)
    || typeof selectedText !== 'string'
    || selectedText.length === 0
    || typeof instruction !== 'string'
    || !instruction.trim()
    || typeof from !== 'number'
    || !Number.isSafeInteger(from)
    || from < 0
    || typeof to !== 'number'
    || !Number.isSafeInteger(to)
    || to <= from
    || to > normalizedDocText.length
  ) {
    throw new Error('UNSAVED_EDITS_CHAPTER_ANNOTATIONS_INVALID')
  }
  const normalizedSelected = normalizeLineEndings(selectedText)
  if (!normalizedSelected || normalizedDocText.slice(from, to) !== normalizedSelected) {
    throw new Error('UNSAVED_EDITS_CHAPTER_ANNOTATIONS_INVALID')
  }
  seenIds.add(id)
  return { id, from, to, selectedText, instruction }
}

export function validateChapterAnnotations(raw: unknown): UnsavedChapterAnnotations[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('UNSAVED_EDITS_CHAPTER_ANNOTATIONS_INVALID')
  const seenIdsByDraft = new Map<number, Set<string>>()
  return raw.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('UNSAVED_EDITS_CHAPTER_ANNOTATIONS_INVALID')
    }
    const { draftId, chapterNumber, docText, savedContent, annotations } = entry as Record<string, unknown>
    if (
      !isPositiveSafeInt(draftId)
      || !isPositiveSafeInt(chapterNumber)
      || typeof docText !== 'string'
      || typeof savedContent !== 'string'
      || !Array.isArray(annotations)
    ) {
      throw new Error('UNSAVED_EDITS_CHAPTER_ANNOTATIONS_INVALID')
    }
    const normalizedDocText = normalizeLineEndings(docText)
    let seenIds = seenIdsByDraft.get(draftId)
    if (!seenIds) {
      seenIds = new Set<string>()
      seenIdsByDraft.set(draftId, seenIds)
    }
    return {
      draftId,
      chapterNumber,
      docText,
      savedContent,
      annotations: annotations.map(annotation => validateAnnotation(annotation, normalizedDocText, seenIds)),
    }
  })
}

function uniqueIndexOf(haystack: string, needle: string): number {
  const first = haystack.indexOf(needle)
  if (first === -1) return -1
  return haystack.indexOf(needle, first + 1) === -1 ? first : -1
}

function reanchorAnnotations(
  annotations: readonly EditorInlineAnnotation[],
  sourceDocText: string,
  targetDocText: string,
): { kept: EditorInlineAnnotation[]; invalidated: EditorInlineAnnotation[] } {
  const normalizedSource = normalizeLineEndings(sourceDocText)
  const normalizedTarget = normalizeLineEndings(targetDocText)
  const unchangedDoc = normalizedTarget === normalizedSource
  const docLength = normalizedTarget.length
  const matched: Array<{ index: number; annotation: EditorInlineAnnotation; original: EditorInlineAnnotation }> = []
  const invalidatedByIndex = new Map<number, EditorInlineAnnotation>()

  annotations.forEach((annotation, index) => {
    const expected = normalizeLineEndings(annotation.selectedText)
    if (!expected) {
      invalidatedByIndex.set(index, { ...annotation })
      return
    }
    if (
      unchangedDoc
      && annotation.from >= 0
      && annotation.to <= docLength
      && normalizedTarget.slice(annotation.from, annotation.to) === expected
    ) {
      matched.push({
        index,
        annotation: {
          id: annotation.id,
          from: annotation.from,
          to: annotation.to,
          selectedText: expected,
          instruction: annotation.instruction,
        },
        original: annotation,
      })
      return
    }
    if (!unchangedDoc) {
      const sourceUnique = uniqueIndexOf(normalizedSource, expected)
      const targetUnique = sourceUnique !== -1 ? uniqueIndexOf(normalizedTarget, expected) : -1
      if (targetUnique !== -1) {
        matched.push({
          index,
          annotation: {
            id: annotation.id,
            from: targetUnique,
            to: targetUnique + expected.length,
            selectedText: expected,
            instruction: annotation.instruction,
          },
          original: annotation,
        })
        return
      }
    }
    invalidatedByIndex.set(index, { ...annotation })
  })

  matched.sort((left, right) => left.annotation.from - right.annotation.from || left.annotation.to - right.annotation.to || left.index - right.index)
  const kept: EditorInlineAnnotation[] = []
  let lastEnd = 0
  for (const item of matched) {
    if (item.annotation.from < lastEnd || kept.length >= EDITOR_INLINE_ANNOTATION_MAX_COUNT) {
      invalidatedByIndex.set(item.index, { ...item.original })
      continue
    }
    kept.push(item.annotation)
    lastEnd = item.annotation.to
  }

  const invalidated = [...invalidatedByIndex.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, annotation]) => annotation)
  return { kept, invalidated }
}

function unsavedTab(tab: EditorTabSource): UnsavedTab | null {
  if (!tab.dirty || tab.planningRecovery || LEDGER_TAB_TYPES.has(tab.type)) return null
  const content = tab.knowledgeDraft?.content ?? tab.content
  if (content === undefined) return null
  const resource = tab.filePath ? parseResourceUri(tab.filePath)?.kind : undefined
  return tab.filePath && tab.savedContent !== undefined && (resource === 'draft' || resource === 'core')
    ? { kind: 'resource', uri: tab.filePath, name: tab.name, content, savedContent: tab.savedContent }
    : { kind: 'copy', name: tab.name, content }
}

function changesNothing({ baseValue, draftValue }: LedgerEntry): boolean {
  return baseValue !== undefined && JSON.stringify(baseValue) === JSON.stringify(draftValue)
}

export function ledgerEntries(key: LedgerKey, content: string): readonly LedgerEntry[] {
  const ledger = parseJsonOrUndefined(content, `unreadable draft ledger: ${key}`) as { projects?: LedgerEntry[] } | undefined
  return ledger?.projects ?? []
}

export function buildUnsavedEdits(source: {
  projectKeys: ReadonlySet<string>
  tabs: readonly EditorTabSource[]
  ledgers: Readonly<Partial<Record<LedgerKey, readonly LedgerEntry[]>>>
  rosterRevisions: ReadonlyMap<string, RosterRevisions>
  chapterAnnotations?: readonly ChapterAnnotationsSource[]
}): UnsavedEdits | null {
  const tabs = source.tabs.flatMap(tab => (
    tab.projectKey !== undefined && source.projectKeys.has(tab.projectKey) ? unsavedTab(tab) ?? [] : []
  ))
  const ledgers = LEDGER_KEYS.flatMap(key => (source.ledgers[key] ?? []).flatMap(({ projectKey, ...entry }): UnsavedLedger[] => {
    if (typeof projectKey !== 'string' || !source.projectKeys.has(projectKey) || changesNothing(entry)) return []
    return key === 'character-editor-drafts'
      ? [{ key, entry, revisions: source.rosterRevisions.get(projectKey) ?? { rosterRevision: null, identityRevision: null } }]
      : [{ key, entry }]
  }))
  const chapterAnnotations = (source.chapterAnnotations ?? []).flatMap((item): UnsavedChapterAnnotations[] => {
    if (!source.projectKeys.has(item.projectKey) || item.annotations.length === 0) return []
    return [{
      draftId: item.draftId,
      chapterNumber: item.chapterNumber,
      docText: normalizeLineEndings(item.docText),
      savedContent: item.savedContent,
      annotations: item.annotations.map(annotation => ({ ...annotation })),
    }]
  })
  if (tabs.length + ledgers.length + chapterAnnotations.length === 0) return null
  return {
    version: 1,
    tabs,
    ledgers,
    ...(chapterAnnotations.length > 0 ? { chapterAnnotations } : {}),
  }
}

export interface SavedWork {
  resources: ReadonlyMap<string, { content: string; editable: boolean }>
  config?: unknown
  roster?: { cards: unknown; revisions: RosterRevisions }
  blueprints?: readonly { chapterNumber: number }[]
  openLedgers: ReadonlySet<LedgerKey>
}

export interface PlannedChapterAnnotations {
  draftId: number
  chapterNumber: number
  docText: string
  savedContent: string
  annotations: EditorInlineAnnotation[]
  staleWarning?: StaleAnnotationWarning
}

export interface UnsavedAnnotationCopy {
  draftId: number
  chapterNumber: number
  reason: 'drifted' | 'unavailable'
  annotations: EditorInlineAnnotation[]
}

export interface RestorePlan {
  tabs: UnsavedTab[]
  ledgers: UnsavedLedger[]
  changedLedgers: UnsavedLedger[]
  chapterAnnotations: PlannedChapterAnnotations[]
  annotationCopies: UnsavedAnnotationCopy[]
}

function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable)
  if (!value || typeof value !== 'object') return value
  return Object.entries(value)
    .filter(([, field]) => field !== undefined && field !== null && field !== '')
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([key, field]) => [key, comparable(field)])
}

export function sameSavedValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right))
}

function dirtyChapters({ dirtyChapterNumbers }: LedgerEntry): ReadonlySet<number> {
  if (!Array.isArray(dirtyChapterNumbers) || !dirtyChapterNumbers.every(Number.isInteger)) throw new Error('UNSAVED_EDITS_DIRTY_CHAPTERS_INVALID')
  return new Set(dirtyChapterNumbers)
}

function chaptersOf(blueprints: unknown, wanted: ReadonlySet<number>): unknown[] {
  return ((blueprints ?? []) as { chapterNumber: number }[])
    .filter(({ chapterNumber }) => wanted.has(chapterNumber))
    .sort((left, right) => left.chapterNumber - right.chapterNumber)
}

function ledgerState(ledger: UnsavedLedger, saved: SavedWork): { alreadySaved: boolean; baseUnchanged: boolean } {
  const { entry } = ledger
  switch (ledger.key) {
    case 'config':
      return { alreadySaved: sameSavedValue(saved.config, entry.draftValue), baseUnchanged: sameSavedValue(saved.config, entry.baseValue) }
    case 'character-editor-drafts':
      return { alreadySaved: sameSavedValue(saved.roster?.cards, entry.draftValue), baseUnchanged: sameSavedValue(saved.roster?.revisions, ledger.revisions) && sameSavedValue(saved.roster?.cards, entry.baseValue) }
    case 'chapter-card-editor': {
      const dirty = dirtyChapters(entry)
      const current = chaptersOf(saved.blueprints, dirty)
      return {
        alreadySaved: sameSavedValue(current, chaptersOf(entry.blueprints, dirty)),
        baseUnchanged: saved.blueprints !== undefined && sameSavedValue(current, chaptersOf(entry.savedBlueprints, dirty)),
      }
    }
  }
}

interface EditableAnnotationResolution {
  target: { docText: string; savedContent: string } | null
  rejectedEditable: { docText: string; savedContent: string } | null
}

function resolveEditableAnnotationTarget(
  draftId: number,
  uri: string,
  reconnectedAnnotations: ReadonlySet<number>,
  reconnectedTabs: ReadonlyMap<string, { content: string; savedContent: string }>,
  rejectedDraftTabs: ReadonlySet<string>,
  saved: SavedWork,
): EditableAnnotationResolution {
  if (reconnectedAnnotations.has(draftId)) {
    return { target: null, rejectedEditable: null }
  }
  const restoredDraft = reconnectedTabs.get(uri)
  if (restoredDraft) {
    return {
      target: {
        docText: normalizeLineEndings(restoredDraft.content),
        savedContent: restoredDraft.savedContent,
      },
      rejectedEditable: null,
    }
  }
  const current = saved.resources.get(uri)
  if (rejectedDraftTabs.has(uri)) {
    if (current?.editable === true) {
      return {
        target: null,
        rejectedEditable: {
          docText: normalizeLineEndings(current.content),
          savedContent: current.content,
        },
      }
    }
    return { target: null, rejectedEditable: null }
  }
  if (current?.editable === true) {
    return {
      target: {
        docText: normalizeLineEndings(current.content),
        savedContent: current.content,
      },
      rejectedEditable: null,
    }
  }
  return { target: null, rejectedEditable: null }
}

export function planRestore(edits: UnsavedEdits, saved: SavedWork): RestorePlan {
  const validatedAnnotations = validateChapterAnnotations(edits.chapterAnnotations)
  const reconnected = new Set<string>()
  const reconnectedTabs = new Map<string, { content: string; savedContent: string }>()
  const rejectedDraftTabs = new Set<string>()
  const reconnect = (key: string, allowed: boolean) => {
    if (!allowed || reconnected.has(key)) return false
    reconnected.add(key)
    return true
  }
  const tabs = edits.tabs.flatMap((tab): UnsavedTab[] => {
    if (tab.kind === 'copy') return [tab]
    const current = saved.resources.get(tab.uri)
    if (current?.content === tab.content) return []
    if (reconnect(tab.uri, current?.editable === true && current.content === tab.savedContent)) {
      reconnectedTabs.set(tab.uri, { content: tab.content, savedContent: tab.savedContent })
      return [tab]
    }
    rejectedDraftTabs.add(tab.uri)
    return [{ kind: 'copy', name: tab.name, content: tab.content }]
  })
  const plan: RestorePlan = { tabs, ledgers: [], changedLedgers: [], chapterAnnotations: [], annotationCopies: [] }
  for (const ledger of edits.ledgers) {
    const { alreadySaved, baseUnchanged } = ledgerState(ledger, saved)
    if (alreadySaved) continue
    if (reconnect(ledger.key, baseUnchanged && !saved.openLedgers.has(ledger.key))) plan.ledgers.push(ledger)
    else plan.changedLedgers.push(ledger)
  }

  const reconnectedAnnotations = new Set<number>()
  for (const item of validatedAnnotations) {
    if (item.annotations.length === 0) continue
    const uri = `ai-novel://draft/${item.draftId}`
    const { target, rejectedEditable } = resolveEditableAnnotationTarget(
      item.draftId,
      uri,
      reconnectedAnnotations,
      reconnectedTabs,
      rejectedDraftTabs,
      saved,
    )

    if (!target) {
      const copied = item.annotations.map(annotation => ({ ...annotation }))
      if (rejectedEditable) {
        reconnectedAnnotations.add(item.draftId)
        plan.chapterAnnotations.push({
          draftId: item.draftId,
          chapterNumber: item.chapterNumber,
          docText: rejectedEditable.docText,
          savedContent: rejectedEditable.savedContent,
          annotations: [],
          staleWarning: {
            invalidatedCount: copied.length,
            snippets: copied.map(annotation => snippetOf(annotation.selectedText)),
          },
        })
        plan.annotationCopies.push({
          draftId: item.draftId,
          chapterNumber: item.chapterNumber,
          reason: 'drifted',
          annotations: copied,
        })
      } else {
        plan.annotationCopies.push({
          draftId: item.draftId,
          chapterNumber: item.chapterNumber,
          reason: 'unavailable',
          annotations: copied,
        })
      }
      continue
    }

    reconnectedAnnotations.add(item.draftId)
    const { kept, invalidated } = reanchorAnnotations(item.annotations, item.docText, target.docText)
    const staleWarning = invalidated.length > 0
      ? { invalidatedCount: invalidated.length, snippets: invalidated.map(annotation => snippetOf(annotation.selectedText)) }
      : undefined
    plan.chapterAnnotations.push({
      draftId: item.draftId,
      chapterNumber: item.chapterNumber,
      docText: target.docText,
      savedContent: target.savedContent,
      annotations: kept,
      ...(staleWarning ? { staleWarning } : {}),
    })
    if (invalidated.length > 0) {
      plan.annotationCopies.push({
        draftId: item.draftId,
        chapterNumber: item.chapterNumber,
        reason: 'drifted',
        annotations: invalidated,
      })
    }
  }
  return plan
}
