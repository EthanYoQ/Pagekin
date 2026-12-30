import { ipc } from '../services/ipc-client'
import type { KnowledgeRebuildProgress, ProjectSessionContext } from '../shared/ipc-channels'
import { projectPathKey } from '../shared/project-session-context'
import { createProjectProgressStore } from './project-progress-store'

const progressStore = createProjectProgressStore<KnowledgeRebuildProgress>()

export const {
  store: useKnowledgeRebuildStore,
  show: showKnowledgeRebuild,
  report: reportKnowledgeRebuild,
  get: getKnowledgeRebuild,
  revision: knowledgeRebuildRevision,
  useCurrent: useKnowledgeRebuild,
} = progressStore

function sessionKey(session: ProjectSessionContext): string {
  return `${session.projectId}\0${session.leaseId}\0${projectPathKey(session.projectPath)}`
}

export function setKnowledgeBackfillRunning(session: ProjectSessionContext, active: boolean): void {
  progressStore.setRunning(sessionKey(session), active)
}

export function isKnowledgeBackfillRunning(session: ProjectSessionContext | null): boolean {
  return session !== null && progressStore.isRunning(sessionKey(session))
}

export function followKnowledgeRebuild(): () => void {
  return ipc.on('kb:rebuild-progress', reportKnowledgeRebuild)
}
