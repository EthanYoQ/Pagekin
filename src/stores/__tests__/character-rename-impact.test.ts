import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHAPTER_CARD_TAB_ID,
  createEmptyChapterCardDraftLedger,
  getChapterCardProjectDraft,
  parseChapterCardDraftLedger,
  updateChapterCardProjectDraft,
} from '../../components/editor/chapter-card-draft-ledger'
import {
  loadDirectoryBlueprints,
  saveAllBlueprints,
  saveChapterBlueprint,
  type ChapterBlueprint,
} from '../../services/workflows/directory-workflow'
import { shown } from '../../i18n/__tests__/shown-locale'
import { globalEventBus } from '../../shared/event-bus'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import {
  acknowledgeBlueprintRenameRefresh,
  armBlueprintRenameReconcilerRetry,
  beginBlueprintRenameSync,
  clearFailedBlueprintRenameReconcilers,
  clearPendingBlueprintRenameSync,
  getPendingBlueprintRenameRefreshSnapshot,
  hasPendingBlueprintRenameRefresh,
  isBlueprintEditorLockedForRename,
  isBlueprintRenameSaveBlocked,
  markBlueprintEditorRefreshFailed,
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
      })
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.size).toBe(0)

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])
      expect(reconcile).toHaveBeenCalledTimes(1)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])
      expect(reconcile).toHaveBeenCalledTimes(1)
    } finally {
      clearPendingBlueprintRenameSync()
    }
  })

  it('多编辑器刷新失败时仅按编辑器 ID 记录失败：旁路 load 不清除 failedEditorIds，逐个确认后释放', () => {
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
      recordBlueprintRenameRefreshRequired(sessionA, reconcile, { keepWhenUnmounted: true })
      const revision = getPendingBlueprintRenameRefreshSnapshot()!.revision

      markBlueprintEditorRefreshFailed(sessionA, editorA.editorId, revision)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(editorA.editorId)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(editorB.editorId)).toBe(false)

      snapshots.length = 0
      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])

      expect(reconcile).toHaveBeenCalledTimes(1)
      expect(snapshots).toHaveLength(0)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(editorA.editorId)).toBe(true)
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, editorA.editorId, revision)
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.size).toBe(0)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.hasStaleMountedEditor).toBe(true)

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

  it('蓝图页卸载后连续执行「陆九→陆沉」与「沈青→陆九」改名，再加载蓝图不重放已消费映射，零角色丢失', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['陆九', '沈青'],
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
      characters: ['陆九', '沈青', '路人'],
      povCharacter: '沈青',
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
    useCharacterStore.setState({
      characters: [
        { ...EMPTY_CARD, characterId: 'c-1', name: '陆九', role: 'protagonist' },
        { ...EMPTY_CARD, characterId: 'c-2', name: '沈青', role: 'supporting' },
      ],
      selectedId: 'c-1',
    })

    const emptyRemnants = {
      blueprintProseChapters: [],
      coreFields: [],
      characterProfileCount: 0,
      finalizedChapters: [],
      draftChapters: [],
      continuityChapters: [],
    }
    const remoteAfter1: ChapterBlueprint = { ...savedCh1, characters: ['陆沉', '沈青'], povCharacter: '陆沉' }
    const remoteAfter2: ChapterBlueprint = { ...savedCh1, characters: ['陆沉', '陆九'], povCharacter: '陆沉' }

    invoke
      .mockResolvedValueOnce({
        success: true,
        receipt: {
          operationId: 'op-seq-1',
          payloadHash: '1'.repeat(64),
          revision: 2,
          idempotent: false,
          snapshot: {
            ...makeSnapshot('陆沉', 2),
            entries: [
              ...makeSnapshot('陆沉', 2).entries,
              { ...makeSnapshot('沈青', 2).entries[0]!, characterId: 'c-2', role: 'supporting' },
            ],
          },
          renameImpact: {
            renames: [{ characterId: 'c-1', previousName: '陆九', newName: '陆沉' }],
            approvedBlueprintReplacements: { 陆九: '陆沉' },
            syncedBlueprintChapters: [1],
            syncedCharactersFieldCount: 1,
            syncedPovFieldCount: 1,
            skippedAmbiguousBlueprintChapters: [],
            remnants: emptyRemnants,
          },
        },
      })
      .mockResolvedValueOnce([remoteAfter1])
      .mockResolvedValueOnce({
        success: true,
        receipt: {
          operationId: 'op-seq-2',
          payloadHash: '2'.repeat(64),
          revision: 3,
          idempotent: false,
          snapshot: {
            ...makeSnapshot('陆沉', 3),
            entries: [
              ...makeSnapshot('陆沉', 3).entries,
              { ...makeSnapshot('陆九', 3).entries[0]!, characterId: 'c-2', role: 'supporting' },
            ],
          },
          renameImpact: {
            renames: [{ characterId: 'c-2', previousName: '沈青', newName: '陆九' }],
            approvedBlueprintReplacements: { 沈青: '陆九' },
            syncedBlueprintChapters: [1],
            syncedCharactersFieldCount: 1,
            syncedPovFieldCount: 0,
            skippedAmbiguousBlueprintChapters: [],
            remnants: emptyRemnants,
          },
        },
      })
      .mockResolvedValueOnce([remoteAfter2])
      .mockResolvedValueOnce([remoteAfter2])

    useCharacterStore.getState().renameCharacter('c-1', '陆沉')
    await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

    useCharacterStore.getState().renameCharacter('c-2', '陆九')
    await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

    await loadDirectoryBlueprints(sessionA.projectPath, sessionA)

    const ledger = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
    const projectDraft = getChapterCardProjectDraft(ledger, sessionA.projectPath)
    expect(projectDraft?.blueprints[0]?.characters).toEqual(['陆沉', '陆九', '路人'])
    expect(projectDraft?.blueprints[0]?.povCharacter).toBe('陆九')
  })

  it('单轮链式改名（A→B, B→C）完成后再触发 loadDirectoryBlueprints，已消费映射不重放，[B, C, Extra] 不被折叠为 [C, Extra]', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '链式章',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['A', 'B'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: 'A',
      notes: '',
      notesUpdatedAt: '',
    }
    const dirtyCh1: ChapterBlueprint = { ...savedCh1, characters: ['A', 'B', 'Extra'], povCharacter: 'A' }
    const remoteCh1: ChapterBlueprint = { ...savedCh1, characters: ['B', 'C'], povCharacter: 'B' }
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

    const editor = registerMountedBlueprintEditor(sessionA)
    try {
      invoke
        .mockResolvedValueOnce({
          success: true,
          receipt: {
            operationId: 'op-chain-once',
            payloadHash: '3'.repeat(64),
            revision: 2,
            idempotent: false,
            snapshot: makeSnapshot('B', 2),
            renameImpact: {
              renames: [
                { characterId: 'c-1', previousName: 'A', newName: 'B' },
                { characterId: 'c-2', previousName: 'B', newName: 'C' },
              ],
              approvedBlueprintReplacements: { a: 'B', b: 'C' },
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
        .mockResolvedValueOnce([remoteCh1])
        .mockResolvedValueOnce([remoteCh1])

      useCharacterStore.getState().renameCharacter('c-1', 'B')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)
      await loadDirectoryBlueprints(sessionA.projectPath, sessionA)

      const ledger = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
      const projectDraft = getChapterCardProjectDraft(ledger, sessionA.projectPath)
      expect(projectDraft?.blueprints[0]?.characters).toEqual(['B', 'C', 'Extra'])
      expect(projectDraft?.blueprints[0]?.povCharacter).toBe('B')
    } finally {
      editor.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('reconcileBlueprintDraftForCharacterRename 在 remote.characters 与 local.characters 逐项相同时复用原引用', () => {
    const local = { chapterNumber: 1, characters: ['陆沉', '沈青'], povCharacter: '陆沉' }
    const saved = { chapterNumber: 1, characters: ['陆沉', '沈青'], povCharacter: '陆沉' }
    const remote = { chapterNumber: 1, characters: ['陆沉', '沈青'], povCharacter: '陆沉' }

    const result = reconcileBlueprintDraftForCharacterRename({ local, saved, remote })
    expect(result).toBe(local)
    expect(result.characters).toBe(local.characters)
  })

  it('在 db:blueprint-get-all 挂起未返回期间，写屏障立即拦截 saveChapterBlueprint 与 saveAllBlueprints 并抛出 BLUEPRINT_RENAME_REFRESH_REQUIRED', async () => {
    const savedCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '写屏障测试章',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['陆九', '沈青'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆九',
      notes: '',
      notesUpdatedAt: '',
    }
    const seededLedger = updateChapterCardProjectDraft(
      createEmptyChapterCardDraftLedger(),
      sessionA.projectPath,
      [{ ...savedCh1, title: '未保存修改' }],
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

    let resolveGetAll!: (value: ChapterBlueprint[]) => void
    const pendingGetAll = new Promise<ChapterBlueprint[]>(resolve => {
      resolveGetAll = resolve
    })
    invoke.mockImplementation((channel: string) => {
      if (channel === 'db:character-roster-commit') {
        return Promise.resolve({
          success: true,
          receipt: {
            operationId: 'op-hold-window',
            payloadHash: '4'.repeat(64),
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
      }
      if (channel === 'db:blueprint-get-all') return pendingGetAll
      return Promise.resolve({ success: true })
    })

    useCharacterStore.getState().renameCharacter('c-1', '陆沉')
    const savePromise = useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('db:blueprint-get-all', sessionA.projectPath, sessionA)
    })

    expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)
    expect(hasPendingBlueprintRenameRefresh(sessionB)).toBe(false)
    await expect(saveChapterBlueprint(savedCh1, sessionA.projectPath, sessionA, shown('zh-CN')))
      .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })
    await expect(saveAllBlueprints([savedCh1], sessionA.projectPath, sessionA, shown('zh-CN')))
      .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })
    expect(invoke.mock.calls.some(([ch]) => ch === 'db:blueprint-upsert' || ch === 'db:blueprint-upsert-many')).toBe(false)

    const reloadedCh1 = { ...savedCh1, characters: ['陆沉', '沈青'], povCharacter: '陆沉' }
    resolveGetAll([reloadedCh1])
    await savePromise

    expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(false)
    expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
    expect(isBlueprintRenameSaveBlocked(sessionB)).toBe(false)
    await expect(saveChapterBlueprint(savedCh1, sessionA.projectPath, sessionA, shown('zh-CN')))
      .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })

    onDirectoryBlueprintsLoaded(sessionA, [reloadedCh1])
    expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
    await expect(saveAllBlueprints([savedCh1], sessionA.projectPath, sessionA, shown('zh-CN')))
      .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })

    const editor = registerMountedBlueprintEditor(sessionA)
    try {
      onDirectoryBlueprintsLoaded(sessionA, [reloadedCh1])
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(false)
      await expect(saveChapterBlueprint(reloadedCh1, sessionA.projectPath, sessionA, shown('zh-CN'))).resolves.toBeUndefined()
    } finally {
      editor.unregister()
    }

    const releaseA = beginBlueprintRenameSync(sessionA)
    const releaseB = beginBlueprintRenameSync(sessionB)
    try {
      clearPendingBlueprintRenameSync(sessionA)
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(false)
      expect(hasPendingBlueprintRenameRefresh(sessionB)).toBe(true)
    } finally {
      releaseA()
      releaseB()
    }
  })

  it('蓝图页已卸载时完成角色改名：残留保存与后台旁路读取均不能解除保存锁，重挂载蓝图页加载后才放行保存', async () => {
    const staleCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '',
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
    const freshCh1: ChapterBlueprint = { ...staleCh1, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:character-roster-commit') {
        return {
          success: true,
          receipt: {
            operationId: 'op-unmounted-exit-barrier',
            payloadHash: '6'.repeat(64),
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
        }
      }
      if (channel === 'db:blueprint-get-all') return [freshCh1]
      return { success: true }
    })

    let remountedEditor: ReturnType<typeof registerMountedBlueprintEditor> | null = null
    try {
      useCharacterStore.getState().renameCharacter('c-1', '陆沉')
      await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      await expect(saveAllBlueprints([staleCh1], sessionA.projectPath, sessionA, shown('zh-CN')))
        .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })
      expect(invoke.mock.calls.some(([ch]) => ch === 'db:blueprint-upsert-many')).toBe(false)

      await loadDirectoryBlueprints(sessionA.projectPath, sessionA)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      await expect(saveAllBlueprints([staleCh1], sessionA.projectPath, sessionA, shown('zh-CN')))
        .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })

      remountedEditor = registerMountedBlueprintEditor(sessionA)
      await loadDirectoryBlueprints(sessionA.projectPath, sessionA)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(false)
      await expect(saveAllBlueprints([freshCh1], sessionA.projectPath, sessionA, shown('zh-CN'))).resolves.toBeUndefined()
      expect(invoke).toHaveBeenCalledWith('db:blueprint-upsert-many', [freshCh1], sessionA.projectPath, sessionA)
    } finally {
      remountedEditor?.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('后续普通保存角色不含 renameImpact 时保留现有未关闭的 renameImpact，直到关闭或新改名替换', async () => {
    const existingImpact: CharacterRenameImpact = {
      renames: [{ characterId: 'c-1', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [1],
      syncedCharactersFieldCount: 1,
      syncedPovFieldCount: 0,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [],
        coreFields: [],
        characterProfileCount: 1,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    useCharacterStore.setState({ renameImpact: { projectSession: sessionA, impact: existingImpact } } as never)

    invoke.mockResolvedValueOnce({
      success: true,
      receipt: {
        operationId: 'op-no-rename',
        payloadHash: '5'.repeat(64),
        revision: 2,
        idempotent: false,
        snapshot: makeSnapshot('陆九', 2),
      },
    })

    useCharacterStore.getState().updateField('c-1', 'notes', '补充背景')
    await useCharacterStore.getState().saveAll(sessionA.projectPath, sessionA)

    expect(useCharacterStore.getState().renameImpact).toEqual({ projectSession: sessionA, impact: existingImpact })
  })

  it('keepWhenUnmounted 为 false 的协调器执行一次后即被消费，后续加载不再重复回放', () => {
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
    const editor = registerMountedBlueprintEditor(sessionA)
    const reconcile = vi.fn()
    try {
      recordBlueprintRenameRefreshRequired(sessionA, reconcile, { keepWhenUnmounted: false })
      const revision = getPendingBlueprintRenameRefreshSnapshot()!.revision

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])
      expect(reconcile).toHaveBeenCalledTimes(1)
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)

      onDirectoryBlueprintsLoaded(sessionA, [remoteCh1])
      expect(reconcile).toHaveBeenCalledTimes(1)

      acknowledgeBlueprintRenameRefresh(sessionA, editor.editorId, revision)
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(false)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()
    } finally {
      editor.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('isBlueprintEditorLockedForRename 覆盖异步同步窗口与单编辑器过期集合并触发订阅通知', () => {
    const editorA = registerMountedBlueprintEditor(sessionA)
    const editorB = registerMountedBlueprintEditor(sessionA)
    const listener = vi.fn()
    const unsubscribe = subscribeBlueprintRenameRefresh(listener)
    try {
      expect(isBlueprintEditorLockedForRename(sessionA, editorA.editorId)).toBe(false)
      const release = beginBlueprintRenameSync(sessionA)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(isBlueprintEditorLockedForRename(sessionA, editorA.editorId)).toBe(true)
      expect(isBlueprintEditorLockedForRename(sessionB, editorA.editorId)).toBe(false)

      recordBlueprintRenameRefreshRequired(sessionA)
      const revision = getPendingBlueprintRenameRefreshSnapshot()!.revision
      expect(getPendingBlueprintRenameRefreshSnapshot()?.staleEditorIds.has(editorA.editorId)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.staleEditorIds.has(editorB.editorId)).toBe(true)

      release()
      expect(isBlueprintEditorLockedForRename(sessionA, editorA.editorId)).toBe(true)
      expect(isBlueprintEditorLockedForRename(sessionA, editorB.editorId)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, editorA.editorId, revision)
      expect(isBlueprintEditorLockedForRename(sessionA, editorA.editorId)).toBe(false)
      expect(isBlueprintEditorLockedForRename(sessionA, editorB.editorId)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, editorB.editorId, revision)
      expect(isBlueprintEditorLockedForRename(sessionA, editorB.editorId)).toBe(false)
    } finally {
      unsubscribe()
      editorA.unregister()
      editorB.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('keepWhenUnmounted 协调器连续抛错达上限后停止自动重跑，但仍保持保存屏障与失败快照，直到显式重试成功或显式恢复后才解除', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const freshCh1: ChapterBlueprint = {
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
    invoke.mockResolvedValue({ success: true })
    let attempts = 0
    let shouldFail = true
    let remountedEditor: ReturnType<typeof registerMountedBlueprintEditor> | null = null
    try {
      recordBlueprintRenameRefreshRequired(sessionA, () => {
        attempts += 1
        if (shouldFail) throw new Error('CORRUPT_LEDGER_STATE')
      }, { keepWhenUnmounted: true })

      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      remountedEditor = registerMountedBlueprintEditor(sessionA)

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: true,
        hasExhaustedReconciler: false,
      })
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      expect(isBlueprintEditorLockedForRename(sessionA, remountedEditor.editorId)).toBe(true)

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(2)
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: true,
        hasExhaustedReconciler: true,
      })
      expect(hasPendingBlueprintRenameRefresh(sessionA)).toBe(true)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      expect(isBlueprintEditorLockedForRename(sessionA, remountedEditor.editorId)).toBe(true)
      await expect(saveAllBlueprints([freshCh1], sessionA.projectPath, sessionA, shown('zh-CN')))
        .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })
      expect(invoke.mock.calls.some(([ch]) => ch === 'db:blueprint-upsert-many')).toBe(false)

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(2)
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)

      shouldFail = false
      armBlueprintRenameReconcilerRetry(sessionA)
      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(3)
      const revisionAfterRetry = getPendingBlueprintRenameRefreshSnapshot()!.revision
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: false,
        hasExhaustedReconciler: false,
      })
      acknowledgeBlueprintRenameRefresh(sessionA, remountedEditor.editorId, revisionAfterRetry)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(false)
      await expect(saveAllBlueprints([freshCh1], sessionA.projectPath, sessionA, shown('zh-CN'))).resolves.toBeUndefined()
    } finally {
      remountedEditor?.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('协调器失败后挂载编辑器不得凭普通确认解除锁，卸载也不丢弃已失败协调器，须显式清理失败项并重载确认后才放行保存', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const freshCh1: ChapterBlueprint = {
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
    invoke.mockResolvedValue({ success: true })
    const initialEditor = registerMountedBlueprintEditor(sessionA)
    let remountedEditor: ReturnType<typeof registerMountedBlueprintEditor> | null = null
    let attempts = 0
    try {
      recordBlueprintRenameRefreshRequired(sessionA, () => {
        attempts += 1
        throw new Error('PERSISTENT_LEDGER_ERROR')
      }, { keepWhenUnmounted: false })
      const revision = getPendingBlueprintRenameRefreshSnapshot()!.revision

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)

      acknowledgeBlueprintRenameRefresh(sessionA, initialEditor.editorId, revision)
      expect(isBlueprintEditorLockedForRename(sessionA, initialEditor.editorId)).toBe(true)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.staleEditorIds.has(initialEditor.editorId)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(initialEditor.editorId)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.hasFailedReconciler).toBe(true)

      initialEditor.unregister()
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: true,
        hasExhaustedReconciler: false,
      })
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(2)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: true,
        hasExhaustedReconciler: true,
      })

      remountedEditor = registerMountedBlueprintEditor(sessionA)
      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(2)
      expect(isBlueprintEditorLockedForRename(sessionA, remountedEditor.editorId)).toBe(true)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)

      markBlueprintEditorRefreshFailed(sessionA, remountedEditor.editorId)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(remountedEditor.editorId)).toBe(true)

      clearFailedBlueprintRenameReconcilers(sessionA)
      expect(isBlueprintEditorLockedForRename(sessionA, remountedEditor.editorId)).toBe(true)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: false,
        hasExhaustedReconciler: false,
        hasStaleMountedEditor: true,
      })
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.size).toBe(0)

      const recoveryRevision = getPendingBlueprintRenameRefreshSnapshot()!.revision
      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      acknowledgeBlueprintRenameRefresh(sessionA, remountedEditor.editorId, recoveryRevision)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(false)
      await expect(saveAllBlueprints([freshCh1], sessionA.projectPath, sessionA, shown('zh-CN'))).resolves.toBeUndefined()
    } finally {
      initialEditor.unregister()
      remountedEditor?.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('卸载保留失败协调器后再发生 keepWhenUnmounted=false 二次改名：版本号保持对齐，重挂载重试成功后解锁且放行保存', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const freshCh1: ChapterBlueprint = {
      chapterNumber: 1,
      title: '旧港码头',
      role: 'opening',
      purpose: '',
      keyEvents: '',
      characters: ['沈青', '陆渊'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆渊',
      notes: '',
      notesUpdatedAt: '',
    }
    invoke.mockResolvedValue({ success: true })
    const initialEditor = registerMountedBlueprintEditor(sessionA)
    let remountedEditor: ReturnType<typeof registerMountedBlueprintEditor> | null = null
    let shouldFail = true
    let attempts = 0
    const unmountedSecondReconciler = vi.fn()
    try {
      recordBlueprintRenameRefreshRequired(sessionA, () => {
        attempts += 1
        if (shouldFail) throw new Error('TRANSIENT_LEDGER_ERROR')
      }, { keepWhenUnmounted: false })
      const firstRevision = getPendingBlueprintRenameRefreshSnapshot()!.revision

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)

      initialEditor.unregister()
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        revision: firstRevision,
        hasFailedReconciler: true,
      })

      recordBlueprintRenameRefreshRequired(sessionA, unmountedSecondReconciler, { keepWhenUnmounted: false })
      const secondRevision = getPendingBlueprintRenameRefreshSnapshot()!.revision
      expect(secondRevision).toBeGreaterThan(firstRevision)

      remountedEditor = registerMountedBlueprintEditor(sessionA)
      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(2)
      expect(unmountedSecondReconciler).not.toHaveBeenCalled()
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        revision: secondRevision,
        hasExhaustedReconciler: true,
      })
      expect(isBlueprintEditorLockedForRename(sessionA, remountedEditor.editorId)).toBe(true)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)

      markBlueprintEditorRefreshFailed(sessionA, remountedEditor.editorId, secondRevision)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(remountedEditor.editorId)).toBe(true)
      acknowledgeBlueprintRenameRefresh(sessionA, remountedEditor.editorId, secondRevision)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(remountedEditor.editorId)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.staleEditorIds.has(remountedEditor.editorId)).toBe(true)

      shouldFail = false
      armBlueprintRenameReconcilerRetry(sessionA)
      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(3)
      const retriedSnapshot = getPendingBlueprintRenameRefreshSnapshot()
      expect(retriedSnapshot).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: false,
        hasExhaustedReconciler: false,
        hasStaleMountedEditor: true,
      })
      expect(retriedSnapshot!.revision).toBeGreaterThan(secondRevision)
      expect(retriedSnapshot!.failedEditorIds.has(remountedEditor.editorId)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, remountedEditor.editorId, secondRevision)
      expect(isBlueprintEditorLockedForRename(sessionA, remountedEditor.editorId)).toBe(true)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, remountedEditor.editorId, retriedSnapshot!.revision)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()
      expect(isBlueprintEditorLockedForRename(sessionA, remountedEditor.editorId)).toBe(false)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(false)
      await expect(saveAllBlueprints([freshCh1], sessionA.projectPath, sessionA, shown('zh-CN'))).resolves.toBeUndefined()
    } finally {
      initialEditor.unregister()
      remountedEditor?.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('协调器首次失败后后台重试成功时推进 revision，拒绝在途旧 revision 提前解锁并仅在采纳新 revision 后放行保存', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const freshCh1: ChapterBlueprint = {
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
    invoke.mockResolvedValue({ success: true })
    const editor = registerMountedBlueprintEditor(sessionA)
    let attempts = 0
    try {
      recordBlueprintRenameRefreshRequired(sessionA, () => {
        attempts += 1
        if (attempts === 1) throw new Error('TRANSIENT_LEDGER_ERROR')
      }, { keepWhenUnmounted: true })
      const initialRevision = getPendingBlueprintRenameRefreshSnapshot()!.revision

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toMatchObject({
        projectSession: sessionA,
        revision: initialRevision,
        hasFailedReconciler: true,
        hasStaleMountedEditor: true,
      })

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(2)
      const reconciledSnapshot = getPendingBlueprintRenameRefreshSnapshot()
      expect(reconciledSnapshot).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: false,
        hasExhaustedReconciler: false,
        hasStaleMountedEditor: true,
      })
      expect(reconciledSnapshot!.revision).toBeGreaterThan(initialRevision)

      acknowledgeBlueprintRenameRefresh(sessionA, editor.editorId, initialRevision)
      expect(isBlueprintEditorLockedForRename(sessionA, editor.editorId)).toBe(true)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(true)
      await expect(saveAllBlueprints([freshCh1], sessionA.projectPath, sessionA, shown('zh-CN')))
        .rejects.toMatchObject({ code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED' })

      acknowledgeBlueprintRenameRefresh(sessionA, editor.editorId, reconciledSnapshot!.revision)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()
      expect(isBlueprintEditorLockedForRename(sessionA, editor.editorId)).toBe(false)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(false)
      await expect(saveAllBlueprints([freshCh1], sessionA.projectPath, sessionA, shown('zh-CN'))).resolves.toBeUndefined()
    } finally {
      editor.unregister()
      clearPendingBlueprintRenameSync()
    }
  })

  it('协调器活跃时拒绝解锁须保留 failedEditorIds，后台重试清空协调器后仍保持可见失败标记直至编辑器采纳新 revision', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const freshCh1: ChapterBlueprint = {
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
    invoke.mockResolvedValue({ success: true })
    const editor = registerMountedBlueprintEditor(sessionA)
    let attempts = 0
    try {
      recordBlueprintRenameRefreshRequired(sessionA, () => {
        attempts += 1
        if (attempts === 1) throw new Error('TRANSIENT_LEDGER_ERROR')
      }, { keepWhenUnmounted: true })
      const initialRevision = getPendingBlueprintRenameRefreshSnapshot()!.revision

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      acknowledgeBlueprintRenameRefresh(sessionA, editor.editorId, initialRevision)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.staleEditorIds.has(editor.editorId)).toBe(true)
      expect(getPendingBlueprintRenameRefreshSnapshot()?.failedEditorIds.has(editor.editorId)).toBe(true)

      onDirectoryBlueprintsLoaded(sessionA, [freshCh1])
      expect(attempts).toBe(2)
      const afterBackgroundSuccess = getPendingBlueprintRenameRefreshSnapshot()
      expect(afterBackgroundSuccess).toMatchObject({
        projectSession: sessionA,
        hasFailedReconciler: false,
        hasExhaustedReconciler: false,
        hasStaleMountedEditor: true,
      })
      expect(afterBackgroundSuccess!.revision).toBeGreaterThan(initialRevision)
      expect(afterBackgroundSuccess!.staleEditorIds.has(editor.editorId)).toBe(true)
      expect(afterBackgroundSuccess!.failedEditorIds.has(editor.editorId)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, editor.editorId, initialRevision)
      expect(isBlueprintEditorLockedForRename(sessionA, editor.editorId)).toBe(true)

      acknowledgeBlueprintRenameRefresh(sessionA, editor.editorId, afterBackgroundSuccess!.revision)
      expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()
      expect(isBlueprintEditorLockedForRename(sessionA, editor.editorId)).toBe(false)
      expect(isBlueprintRenameSaveBlocked(sessionA)).toBe(false)
    } finally {
      editor.unregister()
      clearPendingBlueprintRenameSync()
    }
  })
})
