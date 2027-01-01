import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { globalEventBus } from '../../shared/event-bus'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import type { CharacterRenameImpact, CharacterRosterCommitReceipt, CharacterRosterSnapshot } from '../../shared/character-roster'
import type { ProjectData } from '../../shared/ipc-channels'
import { EMPTY_CARD, useCharacterStore } from '../character-store'
import { useEditorStore } from '../editor-store'
import { useProjectStore } from '../project-store'

const sessionA = { projectId: 'book-a', projectPath: 'C:/novels/book-a', leaseId: 'lease-a' }
const sessionB = { projectId: 'book-b', projectPath: 'C:/novels/book-b', leaseId: 'lease-b' }

function makeSnapshot(name: string, revision: number): CharacterRosterSnapshot {
  return {
    schemaVersion: 1,
    revision,
    identityRevision: revision,
    migrationState: 'ready',
    status: 'ready',
    entries: [{
      characterId: 'c-1',
      name,
      role: 'protagonist',
      gender: '',
      age: '',
      appearance: '',
      personality: '',
      background: '',
      abilities: '',
      motivation: '',
      relationships: [],
      arc: '',
      notes: '',
    }],
    renderedMarkdown: '',
    projectionHash: 'p'.repeat(64),
    factHash: 'f'.repeat(64),
    nameOnlyFactHash: 'n'.repeat(64),
  }
}

describe('character-store 改名影响状态与蓝图缓存刷新', () => {
  const invoke = vi.fn()

  beforeEach(() => {
    invoke.mockReset()
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { aiNovelAPI: { invoke, on: () => () => {} } },
    })
    useEditorStore.setState({ tabs: [], draftLedgers: {} } as never)
    useProjectStore.setState({
      currentProject: { id: sessionA.projectId, path: sessionA.projectPath, sessionLease: sessionA.leaseId, name: '盐港旧事', novelConfig: {} } as unknown as ProjectData,
    })
    setActiveProjectSessionContext(sessionA)
    useCharacterStore.getState().reset()
    useCharacterStore.setState({
      characters: [{ ...EMPTY_CARD, characterId: 'c-1', name: '陆九', role: 'protagonist' }],
      selectedId: 'c-1',
      loaded: true,
      dataProjectKey: sessionA.projectPath,
      dataProjectSession: sessionA,
      rosterRevision: 1,
      identityRevision: 1,
      loadingProjectKey: null,
      loadingProjectSession: null,
      lastError: null,
    })
  })

  afterEach(() => {
    useCharacterStore.getState().reset()
    setActiveProjectSessionContext(null)
    vi.restoreAllMocks()
  })

  it('保存改名回执带 renameImpact 时：记录影响摘要并发出 blueprints 刷新事件，切项目或关闭后清除', async () => {
    const impact: CharacterRenameImpact = {
      renames: [{ characterId: 'c-1', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [1, 2],
      syncedCharactersFieldCount: 2,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [1],
        coreFields: ['synopsis'],
        characterProfileCount: 1,
        finalizedChapters: [1],
        draftChapters: [],
      },
    }
    const receipt: CharacterRosterCommitReceipt = {
      operationId: 'op-1',
      payloadHash: 'a'.repeat(64),
      revision: 2,
      idempotent: false,
      snapshot: makeSnapshot('陆沉', 2),
      renameImpact: impact,
    }
    invoke.mockResolvedValueOnce({ success: true, receipt })

    const refreshed: Array<{ resources: string[]; projectPath: string }> = []
    const off = globalEventBus.on('REFRESH_RESOURCE', payload => {
      refreshed.push({ resources: [...payload.resources], projectPath: payload.projectPath })
    })
    try {
      useCharacterStore.getState().renameCharacter('c-1', '陆沉')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

      expect(refreshed).toEqual([{ resources: ['blueprints'], projectPath: sessionA.projectPath }])
      expect(useCharacterStore.getState().renameImpact).toEqual({ projectSession: sessionA, impact })

      useCharacterStore.getState().dismissRenameImpact()
      expect(useCharacterStore.getState().renameImpact).toBeNull()

      useCharacterStore.setState({ renameImpact: { projectSession: sessionA, impact } })
      useCharacterStore.getState().beginProjectLoad(sessionB.projectPath)
      expect(useCharacterStore.getState().renameImpact).toBeNull()
    } finally {
      off()
    }
  })

  it('未改名保存时不触发 blueprints 刷新也不产生改名影响提示', async () => {
    const receipt: CharacterRosterCommitReceipt = {
      operationId: 'op-2',
      payloadHash: 'b'.repeat(64),
      revision: 2,
      idempotent: false,
      snapshot: makeSnapshot('陆九', 2),
    }
    invoke.mockResolvedValueOnce({ success: true, receipt })

    const refreshed: string[][] = []
    const off = globalEventBus.on('REFRESH_RESOURCE', payload => {
      refreshed.push([...payload.resources])
    })
    try {
      useCharacterStore.getState().updateField('c-1', 'notes', '只改备注')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

      expect(refreshed).toEqual([])
      expect(useCharacterStore.getState().renameImpact).toBeNull()
    } finally {
      off()
    }
  })
})
