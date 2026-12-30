import { create } from 'zustand'
import { projectPathKey } from '../shared/project-session-context'
import { useProjectStore } from './project-store'

export function createProjectProgressStore<Progress extends { projectPath: string }>() {
  const store = create<{ byProject: ReadonlyMap<string, Progress>; revisions: ReadonlyMap<string, number> }>(() => ({
    byProject: new Map(),
    revisions: new Map(),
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
    useCurrent(): Progress | undefined {
      const key = projectPathKey(useProjectStore(s => s.currentProject?.path))
      return store(s => key ? s.byProject.get(key) : undefined)
    },
  }
}
