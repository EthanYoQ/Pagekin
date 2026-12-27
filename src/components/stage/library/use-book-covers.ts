import { useEffect, useState } from 'react'
import { ipc } from '../../../services/ipc-client'
import { DEFAULT_BOOK_COVER, type BookCoverView } from '../../../shared/book-cover'
import { projectPathKey, sameProjectPathKey } from '../../../shared/project-session-context'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'

const DEFAULT_VIEW: BookCoverView = Object.freeze({ config: DEFAULT_BOOK_COVER })

type Listener = () => void
const coverByPathKey = new Map<string, BookCoverView>()
const listeners = new Set<Listener>()

function notifyListeners(): void {
  for (const listener of listeners) listener()
}

export function bookCoverCacheKey(projectPath: string): string {
  return projectPathKey(projectPath) ?? projectPath
}

export function setCachedBookCover(projectPath: string, cover: BookCoverView): void {
  coverByPathKey.set(bookCoverCacheKey(projectPath), cover)
  notifyListeners()
}

export function getCachedBookCover(projectPath: string): BookCoverView | undefined {
  return coverByPathKey.get(bookCoverCacheKey(projectPath))
}

export function clearBookCoverCache(): void {
  coverByPathKey.clear()
  notifyListeners()
}

function subscribeCoverCache(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useCurrentBookCover(): BookCoverView {
  const currentProject = useProjectStore(state => state.currentProject)
  const currentKey = currentProject
    ? `${currentProject.id}\0${currentProject.path}\0${currentProject.sessionLease ?? ''}`
    : ''
  const [, setVersion] = useState(0)

  useEffect(() => subscribeCoverCache(() => setVersion(value => value + 1)), [])

  useEffect(() => {
    if (!currentKey) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session || !ipc.isElectron) return
    let active = true
    void ipc.invokeWithProjectSession(session, 'book-cover:read-current').then(result => {
      if (!active || !isProjectSessionCurrent(session)) return
      if (result && result.success) {
        setCachedBookCover(session.projectPath, result.cover)
      }
    }).catch(() => undefined)
    return () => { active = false }
  }, [currentKey])

  if (!currentProject) return DEFAULT_VIEW
  return getCachedBookCover(currentProject.path) ?? DEFAULT_VIEW
}

export function useShelfBookCovers(): Readonly<Record<string, BookCoverView>> {
  const currentProject = useProjectStore(state => state.currentProject)
  const recentProjects = useProjectStore(state => state.recentProjects)
  const currentKey = currentProject
    ? `${currentProject.id}\0${currentProject.path}\0${currentProject.sessionLease ?? ''}`
    : ''
  const recentSignature = recentProjects
    .map(item => `${item.path}\0${item.previewCapabilityId ?? ''}`)
    .join('\n')
  const [, setVersion] = useState(0)

  useEffect(() => subscribeCoverCache(() => setVersion(value => value + 1)), [])

  useEffect(() => {
    if (!ipc.isElectron) return
    let active = true
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (session) {
      void ipc.invokeWithProjectSession(session, 'book-cover:read-current').then(result => {
        if (!active || !isProjectSessionCurrent(session)) return
        if (result && result.success) setCachedBookCover(session.projectPath, result.cover)
      }).catch(() => undefined)
    }

    for (const project of useProjectStore.getState().recentProjects) {
      if (session && sameProjectPathKey(session.projectPath, project.path)) continue
      if (!project.previewCapabilityId) continue
      const capabilityId = project.previewCapabilityId
      const targetPath = project.path
      void ipc.invoke('book-cover:read-preview', capabilityId).then(result => {
        if (!active) return
        if (result && result.success) setCachedBookCover(targetPath, result.cover)
      }).catch(() => undefined)
    }

    return () => { active = false }
  }, [currentKey, recentSignature])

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
