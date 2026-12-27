import { beforeEach, describe, expect, it, vi } from 'vitest'

import { isChapterViewTab, isProseDocumentTab } from '../../components/stage/chapter/chapter-tab-routing'
import { selectCopy, translate, type LocalizedText } from '../../i18n/core'
import { SUPPORTED_LOCALES } from '../../i18n/types'
import { isChapterAnnotationCopyName, staleAnnotationCopyName, unsavedCopyName } from '../unsaved-copy-text'
import type { ProjectData } from '../../shared/ipc-channels'
import { buildUnsavedEdits, type LedgerEntry, type UnsavedEdits } from '../../shared/unsaved-edits'
import { makeChapterDraftEphemeralTarget, useChapterEphemeralDraftStore } from '../chapter-ephemeral-draft-store'
import { saveDirtyEditorChangesForExit, useEditorStore } from '../editor-store'
import { useLocaleStore } from '../locale-store'
import {
  claimUnsavedEdits,
  flushUnsavedEdits,
  hasUnsettledUnsavedEditsRelease,
  releaseUnsavedEditsProject,
  stopUnsavedEditsMirror,
} from '../unsaved-edits-mirror'
import { readUnsavedEditsToRestore, restoreUnsavedEdits } from '../unsaved-edits-restore'

const { answer } = vi.hoisted(() => ({ answer: vi.fn() }))
vi.mock('../../services/ipc-client', () => ({
  ipc: { invoke: answer, invokeWithProjectSession: (_session: unknown, channel: string, ...args: unknown[]) => answer(channel, ...args) },
}))

const SESSION = { projectId: 'book', projectPath: 'C:\\novels\\灯塔', leaseId: 'lease' }
const CONFIG = { genre: '悬疑', narrativePOV: 'first_person', coreOutline: '旧大纲' }
const PROJECT = { path: SESSION.projectPath, novelConfig: CONFIG } as unknown as ProjectData
let saved: Record<string, unknown>

async function restore(edits: Partial<UnsavedEdits>) {
  saved['unsaved-edits:read'] = { version: 1, tabs: [], ledgers: [], ...edits }
  const pending = await readUnsavedEditsToRestore(PROJECT, SESSION)
  const restored = restoreUnsavedEdits(pending)
  restored.openTabs()
  return restored
}
const ledger = (key: string) => JSON.parse(useEditorStore.getState().draftLedgers[key]).projects as LedgerEntry[]

