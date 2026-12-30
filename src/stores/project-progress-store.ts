import { create } from 'zustand'
import { projectPathKey } from '../shared/project-session-context'
import { useProjectStore } from './project-store'

export function createProjectProgressStore<Progress extends { projectPath: string }>() {
  const store = create<{
    byProject: ReadonlyMap<string, Progress>
    revisions: ReadonlyMap<string, number>
    activeRuns: ReadonlyMap<string, number>
  }>(() => ({
    byProject: new Map(),
    revisions: new Map(),
    activeRuns: new Map(),
  }))
  function apply(update: Progress | { projectPath: string; ended: true }, live: boolean): void {
    store.setState(({ byProject, revisions }) => {
      const next = new Map(byProject)
      const key = projectPathKey(update.projectPath)!
      if ('ended' in update) next.delete(key)
      else next.set(key, update)
      if (!live) return { byProject: next }
      const nextRevisions = new Map(revisions)
      nextRevisions.set(key, (revisions.get(key) ?? 0) + 1)
      return { byProject: next, revisions: nextRevisions }
    })
  }
  return {
    store,
    show(update: Progress | { projectPath: string; ended: true }): void {
      apply(update, false)
    },
    report(update: Progress | { projectPath: string; ended: true }): void {
      apply(update, true)
    },
    get(projectPath: string): Progress | undefined {
      const key = projectPathKey(projectPath)
      return key ? store.getState().byProject.get(key) : undefined
    },
    revision(projectPath: string): number {
      const key = projectPathKey(projectPath)
      return key ? (store.getState().revisions.get(key) ?? 0) : 0
    },
    setRunning(runKey: string, active: boolean): void {
      store.setState(({ activeRuns }) => {
        const next = new Map(activeRuns)
        const count = (activeRuns.get(runKey) ?? 0) + (active ? 1 : -1)
        if (count > 0) next.set(runKey, count)
        else next.delete(runKey)
        return { activeRuns: next }
      })
    },
    isRunning(runKey: string): boolean {
      return store.getState().activeRuns.has(runKey)
    },
    useCurrent(): Progress | undefined {
      const key = projectPathKey(useProjectStore(s => s.currentProject?.path))
      return store(s => key ? s.byProject.get(key) : undefined)
    },
  }
}
