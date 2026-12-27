import { useCallback, useEffect, useState } from 'react'
import { ipc } from '../../../services/ipc-client'
import { DEFAULT_BOOK_COVER, type BookCoverView } from '../../../shared/book-cover'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { projectPathKey, sameProjectPathKey } from '../../../shared/project-session-context'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'

const DEFAULT_VIEW: BookCoverView = Object.freeze({ config: DEFAULT_BOOK_COVER })

interface CoverCacheEntry {
  cover: BookCoverView
  revision: number
  scopeKey: string
}

export interface CurrentBookCoverState {
  cover: BookCoverView
  loading: boolean
  readFailed: boolean
  retry: () => void
}

type Listener = () => void
const coverByPathKey = new Map<string, CoverCacheEntry>()
const revisionByPathKey = new Map<string, number>()
const settledScopeByPathKey = new Map<string, string>()
const failedScopeByPathKey = new Map<string, string>()
const inFlightScopes = new Set<string>()
const listeners = new Set<Listener>()
let cacheEpoch = 0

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
  if (resolvedScope) {
    settledScopeByPathKey.set(key, resolvedScope)
    if (failedScopeByPathKey.get(key) === resolvedScope) {
      failedScopeByPathKey.delete(key)
    }
  }
  notifyListeners()
}

function applyReadBookCover(
  projectPath: string,
  cover: BookCoverView | null,
  scopeKey: string,
  readStartRevision: number,
  trackFailure: boolean,
): void {
  const key = bookCoverCacheKey(projectPath)
  if ((revisionByPathKey.get(key) ?? 0) !== readStartRevision) return
  if (cover !== null) {
    coverByPathKey.set(key, { cover, revision: readStartRevision, scopeKey })
    settledScopeByPathKey.set(key, scopeKey)
    if (failedScopeByPathKey.get(key) === scopeKey) {
      failedScopeByPathKey.delete(key)
    }
    notifyListeners()
    return
  }
  if (trackFailure) {
    failedScopeByPathKey.set(key, scopeKey)
    notifyListeners()
  }
}

function startCurrentBookCoverRead(session: ProjectSessionContext, scopeKey: string, force: boolean): void {
  if (!ipc.isElectron || !scopeKey) return
  const key = bookCoverCacheKey(session.projectPath)
  if (!force) {
    if (settledScopeByPathKey.get(key) === scopeKey) return
    if (failedScopeByPathKey.get(key) === scopeKey) return
  }
  if (inFlightScopes.has(scopeKey)) return
  if (force) {
    if (failedScopeByPathKey.get(key) === scopeKey) failedScopeByPathKey.delete(key)
    if (settledScopeByPathKey.get(key) === scopeKey) settledScopeByPathKey.delete(key)
  }
  const startRevision = revisionByPathKey.get(key) ?? 0
  const epoch = cacheEpoch
  inFlightScopes.add(scopeKey)
  if (force) notifyListeners()

  void ipc.invokeWithProjectSession(session, 'book-cover:read-current').then(result => {
    if (epoch !== cacheEpoch) return
    inFlightScopes.delete(scopeKey)
    if (!isProjectSessionCurrent(session)) return
    applyReadBookCover(session.projectPath, result && result.success ? result.cover : null, scopeKey, startRevision, true)
  }).catch(() => {
    if (epoch !== cacheEpoch) return
    inFlightScopes.delete(scopeKey)
    if (!isProjectSessionCurrent(session)) return
    applyReadBookCover(session.projectPath, null, scopeKey, startRevision, true)
  })
}

function startPreviewBookCoverRead(
  projectPath: string,
  pathKey: string,
  capabilityId: string,
  scopeKey: string,
): void {
  if (!ipc.isElectron || !capabilityId || !scopeKey) return
  if (settledScopeByPathKey.get(pathKey) === scopeKey || inFlightScopes.has(scopeKey)) return
  const startRevision = revisionByPathKey.get(pathKey) ?? 0
  const epoch = cacheEpoch
  inFlightScopes.add(scopeKey)

  void ipc.invoke('book-cover:read-preview', capabilityId).then(result => {
    if (epoch !== cacheEpoch) return
    inFlightScopes.delete(scopeKey)
    const state = useProjectStore.getState()
    if (state.currentProject && sameProjectPathKey(state.currentProject.path, projectPath)) return
    const stillMatchesRecent = state.recentProjects.some(
      item => sameProjectPathKey(item.path, projectPath) && item.previewCapabilityId === capabilityId,
    )
    if (!stillMatchesRecent) return
    if (result && result.success) {
      applyReadBookCover(projectPath, result.cover, scopeKey, startRevision, false)
    }
  }).catch(() => {
    if (epoch !== cacheEpoch) return
    inFlightScopes.delete(scopeKey)
  })
}