beforeEach(() => {
  stopUnsavedEditsMirror()
  saved = { 'db:draft-get-full': null, 'db:project-core-get': { premise: '旧前提' } }
  answer.mockReset()
  answer.mockImplementation(async (channel: string) => {
    if (!(channel in saved)) throw new Error(`unexpected ${channel}`)
    return saved[channel]
  })
  useLocaleStore.setState({ locale: 'zh-CN', text: translate.bind(null, 'zh-CN') as never })
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

describe('把留存放回编辑器', () => {
  it('架构接回可编辑的标签，删掉的稿子给只读副本，显示第一个', async () => {
    await restore({ tabs: [
      { kind: 'resource', uri: 'ai-novel://core/premise', name: '故事前提', content: '新前提', savedContent: '旧前提' },
      { kind: 'resource', uri: 'ai-novel://draft/9', name: '第 9 章', content: '删掉的稿子', savedContent: '旧' },
    ] })
    const { tabs, activeTabId } = useEditorStore.getState()
    expect(tabs).toEqual([
      expect.objectContaining({ type: 'arch-file', filePath: 'ai-novel://core/premise', content: '新前提', savedContent: '旧前提', dirty: true }),
      expect.objectContaining({ type: 'chapter', name: '第 9 章 · 未保存副本', content: '删掉的稿子', dirty: true, unsavedCopy: true }),
    ])
    expect(activeTabId).toBe(tabs[0].id)
    expect(isProseDocumentTab(tabs[1]) && !isChapterViewTab(tabs[1])).toBe(true)
  })

  it('副本留着不管，再次崩溃后还在，名字不会越加越长', async () => {
    await restore({ tabs: [{ kind: 'copy', name: '资料', content: '没存的资料' }] })
    const again = buildUnsavedEdits({ projectKeys: new Set([SESSION.projectPath]), tabs: useEditorStore.getState().tabs, ledgers: {}, rosterRevisions: new Map() })
    useEditorStore.setState({ tabs: [], activeTabId: null })
    await restore(again!)
    expect(useEditorStore.getState().tabs).toEqual([expect.objectContaining({ name: '资料 · 未保存副本', content: '没存的资料', dirty: true })])
  })

  it('有副本时不能保存并退出，说清要先复制再关闭', async () => {
    await restore({ tabs: [{ kind: 'copy', name: '资料', content: '没存的资料' }] })
    await expect(saveDirtyEditorChangesForExit(SESSION.projectPath)).rejects.toMatchObject({
      message: expect.stringContaining('是未保存副本，不能保存'),
    })
  })

  it.each([
    ['config', '设定', { baseValue: CONFIG, draftValue: { ...CONFIG, genre: '奇幻' } }],
    ['character-editor-drafts', '角色名单', { baseValue: [], draftValue: [{ name: '林岚' }] }],
    ['chapter-card-editor', '蓝图', { blueprints: [{ chapterNumber: 2, title: '新增的章' }], dirtyChapterNumbers: [2] }],
  ] as const)('接回后还没打开那一页就保存并退出，说清去哪一页保存：%s', async (key, name, entry) => {
    const revisions = { rosterRevision: 7, identityRevision: 2 }
    saved['db:character-roster-read'] = { revision: 7, identityRevision: 2, status: 'ready', entries: [] }
    saved['db:blueprint-get-all'] = []
    await restore({ ledgers: [{ key, entry, revisions } as never] })
    await expect(saveDirtyEditorChangesForExit(SESSION.projectPath)).rejects.toMatchObject({ message: expect.stringContaining(`打开${name}保存`) })
  })

  it('设定和角色接回账本，不动别的作品，修订号一并带回', async () => {
    const other = { projectKey: 'D:\\别的', baseValue: 1, draftValue: 2 }
    useEditorStore.setState({ draftLedgers: { config: JSON.stringify({ version: 1, projects: [other] }) } })
    saved['db:character-roster-read'] = { revision: 7, identityRevision: 2, status: 'ready', entries: [] }
    const config = { baseValue: CONFIG, draftValue: { ...CONFIG, genre: '奇幻' } }
    const roster = { baseValue: [], draftValue: [{ name: '林岚' }] }
    const revisions = { rosterRevision: 7, identityRevision: 2 }
    const restored = await restore({ ledgers: [{ key: 'config', entry: config }, { key: 'character-editor-drafts', entry: roster, revisions }] })
    expect(ledger('config')).toEqual([other, { ...config, projectKey: SESSION.projectPath }])
    expect(ledger('character-editor-drafts')).toEqual([{ ...roster, projectKey: SESSION.projectPath }])
    expect(restored).toMatchObject({ config: { genre: '奇幻' }, rosterRevisions: revisions })
    expect(useEditorStore.getState().tabs).toEqual([])
  })

  it('原值变了的设定、角色、蓝图各给一份只列改动的副本', async () => {
    const card = { characterId: 'a', name: '林岚', role: 'protagonist', age: '20', relationships: '', currentState: { location: '旧港' } }
    saved['db:character-roster-read'] = { revision: 9, identityRevision: 2, status: 'ready', entries: [] }
    saved['db:blueprint-get-all'] = [{ chapterNumber: 2, title: '别处改的' }]
    await restore({ ledgers: [
      { key: 'config', entry: { baseValue: { ...CONFIG, genre: '武侠' }, draftValue: { ...CONFIG, genre: '奇幻', narrativePOV: 'multi_pov', creativeStrategy: 'deep-planning', coreOutline: 'auto' } } },
      { key: 'character-editor-drafts', entry: { baseValue: [card, { characterId: 'b', name: '沈砺' }], draftValue: [{ ...card, age: '21', relationships: JSON.stringify([{ target: '沈砺', targetCharacterId: 'b', relation: '关系类型：朋友；手写细节' }]), currentState: { location: '灯室' } }, { name: '新来的', age: '9', relationships: '{"师父":"沈砺"}' }] }, revisions: { rosterRevision: 7, identityRevision: 2 } },
      { key: 'chapter-card-editor', entry: {
        blueprints: [{ chapterNumber: 1, title: '没动过' }, { chapterNumber: 2, title: '我的题', characters: ['林岚', '沈砺'], startState: '门外' }], dirtyChapterNumbers: [2],
        savedBlueprints: [{ chapterNumber: 2, title: '旧题', characters: ['林岚'] }],
      } },
    ] })
    expect(useEditorStore.getState().draftLedgers).toEqual({})
    expect(useEditorStore.getState().tabs.map(({ name, content }) => [name, content])).toEqual([
      ['设定 · 未保存副本', '类型：奇幻\n叙事视角：多视角轮换\n核心大纲：auto\n创作策略：深度规划'],
      ['角色名单 · 未保存副本', '林岚\n年龄：21\n关系网：沈砺：关系类型：朋友；手写细节\n位置：灯室\n\n新来的\n姓名：新来的\n年龄：9\n关系网：{"师父":"沈砺"}\n\n沈砺\n已删除'],
      ['蓝图 · 未保存副本', '第 2 章\n章节标题：我的题\n出场人物：林岚、沈砺\n本章起点：门外'],
    ])
  })

  it('一处读不出来只有那一处给副本，其他照常接回', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    delete saved['db:draft-get-full']
    await restore({
      tabs: [
        { kind: 'resource', uri: 'ai-novel://draft/3', name: '第 3 章', content: '没存的', savedContent: '旧' },
        { kind: 'resource', uri: 'ai-novel://core/premise', name: '故事前提', content: '新前提', savedContent: '旧前提' },
      ],
      ledgers: [
        { key: 'config', entry: { baseValue: CONFIG, draftValue: { ...CONFIG, genre: '奇幻' } } },
        { key: 'character-editor-drafts', entry: { baseValue: [], draftValue: [{ name: '林岚' }] }, revisions: { rosterRevision: 7, identityRevision: 2 } },
        { key: 'chapter-card-editor', entry: { blueprints: [{ chapterNumber: 2, title: '新增的章' }], dirtyChapterNumbers: [2] } },
      ],
    })
    expect(useEditorStore.getState().tabs.map(({ name, unsavedCopy }) => [name, unsavedCopy === true])).toEqual([
      ['第 3 章 · 未保存副本', true], ['故事前提', false], ['角色名单 · 未保存副本', true], ['蓝图 · 未保存副本', true],
    ])
    expect(ledger('config')).toHaveLength(1)
    expect(logged).toHaveBeenCalledTimes(3)
    logged.mockRestore()
  })

  it('稿子已经定稿，留存给副本，不接回可编辑的标签', async () => {
    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'finalized', content: '旧' }
    await restore({ tabs: [{ kind: 'resource', uri: 'ai-novel://draft/3', name: '第 3 章', content: '没存的', savedContent: '旧' }] })
    expect(useEditorStore.getState().tabs).toEqual([expect.objectContaining({ unsavedCopy: true, content: '没存的' })])
  })

  it('已经开着的同一篇不会被盖掉，留存给副本', async () => {
    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'draft', content: '旧' }
    const uri = 'ai-novel://draft/3'
    useEditorStore.getState().openFile({ id: uri, name: '第 3 章', type: 'chapter', filePath: uri, content: '正在写的', savedContent: '旧', dirty: true, projectKey: SESSION.projectPath })
    await restore({ tabs: [{ kind: 'resource', uri, name: '第 3 章', content: '上次没存的', savedContent: '旧' }] })
    expect(useEditorStore.getState().tabs.map(tab => tab.content)).toEqual(['正在写的', '上次没存的'])
  })

  it('干净草稿仅有未执行批注：重开后直接回填到章节临时批注槽位，不额外开脏页签', async () => {
    const doc = '雨从傍晚开始没停过。\n\n他第三次展开信纸。'
    const ann = { id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢起笔节奏' }
    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'draft', content: doc }

    await restore({
      chapterAnnotations: [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [ann] }],
    })

    const target = makeChapterDraftEphemeralTarget(SESSION, 3, 3)!
    expect(useEditorStore.getState().tabs).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target, doc)).toEqual([ann])
    expect(useChapterEphemeralDraftStore.getState().getStaleAnnotationWarning(target)).toBeNull()
  })

  it('脏草稿加批注跨重启恢复：同时接回脏页签与全部批注', async () => {
    const savedDoc = '雨从傍晚开始没停过。'
    const dirtyDoc = '雨从傍晚开始没停过。\n\n他第三次展开信纸。'
    const ann = { id: 'a2', from: dirtyDoc.indexOf('他第三次展开信纸。'), to: dirtyDoc.length, selectedText: '他第三次展开信纸。', instruction: '补出字迹' }
    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'draft', content: savedDoc }

    await restore({
      tabs: [{ kind: 'resource', uri: 'ai-novel://draft/3', name: '第 3 章', content: dirtyDoc, savedContent: savedDoc }],
      chapterAnnotations: [{ draftId: 3, chapterNumber: 3, docText: dirtyDoc, savedContent: savedDoc, annotations: [ann] }],
    })

    const target = makeChapterDraftEphemeralTarget(SESSION, 3, 3)!
    expect(useEditorStore.getState().tabs).toEqual([
      expect.objectContaining({ filePath: 'ai-novel://draft/3', content: dirtyDoc, savedContent: savedDoc, dirty: true }),
    ])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target, dirtyDoc)).toEqual([ann])
  })

  it('外部改稿导致部分批注失效：可唯一重锚的回填，失效的记录警告并打开只读未保存副本，不静默丢弃', async () => {
    const oldDoc = '雨从傍晚开始没停过。\n\n他第三次展开信纸。'
    const externalDoc = '新增开场。\n\n雨从傍晚开始没停过。\n\n信纸已被彻底烧毁。'
    const a1 = { id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢节奏' }
    const a2 = { id: 'a2', from: oldDoc.indexOf('他第三次展开信纸。'), to: oldDoc.length, selectedText: '他第三次展开信纸。', instruction: '写出字迹' }
    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'draft', content: externalDoc }

    await restore({
      chapterAnnotations: [{ draftId: 3, chapterNumber: 3, docText: oldDoc, savedContent: oldDoc, annotations: [a1, a2] }],
    })

    const target = makeChapterDraftEphemeralTarget(SESSION, 3, 3)!
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target, externalDoc)).toEqual([{
      ...a1,
      from: externalDoc.indexOf('雨从傍晚开始没停过。'),
      to: externalDoc.indexOf('雨从傍晚开始没停过。') + 10,
    }])
    expect(useChapterEphemeralDraftStore.getState().getStaleAnnotationWarning(target)).toEqual({
      invalidatedCount: 1,
      snippets: ['他第三次展开信纸。'],
    })
    expect(useEditorStore.getState().tabs).toEqual([
      expect.objectContaining({
        name: '第 3 章 · 失效批注（只读）',
        unsavedCopy: true,
        unsavedCopyMeta: { kind: 'annotations', chapterNumber: 3 },
        dirty: true,
        content: expect.stringContaining('他第三次展开信纸。'),
      }),
    ])
    expect(useEditorStore.getState().tabs[0]?.content).toContain('写出字迹')
  })

  it('原稿已定稿时，未执行批注打开为只读未保存副本，不回填到编辑器', async () => {
    const doc = '雨从傍晚开始没停过。'
    const a1 = { id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢节奏' }
    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'finalized', content: doc }

    await restore({
      chapterAnnotations: [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [a1] }],
    })

    const target = makeChapterDraftEphemeralTarget(SESSION, 3, 3)!
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target, doc)).toEqual([])
    expect(useEditorStore.getState().tabs).toEqual([
      expect.objectContaining({
        name: '第 3 章 · 失效批注（只读）',
        unsavedCopy: true,
        dirty: true,
        content: expect.stringContaining('放慢节奏'),
      }),
    ])
  })

  it('上次释放写盘失败时，重开用留存的较新批注覆盖旧盘批注，同时保留磁盘上的脏页签与账本', async () => {
    const doc = '雨从傍晚开始没停过。\n\n他第三次展开信纸。'
    const a1 = { id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢节奏' }
    const a2 = { id: 'a2', from: doc.indexOf('他第三次展开信纸。'), to: doc.length, selectedText: '他第三次展开信纸。', instruction: '补出字迹' }
    const configEntry = { baseValue: CONFIG, draftValue: { ...CONFIG, genre: '奇幻' } }
    let diskSnapshot: UnsavedEdits | null = null
    let failWrites = false

    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'draft', content: doc }
    answer.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'unsaved-edits:write') {
        if (failWrites) return { success: false }
        diskSnapshot = args[1] as UnsavedEdits | null
        return { success: true }
      }
      if (channel === 'unsaved-edits:read') return diskSnapshot
      if (channel === 'unsaved-edits:release') return undefined
      if (!(channel in saved)) throw new Error(`unexpected ${channel}`)
      return saved[channel]
    })

    claimUnsavedEdits(SESSION)
    await flushUnsavedEdits()
    useEditorStore.setState({
      tabs: [{
        id: 'ai-novel://core/premise',
        name: '故事前提',
        type: 'arch-file',
        filePath: 'ai-novel://core/premise',
        content: '新前提',
        savedContent: '旧前提',
        dirty: true,
        projectKey: SESSION.projectPath,
      }],
      activeTabId: 'ai-novel://core/premise',
      draftLedgers: {
        config: JSON.stringify({ version: 1, projects: [{ ...configEntry, projectKey: SESSION.projectPath }] }),
      },
    })
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, 3)!
    useChapterEphemeralDraftStore.getState().syncSession(SESSION)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(target, [a1], doc, doc)
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(diskSnapshot).toMatchObject({
      tabs: [expect.objectContaining({ kind: 'resource', uri: 'ai-novel://core/premise', content: '新前提' })],
      ledgers: [expect.objectContaining({ key: 'config' })],
      chapterAnnotations: [expect.objectContaining({ draftId: 3, annotations: [a1] })],
    })

    useChapterEphemeralDraftStore.getState().setInlineAnnotations(target, [a1, a2], doc, doc)
    failWrites = true
    await expect(releaseUnsavedEditsProject(SESSION)).resolves.toBe(false)
    expect(hasUnsettledUnsavedEditsRelease(SESSION.projectId)).toBe(true)

    useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
    useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()

    const reopenedSession = { ...SESSION, leaseId: 'lease-reopen' }
    const pending = await readUnsavedEditsToRestore(PROJECT, reopenedSession)
    expect(typeof pending).toBe('object')
    const restored = restoreUnsavedEdits(pending)
    restored.openTabs()

    const reopenedTarget = makeChapterDraftEphemeralTarget(reopenedSession, 3, 3)!
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(reopenedTarget, doc)).toEqual([a1, a2])
    expect(useEditorStore.getState().tabs).toEqual([
      expect.objectContaining({ filePath: 'ai-novel://core/premise', content: '新前提', savedContent: '旧前提', dirty: true }),
    ])
    expect(ledger('config')).toEqual([{ ...configEntry, projectKey: reopenedSession.projectPath }])
    expect(restored.config).toEqual(configEntry.draftValue)
  })

  it('清空全部批注后若释放写盘失败，重开不复活旧盘批注但仍保留磁盘脏页签', async () => {
    const doc = '雨从傍晚开始没停过。'
    const a1 = { id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢节奏' }
    let diskSnapshot: UnsavedEdits | null = null
    let failWrites = false

    saved['db:draft-get-full'] = { id: 3, chapterNumber: 3, status: 'draft', content: doc }
    answer.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'unsaved-edits:write') {
        if (failWrites) return { success: false }
        diskSnapshot = args[1] as UnsavedEdits | null
        return { success: true }
      }
      if (channel === 'unsaved-edits:read') return diskSnapshot
      if (channel === 'unsaved-edits:release') return undefined
      if (!(channel in saved)) throw new Error(`unexpected ${channel}`)
      return saved[channel]
    })

    claimUnsavedEdits(SESSION)
    await flushUnsavedEdits()
    useEditorStore.setState({
      tabs: [{
        id: 'ai-novel://core/premise',
        name: '故事前提',
        type: 'arch-file',
        filePath: 'ai-novel://core/premise',
        content: '新前提',
        savedContent: '旧前提',
        dirty: true,
        projectKey: SESSION.projectPath,
      }],
      activeTabId: 'ai-novel://core/premise',
      draftLedgers: {},
    })
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, 3)!
    useChapterEphemeralDraftStore.getState().syncSession(SESSION)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(target, [a1], doc, doc)
    await expect(flushUnsavedEdits()).resolves.toBe(true)

    failWrites = true
    useChapterEphemeralDraftStore.getState().clearDraftInlineAnnotations(SESSION, 3)
    await expect(releaseUnsavedEditsProject(SESSION)).resolves.toBe(false)
    expect(hasUnsettledUnsavedEditsRelease(SESSION.projectId)).toBe(true)

    useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
    useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()

    const reopenedSession = { ...SESSION, leaseId: 'lease-reopen-cleared' }
    const pending = await readUnsavedEditsToRestore(PROJECT, reopenedSession)
    expect(typeof pending).toBe('object')
    if (typeof pending !== 'string') {
      expect(pending.edits.chapterAnnotations).toBeUndefined()
    }
    const restored = restoreUnsavedEdits(pending)
    restored.openTabs()

    const reopenedTarget = makeChapterDraftEphemeralTarget(reopenedSession, 3, 3)!
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(reopenedTarget, doc)).toEqual([])
    expect(useEditorStore.getState().tabs).toEqual([
      expect.objectContaining({ filePath: 'ai-novel://core/premise', content: '新前提', savedContent: '旧前提', dirty: true }),
    ])
  })

  it('三语下失效批注副本名与带未保存后缀的副本名都能被识别', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const text: LocalizedText = (zh, en, ja, params) => selectCopy(locale, zh, en, ja, params)
      const exact = staleAnnotationCopyName(3, text)
      const suffixed = unsavedCopyName(exact, text)
      expect(isChapterAnnotationCopyName(exact, 3)).toBe(true)
      expect(isChapterAnnotationCopyName(suffixed, 3)).toBe(true)
      expect(isChapterAnnotationCopyName(exact, 4)).toBe(false)
    }
  })
})
