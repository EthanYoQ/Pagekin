import { useSyncExternalStore } from 'react'
import { projectPathKey } from '../shared/project-session-context'

export type ChapterStartReservationKind = 'author' | 'write'

const reservations = new Map<string, ChapterStartReservationKind>()
const listeners = new Set<() => void>()

function reservationKey(projectPath: string, chapterNumber: number): string {
  return `${projectPathKey(projectPath) ?? projectPath}::${chapterNumber}`
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function getChapterStartReservation(
  projectPath: string,
  chapterNumber: number,
): ChapterStartReservationKind | null {
  return reservations.get(reservationKey(projectPath, chapterNumber)) ?? null
}

export function tryReserveChapterStart(
  projectPath: string,
  chapterNumber: number,
  kind: ChapterStartReservationKind,
): (() => void) | null {
  const key = reservationKey(projectPath, chapterNumber)
  if (reservations.has(key)) return null
  reservations.set(key, kind)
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
