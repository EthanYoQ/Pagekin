import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHAPTER_CARD_TAB_ID,
  createEmptyChapterCardDraftLedger,
  getChapterCardProjectDraft,
  parseChapterCardDraftLedger,
  updateChapterCardProjectDraft,
} from '../../components/editor/chapter-card-draft-ledger'
import type { ChapterBlueprint } from '../../services/workflows/directory-workflow'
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
        continuityChapters: [],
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
      expect(invoke).toHaveBeenCalledTimes(1)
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

  it('蓝图有未保存标题/剧情修改时：先协调草稿账本更新新名并推进基线，再发 blueprints 刷新，保留未保存修改', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '码头碰头',
      keyEvents: '陆九见到沈青',
      characters: ['沈青', '陆九'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆九',
      notes: '',
      notesUpdatedAt: '',
    }
    const dirtyCh1: ChapterBlueprint = {
      ...savedCh1,
      title: '旧港码头·未保存新标题',
      purpose: '未保存的新剧情目标',
    }
    const remoteCh1: ChapterBlueprint = {
      ...savedCh1,
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    }
    const seededLedger = updateChapterCardProjectDraft(
      createEmptyChapterCardDraftLedger(),
      sessionA.projectPath,
      [dirtyCh1],
      new Set([1]),
      new Map([[1, savedCh1]]),
    )
    useEditorStore.setState({
      tabs: [{ id: 'tab-bp', type: 'chapter-card', projectKey: sessionA.projectPath, dirty: true }],
      draftLedgers: { [CHAPTER_CARD_TAB_ID]: JSON.stringify(seededLedger) },
      setDraftLedger: (key: string, content: string) =>
        useEditorStore.setState(state => ({ draftLedgers: { ...state.draftLedgers, [key]: content } })),
      setProjectEditorDirty: vi.fn(),
    } as never)

    const impact: CharacterRenameImpact = {
      renames: [{ characterId: 'c-1', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [1],
      syncedCharactersFieldCount: 1,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [1],
        coreFields: [],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    const receipt: CharacterRosterCommitReceipt = {
      operationId: 'op-dirty-bp',
      payloadHash: 'c'.repeat(64),
      revision: 2,
      idempotent: false,
      snapshot: makeSnapshot('陆沉', 2),
      renameImpact: impact,
    }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:character-roster-commit') return { success: true, receipt }
      if (channel === 'db:blueprint-get-all') return [remoteCh1]
      throw new Error(`unexpected channel: ${channel}`)
    })

    let draftSnapshotAtRefresh: ReturnType<typeof getChapterCardProjectDraft> | undefined
    const off = globalEventBus.on('REFRESH_RESOURCE', () => {
      const ledger = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
      draftSnapshotAtRefresh = getChapterCardProjectDraft(ledger, sessionA.projectPath)
    })
    try {
      useCharacterStore.getState().renameCharacter('c-1', '陆沉')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

      expect(draftSnapshotAtRefresh?.dirtyChapterNumbers).toEqual([1])
      expect(draftSnapshotAtRefresh?.blueprints[0]).toMatchObject({
        chapterNumber: 1,
        title: '旧港码头·未保存新标题',
        purpose: '未保存的新剧情目标',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
      expect(draftSnapshotAtRefresh?.savedBlueprints?.[0]).toEqual(remoteCh1)
    } finally {
      off()
    }
  })

  it('蓝图脏章节同时手工增删过出场人物时：保留手工增删并同步未冲突改名，不误改同名冲突条目', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '码头碰头',
      keyEvents: '',
      characters: ['沈青', '陆九', '同名乙'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆九',
      notes: '',
      notesUpdatedAt: '',
    }
    const dirtyCh1: ChapterBlueprint = {
      ...savedCh1,
      title: '手工改过人物的章',
      characters: ['陆九', '王五', '同名乙'],
      povCharacter: '沈青',
    }
    const remoteCh1: ChapterBlueprint = {
      ...savedCh1,
      characters: ['沈青', '陆沉', '同名乙'],
      povCharacter: '陆沉',
    }
    const seededLedger = updateChapterCardProjectDraft(
      createEmptyChapterCardDraftLedger(),
      sessionA.projectPath,
      [dirtyCh1],
      new Set([1]),
      new Map([[1, savedCh1]]),
    )
    useEditorStore.setState({
      tabs: [],
      draftLedgers: { [CHAPTER_CARD_TAB_ID]: JSON.stringify(seededLedger) },
      setDraftLedger: (key: string, content: string) =>
        useEditorStore.setState(state => ({ draftLedgers: { ...state.draftLedgers, [key]: content } })),
      setProjectEditorDirty: vi.fn(),
    } as never)

    const snapshot = makeSnapshot('陆沉', 2)
    snapshot.entries.push(
      { ...snapshot.entries[0]!, characterId: 'c-2', name: '新乙' },
      { ...snapshot.entries[0]!, characterId: 'c-3', name: '同名乙' },
    )
    const impact: CharacterRenameImpact = {
      renames: [
        { characterId: 'c-1', previousName: '陆九', newName: '陆沉' },
        { characterId: 'c-2', previousName: '同名乙', newName: '新乙' },
      ],
      syncedBlueprintChapters: [1],
      syncedCharactersFieldCount: 1,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [1],
      remnants: {
        blueprintProseChapters: [],
        coreFields: [],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    const receipt: CharacterRosterCommitReceipt = {
      operationId: 'op-manual-chars',
      payloadHash: 'd'.repeat(64),
      revision: 2,
      idempotent: false,
      snapshot,
      renameImpact: impact,
    }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:character-roster-commit') return { success: true, receipt }
      if (channel === 'db:blueprint-get-all') return [remoteCh1]
      throw new Error(`unexpected channel: ${channel}`)
    })

    useCharacterStore.getState().renameCharacter('c-1', '陆沉')
    await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

    const ledger = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
    const projectDraft = getChapterCardProjectDraft(ledger, sessionA.projectPath)
    expect(projectDraft?.blueprints[0]).toMatchObject({
      title: '手工改过人物的章',
      characters: ['陆沉', '王五', '同名乙'],
      povCharacter: '沈青',
    })
    expect(projectDraft?.savedBlueprints?.[0]).toEqual(remoteCh1)
  })

  it('草稿账本缺少 savedBlueprints 基线时：仍安全同步非歧义改名并保留未保存标题', async () => {
    const dirtyCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧账本未保存标题',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['沈青', '陆九', '新加人物'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆九',
      notes: '',
      notesUpdatedAt: '',
    }
    useEditorStore.setState({
      tabs: [],
      draftLedgers: {
        [CHAPTER_CARD_TAB_ID]: JSON.stringify({
          version: 1,
          projects: [{ projectKey: sessionA.projectPath, blueprints: [dirtyCh1], dirtyChapterNumbers: [1] }],
        }),
      },
      setDraftLedger: (key: string, content: string) =>
        useEditorStore.setState(state => ({ draftLedgers: { ...state.draftLedgers, [key]: content } })),
      setProjectEditorDirty: vi.fn(),
    } as never)

    const impact: CharacterRenameImpact = {
      renames: [{ characterId: 'c-1', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [1],
      syncedCharactersFieldCount: 1,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [],
        coreFields: [],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:character-roster-commit') {
        return {
          success: true,
          receipt: {
            operationId: 'op-legacy-ledger',
            payloadHash: 'e'.repeat(64),
            revision: 2,
            idempotent: false,
            snapshot: makeSnapshot('陆沉', 2),
            renameImpact: impact,
          },
        }
      }
      if (channel === 'db:blueprint-get-all') throw new Error('IPC_TEMP_UNAVAILABLE')
      throw new Error(`unexpected channel: ${channel}`)
    })

    useCharacterStore.getState().renameCharacter('c-1', '陆沉')
    await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

    const ledger = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
    const projectDraft = getChapterCardProjectDraft(ledger, sessionA.projectPath)
    expect(projectDraft?.blueprints[0]).toMatchObject({
      title: '旧账本未保存标题',
      characters: ['沈青', '陆沉', '新加人物'],
      povCharacter: '陆沉',
    })
  })
})
