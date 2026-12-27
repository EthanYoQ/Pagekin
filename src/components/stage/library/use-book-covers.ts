import { useEffect, useState } from 'react'
import { ipc } from '../../../services/ipc-client'
import { DEFAULT_BOOK_COVER, type BookCoverView } from '../../../shared/book-cover'
import { projectPathKey, sameProjectPathKey } from '../../../shared/project-session-context'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'

const DEFAULT_VIEW: BookCoverView = Object.freeze({ config: DEFAULT_BOOK_COVER })

interface CoverCacheEntry {
  cover: BookCoverView
  revision: number
  scopeKey: string
}

type Listener = () => void
const coverByPathKey = new Map<string, CoverCacheEntry>()
const revisionByPathKey = new Map<string, number>()
const settledScopeByPathKey = new Map<string, string>()
const listeners = new Set<Listener>()

function notifyListeners(): void {
  for (const listener of listeners) listener()
}

export function bookCoverCacheKey(projectPath: string): string {
  return projectPathKey(projectPath) ?? projectPath
}

export function currentProjectCoverScopeKey(project: { id: string; path: string; sessionLease?: string } | null | undefined): string {
  if (!project) return ''
  return `session\0${project.id}\0${bookCoverCacheKey(project.path)}\0${project.sessionLease ?? ''}`
}

function previewCoverScopeKey(projectPath: string, capabilityId: string): string {
  return `preview\0${bookCoverCacheKey(projectPath)}\0${capabilityId}`
}

export function setCachedBookCover(projectPath: string, cover: BookCoverView, scopeKey?: string): void {
  const key = bookCoverCacheKey(projectPath)
  const nextRevision = (revisionByPathKey.get(key) ?? 0) + 1
  revisionByPathKey.set(key, nextRevision)
  const resolvedScope = scopeKey ?? coverByPathKey.get(key)?.scopeKey ?? ''
  coverByPathKey.set(key, { cover, revision: nextRevision, scopeKey: resolvedScope })
  if (resolvedScope) settledScopeByPathKey.set(key, resolvedScope)
  notifyListeners()
}

function applyReadBookCover(projectPath: string, cover: BookCoverView | null, scopeKey: string, readStartRevision: number): void {
  const key = bookCoverCacheKey(projectPath)
  if (cover !== null && (revisionByPathKey.get(key) ?? 0) === readStartRevision) {
    coverByPathKey.set(key, { cover, revision: readStartRevision, scopeKey })
  }
  settledScopeByPathKey.set(key, scopeKey)
  notifyListeners()
}

export function getCachedBookCover(projectPath: string): BookCoverView | undefined {
  return coverByPathKey.get(bookCoverCacheKey(projectPath))?.cover
}

export function isBookCoverScopeLoaded(projectPath: string, scopeKey: string): boolean {
  if (!ipc.isElectron) return true
  const key = bookCoverCacheKey(projectPath)
  if (settledScopeByPathKey.get(key) === scopeKey) return true
  const entry = coverByPathKey.get(key)
  return Boolean(entry && entry.scopeKey === scopeKey)
}

function evictObsoleteEntries(activeKeys: ReadonlySet<string>): void {
  let removed = false
  for (const key of coverByPathKey.keys()) {
    if (!activeKeys.has(key)) {
      coverByPathKey.delete(key)
      revisionByPathKey.delete(key)
      settledScopeByPathKey.delete(key)
      removed = true
    }
  }
  for (const key of settledScopeByPathKey.keys()) {
    if (!activeKeys.has(key)) {
      settledScopeByPathKey.delete(key)
      revisionByPathKey.delete(key)
    }
  }
  if (removed) notifyListeners()
}

export function clearBookCoverCache(): void {
  coverByPathKey.clear()
  revisionByPathKey.clear()
  settledScopeByPathKey.clear()
  notifyListeners()
}

