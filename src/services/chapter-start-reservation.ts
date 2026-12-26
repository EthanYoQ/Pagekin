import { useSyncExternalStore } from 'react'
import { projectPathKey } from '../shared/project-session-context'

const reservations = new Set<string>()
const listeners = new Set<() => void>()

function reservationKey(projectPath: string, chapterNumber: number): string {
  return `${projectPathKey(projectPath) ?? projectPath}::${chapterNumber}`
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function tryReserveChapterStart(
  projectPath: string,
  chapterNumber: number,
): (() => void) | null {
  const key = reservationKey(projectPath, chapterNumber)
  if (reservations.has(key)) return null
  reservations.add(key)
  emit()
  let released = false
  return () => {
    if (released) return
    released = true
    reservations.delete(key)
    emit()
  }
}

export function useChapterStartReserved(projectPath: string | null | undefined, chapterNumber: number): boolean {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => (projectPath ? reservations.has(reservationKey(projectPath, chapterNumber)) : false),
  )
}
