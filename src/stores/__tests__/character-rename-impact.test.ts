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
import {
  acknowledgeBlueprintRenameRefresh,
  clearPendingBlueprintRenameSync,
  getPendingBlueprintRenameRefreshSnapshot,
  hasPendingBlueprintRenameRefresh,
  onDirectoryBlueprintsLoadFailed,
  onDirectoryBlueprintsLoaded,
  recordBlueprintRenameRefreshRequired,
  registerMountedBlueprintEditor,
  subscribeBlueprintRenameRefresh,
} from '../../shared/blueprint-rename-refresh'
import {
  reconcileBlueprintDraftForCharacterRename,
  type CharacterRenameImpact,
  type CharacterRosterCommitReceipt,
  type CharacterRosterSnapshot,
} from '../../shared/character-roster'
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
      approvedBlueprintReplacements: { 陆九: '陆沉' },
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
      approvedBlueprintReplacements: { 陆九: '陆沉' },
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
      approvedBlueprintReplacements: { 陆九: '陆沉' },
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
      approvedBlueprintReplacements: { 陆九: '陆沉' },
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

  it('部分歧义回执下严格按后端 approvedBlueprintReplacements 替换，绝不把被拒绝的 X->Y 应用到脏草稿 [X, Z, Extra]', () => {
    const saved = { chapterNumber: 1, characters: ['X', 'Z'], povCharacter: 'X' }
    const remote = { chapterNumber: 1, characters: ['X'], povCharacter: 'X' }
    const local = { chapterNumber: 1, characters: ['X', 'Z', 'Extra'], povCharacter: 'X' }

    const reconciled = reconcileBlueprintDraftForCharacterRename({
      local,
      saved,
      remote,
      approvedReplacements: { z: 'X' },
    })

    expect(reconciled.characters).toEqual(['X', 'Extra'])
    expect(reconciled.povCharacter).toBe('X')

    const disjoint = reconcileBlueprintDraftForCharacterRename({
      local,
      saved,
      remote: { chapterNumber: 1, characters: ['X', 'W'], povCharacter: 'X' },
      approvedReplacements: { z: 'W' },
    })

    expect(disjoint.characters).toEqual(['X', 'W', 'Extra'])
    expect(disjoint.povCharacter).toBe('X')
  })

  it('历史旧名去重导致 saved 与 remote 长度不等时，仍按后端权威替换表把 [Old, New, Extra] 协调为 [New, Extra]', () => {
    const saved = { chapterNumber: 1, characters: ['Old', 'New'], povCharacter: 'Old' }
    const remote = { chapterNumber: 1, characters: ['New'], povCharacter: 'New' }
    const local = { chapterNumber: 1, characters: ['Old', 'New', 'Extra'], povCharacter: 'Old' }

    const reconciled = reconcileBlueprintDraftForCharacterRename({
      local,
      saved,
      remote,
      approvedReplacements: { mid: 'New', old: 'New' },
    })

    expect(reconciled.characters).toEqual(['New', 'Extra'])
    expect(reconciled.povCharacter).toBe('New')
  })

  it('旧名仅存在于未保存蓝图草稿且 syncedBlueprintChapters 为空时，仍协调账本内所有脏章节并触发刷新', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '原蓝图不含陆九',
      keyEvents: '',
      characters: ['沈青'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '沈青',
      notes: '',
      notesUpdatedAt: '',
    }
    const dirtyCh1: ChapterBlueprint = {
      ...savedCh1,
      title: '本地加入陆九的章',
      characters: ['沈青', '陆九'],
      povCharacter: '陆九',
    }
    const dirtyCh5: ChapterBlueprint = {
      ...savedCh1,
      chapterNumber: 5,
      title: '尚未落盘的新章',
      characters: ['陆九', '路人甲'],
      povCharacter: '陆九',
    }
    const seededLedger = updateChapterCardProjectDraft(
      createEmptyChapterCardDraftLedger(),
      sessionA.projectPath,
      [dirtyCh1, dirtyCh5],
      new Set([1, 5]),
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
      approvedBlueprintReplacements: { 陆九: '陆沉' },
      syncedBlueprintChapters: [],
      syncedCharactersFieldCount: 0,
      syncedPovFieldCount: 0,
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
    invoke.mockResolvedValueOnce({
      success: true,
      receipt: {
        operationId: 'op-local-only-draft',
        payloadHash: 'f'.repeat(64),
        revision: 2,
        idempotent: false,
        snapshot: makeSnapshot('陆沉', 2),
        renameImpact: impact,
      },
    })

    const refreshed: string[][] = []
    const off = globalEventBus.on('REFRESH_RESOURCE', payload => {
      refreshed.push([...payload.resources])
    })
    try {
      useCharacterStore.getState().renameCharacter('c-1', '陆沉')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

      expect(refreshed).toEqual([['blueprints']])
      const ledger = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
      const projectDraft = getChapterCardProjectDraft(ledger, sessionA.projectPath)
      expect(projectDraft?.dirtyChapterNumbers).toEqual([1, 5])
      expect(projectDraft?.blueprints[0]).toMatchObject({
        chapterNumber: 1,
        title: '本地加入陆九的章',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
      expect(projectDraft?.blueprints[1]).toMatchObject({
        chapterNumber: 5,
        title: '尚未落盘的新章',
        characters: ['陆沉', '路人甲'],
        povCharacter: '陆沉',
      })
    } finally {
      off()
    }
  })

  it('syncedBlueprintChapters 为空且未保存蓝图草稿未命中旧名时，不发出多余的 blueprints 刷新', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['沈青'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '沈青',
      notes: '',
      notesUpdatedAt: '',
    }
    const seededLedger = updateChapterCardProjectDraft(
      createEmptyChapterCardDraftLedger(),
      sessionA.projectPath,
      [{ ...savedCh1, title: '只改了标题' }],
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

    invoke.mockResolvedValueOnce({
      success: true,
      receipt: {
        operationId: 'op-local-no-hit',
        payloadHash: '0'.repeat(64),
        revision: 2,
        idempotent: false,
        snapshot: makeSnapshot('陆沉', 2),
        renameImpact: {
          renames: [{ characterId: 'c-1', previousName: '陆九', newName: '陆沉' }],
          approvedBlueprintReplacements: { 陆九: '陆沉' },
          syncedBlueprintChapters: [],
          syncedCharactersFieldCount: 0,
          syncedPovFieldCount: 0,
          skippedAmbiguousBlueprintChapters: [],
          remnants: {
            blueprintProseChapters: [],
            coreFields: [],
            characterProfileCount: 0,
            finalizedChapters: [],
            draftChapters: [],
            continuityChapters: [],
          },
        },
      },
    })

    const refreshed: string[][] = []
    const off = globalEventBus.on('REFRESH_RESOURCE', payload => {
      refreshed.push([...payload.resources])
    })
    try {
      useCharacterStore.getState().renameCharacter('c-1', '陆沉')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)
      expect(refreshed).toEqual([])
    } finally {
      off()
    }
  })

  it('已挂载蓝图页签在改名后直接关闭卸载时立即清空待同步状态，不改写后续合法新建草稿中的旧名', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '码头碰头',
      keyEvents: '',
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
    const remoteCh1: ChapterBlueprint = {
      ...savedCh1,
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    }
    useEditorStore.setState({
      tabs: [],
      draftLedgers: {},
      setDraftLedger: (key: string, content: string) =>
        useEditorStore.setState(state => ({ draftLedgers: { ...state.draftLedgers, [key]: content } })),
      setProjectEditorDirty: vi.fn(),
    } as never)

    const editor = registerMountedBlueprintEditor(sessionA)
    try {
      invoke.mockResolvedValueOnce({
        success: true,
        receipt: {
          operationId: 'op-close-tab',
          payloadHash: '1'.repeat(64),
          revision: 2,
          idempotent: false,
          snapshot: makeSnapshot('陆沉', 2),
          renameImpact: {
            renames: [{ characterId: 'c-1', previousName: '陆九', newName: '陆沉' }],
            approvedBlueprintReplacements: { 陆九: '陆沉' },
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
          },
        },
      })

      useCharacterStore.getState().renameCharacter('c-1', '陆沉')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.hasStaleMountedEditor).toBe(true)

      editor.unregister()

      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(false)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()

      const laterDraft: ChapterBlueprint = {
        ...remoteCh1,
        title: '后续新建草稿',
        characters: ['沈青', '陆九'],
        povCharacter: '陆九',
      }
      const seededLedger = updateChapterCardProjectDraft(
        createEmptyChapterCardDraftLedger(),
        sessionA.projectPath,
        [laterDraft],
        new Set([1]),
        new Map([[1, remoteCh1]]),
      )
      useEditorStore.setState({
        draftLedgers: { [CHAPTER_CARD_TAB_ID]: JSON.stringify(seededLedger) },
      } as never)

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])

      const ledger = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
      const projectDraft = getChapterCardProjectDraft(ledger, sessionA.projectPath)
      expect(projectDraft?.blueprints[0]).toMatchObject({
        title: '后续新建草稿',
        characters: ['沈青', '陆九'],
        povCharacter: '陆九',
      })
    } finally {
      editor.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('无已挂载编辑器时保留一次性远端协调并在首次加载后立即消费清零，绝不重复执行第二次', () => {
    const remoteCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['沈青', '陆沉'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆沉',
      notes: '',
      notesUpdatedAt: '',
    }
    const reconcile = vi.fn()
    try {
      recordBlueprintRenameRefreshRequired(sessionA, reconcile)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        hasStaleMountedEditor: false,
        refreshFailed: false,
      })

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])
      expect(reconcile).toHaveBeenCalledTimes(1)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])
      expect(reconcile).toHaveBeenCalledTimes(1)
    } finally {
      clearPendingBlueprintRenameSync()
    }
  })

  it('多编辑器刷新失败后重载成功：复位 refreshFailed、发布新快照、只消费一次协调闭包，并继续保护尚未确认的另一编辑器', () => {
    const remoteCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['沈青', '陆沉'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆沉',
      notes: '',
      notesUpdatedAt: '',
    }
    const editorA = registerMountedBlueprintEditor(sessionA)
    const editorB = registerMountedBlueprintEditor(sessionA)
    const reconcile = vi.fn()
    const snapshots: Array<ReturnType<typeof getPendingBlueprintRenameRefreshSnapshot>> = []
    const unsubscribe = subscribeBlueprintRenameRefresh(() => {
      snapshots.push(getPendingBlueprintRenameRefreshSnapshot())
    })
    try {
      recordBlueprintRenameRefreshRequired(sessionA, reconcile)
      const revision = getPendingBlueprintRenameRefreshSnapshot()!.revision

      onDirectoryBlueprintsLoadFailed(sessionA)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        revision,
        refreshFailed: true,
        hasStaleMountedEditor: true,
      })

      snapshots.length = 0
      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])

      expect(reconcile).toHaveBeenCalledTimes(1)
      expect(snapshots).toHaveLength(1)
      expect(snapshots[0]).toMatchObject({
        revision,
        refreshFailed: false,
        hasStaleMountedEditor: true,
      })
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, editorA.editorId, revision)
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        revision,
        refreshFailed: false,
        hasStaleMountedEditor: true,
      })

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])
      expect(reconcile).toHaveBeenCalledTimes(1)

      acknowledgeBlueprintRenameRefresh(sessionA, editorB.editorId, revision)
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(false)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()
    } finally {
      unsubscribe()
      editorA.unregister()
      editorB.unregister()
      clearPendingBlueprintRenameSync()
    }
  })
})
