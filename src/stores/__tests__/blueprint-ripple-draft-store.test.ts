import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { globalEventBus } from '../../shared/event-bus'
import type { ProjectData } from '../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import {
  hasPendingRippleProposals,
  pendingRippleProposalsCount,
  useBlueprintRippleDraftStore,
  type BlueprintRippleDraftProposal,
} from '../blueprint-ripple-draft-store'
import { useProjectStore } from '../project-store'

const SESSION_A = { projectId: 'book-a', leaseId: 'lease-a-1', projectPath: 'C:\\novels\\book-a' }
const SESSION_A_NEW_LEASE = { projectId: 'book-a', leaseId: 'lease-a-2', projectPath: 'C:\\novels\\book-a' }
const SESSION_B = { projectId: 'book-b', leaseId: 'lease-b-1', projectPath: 'C:\\novels\\book-b' }
const originalProject = useProjectStore.getState()

function sampleDraft(): BlueprintRippleDraftProposal {
  return {
    startChapter: 11,
    endChapter: 12,
    instruction: '延后身份暴露',
    selectedModel: 'model-plan',
    targetField: null,
    lockedChapters: [],
    lockedFields: [],
    result: {
      proposals: [
        {
          chapterNumber: 11,
          baseBlueprintHash: 'a'.repeat(64),
          reason: '隐瞒身份',
          before: { title: '旧11', keyEvents: '旧事件11' },
          after: { title: '新11', keyEvents: '新事件11' },
        },
        {
          chapterNumber: 12,
          baseBlueprintHash: 'b'.repeat(64),
          reason: '补铺垫',
          before: { purpose: '旧目的12' },
          after: { purpose: '新目的12' },
        },
      ],
      droppedChapters: 0,
      invalidFieldsDropped: 0,
      downstreamImpactWarning: null,
    },
    checkedFieldsByChapter: {
      11: ['keyEvents'],
      12: ['purpose'],
    },
    chapterStatus: {
      11: 'pending',
      12: 'pending',
    },
    appliedFieldsByChapter: {},
    activeChapterNumber: 11,
    activeField: 'keyEvents',
  }
}

function setProject(session: { projectId: string; leaseId: string; projectPath: string } | null) {
  setActiveProjectSessionContext(session)
  useProjectStore.setState({
    currentProject: session
      ? ({
          id: session.projectId,
          sessionLease: session.leaseId,
          path: session.projectPath,
          name: session.projectId,
        } as unknown as ProjectData)
      : null,
  })
}

beforeEach(() => {
  setProject(SESSION_A)
  useBlueprintRippleDraftStore.getState().clearDraft()
})

afterEach(() => {
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject, true)
  useBlueprintRippleDraftStore.getState().clearDraft()
})

describe('blueprint-ripple-draft-store project session isolation', () => {
  it('preserves unaccepted proposal, field selections, and active focus for the active session', () => {
    const store = useBlueprintRippleDraftStore.getState()
    store.setDraft(SESSION_A, sampleDraft())

    const restored = store.getDraft(SESSION_A)
    expect(restored).not.toBeNull()
    expect(restored?.checkedFieldsByChapter).toEqual({ 11: ['keyEvents'], 12: ['purpose'] })
    expect(restored?.activeChapterNumber).toBe(11)
    expect(restored?.activeField).toBe('keyEvents')
    expect(hasPendingRippleProposals(restored)).toBe(true)
    expect(pendingRippleProposalsCount(restored)).toBe(2)

    expect(store.getDraft(SESSION_B)).toBeNull()
    expect(store.getDraft(SESSION_A_NEW_LEASE)).toBeNull()
  })

  it('clears saved draft automatically on project switch, lease rotation, project close, and PROJECT_CHANGED', () => {
    const store = useBlueprintRippleDraftStore.getState()
    store.setDraft(SESSION_A, sampleDraft())
    expect(store.getDraft(SESSION_A)).not.toBeNull()

    setProject(SESSION_B)
    expect(useBlueprintRippleDraftStore.getState().draft).toBeNull()
    expect(useBlueprintRippleDraftStore.getState().getDraft(SESSION_A)).toBeNull()
    expect(useBlueprintRippleDraftStore.getState().getDraft(SESSION_B)).toBeNull()

    useBlueprintRippleDraftStore.getState().setDraft(SESSION_A, sampleDraft())
    expect(useBlueprintRippleDraftStore.getState().draft).toBeNull()

    useBlueprintRippleDraftStore.getState().setDraft(SESSION_B, sampleDraft())
    expect(useBlueprintRippleDraftStore.getState().getDraft(SESSION_B)).not.toBeNull()

    setProject(null)
    expect(useBlueprintRippleDraftStore.getState().draft).toBeNull()

    setProject(SESSION_A)
    useBlueprintRippleDraftStore.getState().setDraft(SESSION_A, sampleDraft())
    setProject(SESSION_A_NEW_LEASE)
    expect(useBlueprintRippleDraftStore.getState().draft).toBeNull()

    useBlueprintRippleDraftStore.getState().setDraft(SESSION_A_NEW_LEASE, sampleDraft())
    setActiveProjectSessionContext(SESSION_B)
    useProjectStore.setState({
      currentProject: { id: SESSION_B.projectId, sessionLease: SESSION_B.leaseId, path: SESSION_B.projectPath, name: 'book-b' } as unknown as ProjectData,
    })
    globalEventBus.emit('PROJECT_CHANGED', { projectPath: SESSION_B.projectPath, projectSession: SESSION_B })
    expect(useBlueprintRippleDraftStore.getState().draft).toBeNull()
  })
})