function evictObsoleteEntries(activeKeys: ReadonlySet<string>): void {
  let removed = false
  for (const key of coverByPathKey.keys()) {
    if (!activeKeys.has(key)) {
      coverByPathKey.delete(key)
      revisionByPathKey.delete(key)
      settledScopeByPathKey.delete(key)
      failedScopeByPathKey.delete(key)
      removed = true
    }
  }
  for (const key of settledScopeByPathKey.keys()) {
    if (!activeKeys.has(key)) {
      settledScopeByPathKey.delete(key)
      revisionByPathKey.delete(key)
    }
  }
  for (const key of failedScopeByPathKey.keys()) {
    if (!activeKeys.has(key)) {
      failedScopeByPathKey.delete(key)
      revisionByPathKey.delete(key)
    }
  }
  if (removed) notifyListeners()
}

export function clearBookCoverCache(): void {
  cacheEpoch += 1
  coverByPathKey.clear()
  revisionByPathKey.clear()
  settledScopeByPathKey.clear()
  failedScopeByPathKey.clear()
  inFlightScopes.clear()
  notifyListeners()
}

function subscribeCoverCache(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useCurrentBookCover(): CurrentBookCoverState {
  const currentProject = useProjectStore(state => state.currentProject)
  const scopeKey = currentProjectCoverScopeKey(currentProject)
  const [, setVersion] = useState(0)

  useEffect(() => subscribeCoverCache(() => setVersion(value => value + 1)), [])

  useEffect(() => {
    if (!scopeKey) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session || !ipc.isElectron) return
    startCurrentBookCoverRead(session, scopeKey, false)
  }, [scopeKey])

  const retry = useCallback(() => {
    const project = useProjectStore.getState().currentProject
    const session = captureProjectSession(project)
    const activeScope = currentProjectCoverScopeKey(project)
    if (!session || !activeScope) return
    startCurrentBookCoverRead(session, activeScope, true)
  }, [])

  if (!currentProject) {
    return { cover: DEFAULT_VIEW, loading: false, readFailed: false, retry }
  }
  const key = bookCoverCacheKey(currentProject.path)
  if (!ipc.isElectron) {
    const entry = coverByPathKey.get(key)
    return {
      cover: entry && entry.scopeKey === scopeKey ? entry.cover : DEFAULT_VIEW,
      loading: false,
      readFailed: false,
      retry,
    }
  }
  const settled = settledScopeByPathKey.get(key) === scopeKey
  const readFailed = !settled && failedScopeByPathKey.get(key) === scopeKey
  const loading = !settled && !readFailed
  const entry = coverByPathKey.get(key)
  const cover = settled && entry && entry.scopeKey === scopeKey ? entry.cover : DEFAULT_VIEW
  return { cover, loading, readFailed, retry }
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
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (session && currentScopeKey) {
      startCurrentBookCoverRead(session, currentScopeKey, false)
    }

    for (const project of useProjectStore.getState().recentProjects) {
      if (session && sameProjectPathKey(session.projectPath, project.path)) continue
      if (!project.previewCapabilityId) continue
      const capabilityId = project.previewCapabilityId
      const targetPath = project.path
      const pathKey = bookCoverCacheKey(targetPath)
      const scopeKey = previewCoverScopeKey(targetPath, capabilityId)
      startPreviewBookCoverRead(targetPath, pathKey, capabilityId, scopeKey)
    }
  }, [currentScopeKey, recentSignature])

  const result: Record<string, BookCoverView> = {}
  for (const project of recentProjects) {
    if (currentProject && sameProjectPathKey(currentProject.path, project.path)) continue
    if (!project.previewCapabilityId) continue
    const key = bookCoverCacheKey(project.path)
    const entry = coverByPathKey.get(key)
    const expectedScope = previewCoverScopeKey(project.path, project.previewCapabilityId)
    if (entry && entry.scopeKey === expectedScope) result[key] = entry.cover
  }
  if (currentProject) {
    const key = bookCoverCacheKey(currentProject.path)
    const entry = coverByPathKey.get(key)
    if (entry && entry.scopeKey === currentScopeKey) {
      result[key] = entry.cover
    }
  }
  return result
}