function subscribeCoverCache(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useCurrentBookCover(): { cover: BookCoverView; loading: boolean } {
  const currentProject = useProjectStore(state => state.currentProject)
  const scopeKey = currentProjectCoverScopeKey(currentProject)
  const [, setVersion] = useState(0)

  useEffect(() => subscribeCoverCache(() => setVersion(value => value + 1)), [])

  useEffect(() => {
    if (!scopeKey) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session || !ipc.isElectron) return
    const cacheKey = bookCoverCacheKey(session.projectPath)
    const startRevision = revisionByPathKey.get(cacheKey) ?? 0
    let active = true
    void ipc.invokeWithProjectSession(session, 'book-cover:read-current').then(result => {
      if (!active || !isProjectSessionCurrent(session)) return
      applyReadBookCover(session.projectPath, result && result.success ? result.cover : null, scopeKey, startRevision)
    }).catch(() => {
      if (!active || !isProjectSessionCurrent(session)) return
      applyReadBookCover(session.projectPath, null, scopeKey, startRevision)
    })
    return () => { active = false }
  }, [scopeKey])

  if (!currentProject) return { cover: DEFAULT_VIEW, loading: false }
  return {
    cover: getCachedBookCover(currentProject.path) ?? DEFAULT_VIEW,
    loading: !isBookCoverScopeLoaded(currentProject.path, scopeKey),
  }
}

export function useShelfBookCovers(): Readonly<Record<string, BookCoverView>> {
  const currentProject = useProjectStore(state => state.currentProject)
  const recentProjects = useProjectStore(state => state.recentProjects)
  const recentProjectsLoaded = useProjectStore(state => state.recentProjectsLoaded)
  const currentScopeKey = currentProjectCoverScopeKey(currentProject)
  const recentSignature = recentProjects
    .map(item => `${item.path}\0${item.previewCapabilityId ?? ''}`)
    .join('\n')
  const [, setVersion] = useState(0)

  useEffect(() => subscribeCoverCache(() => setVersion(value => value + 1)), [])

  useEffect(() => {
    if (!recentProjectsLoaded) return
    const activeKeys = new Set<string>()
    for (const project of useProjectStore.getState().recentProjects) {
      activeKeys.add(bookCoverCacheKey(project.path))
    }
    const active = useProjectStore.getState().currentProject
    if (active) activeKeys.add(bookCoverCacheKey(active.path))
    evictObsoleteEntries(activeKeys)
  }, [recentProjectsLoaded, currentScopeKey, recentSignature])

  useEffect(() => {
    if (!ipc.isElectron) return
    let active = true
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (session && currentScopeKey) {
      const cacheKey = bookCoverCacheKey(session.projectPath)
      const startRevision = revisionByPathKey.get(cacheKey) ?? 0
      void ipc.invokeWithProjectSession(session, 'book-cover:read-current').then(result => {
        if (!active || !isProjectSessionCurrent(session)) return
        applyReadBookCover(session.projectPath, result && result.success ? result.cover : null, currentScopeKey, startRevision)
      }).catch(() => {
        if (!active || !isProjectSessionCurrent(session)) return
        applyReadBookCover(session.projectPath, null, currentScopeKey, startRevision)
      })
    }

    for (const project of useProjectStore.getState().recentProjects) {
      if (session && sameProjectPathKey(session.projectPath, project.path)) continue
      if (!project.previewCapabilityId) continue
      const capabilityId = project.previewCapabilityId
      const targetPath = project.path
      const scope = previewCoverScopeKey(targetPath, capabilityId)
      const cacheKey = bookCoverCacheKey(targetPath)
      const startRevision = revisionByPathKey.get(cacheKey) ?? 0
      void ipc.invoke('book-cover:read-preview', capabilityId).then(result => {
        if (!active) return
        if (result && result.success) {
          applyReadBookCover(targetPath, result.cover, scope, startRevision)
        }
      }).catch(() => undefined)
    }

    return () => { active = false }
  }, [currentScopeKey, recentSignature])

  const result: Record<string, BookCoverView> = {}
  for (const project of recentProjects) {
    const cached = getCachedBookCover(project.path)
    if (cached) result[bookCoverCacheKey(project.path)] = cached
  }
  if (currentProject) {
    const cached = getCachedBookCover(currentProject.path)
    if (cached) result[bookCoverCacheKey(currentProject.path)] = cached
  }
  return result
}
