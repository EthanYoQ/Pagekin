import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { discardChangesThenRequestInstall } from '../../components/updates/update-install-discard'
import type { UnsavedEdits } from '../../shared/unsaved-edits'
import { useChapterEphemeralDraftStore, makeChapterDraftEphemeralTarget } from '../chapter-ephemeral-draft-store'
import { useCharacterStore } from '../character-store'
import { useEditorStore } from '../editor-store'
import { useProjectStore } from '../project-store'
import {
  claimUnsavedEdits,
  discardDeletedUnsavedEditsProject,
  flushUnsavedEdits,
  flushUnsavedEditsForDiscardExit,
  getRetainedChapterAnnotationsForReopen,
  hasPendingChapterAnnotations,
  hasSurvivingCleanChapterAnnotationsOnDiscard,
  releaseUnsavedEditsProject,
  stopUnsavedEditsMirror,
} from '../unsaved-edits-mirror'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('../../services/ipc-client', () => ({ ipc: { invoke, invokeWithProjectSession: vi.fn() } }))

const BOOK = { projectId: 'book', projectPath: 'C:\\novels\\灯塔', leaseId: 'lease' }
const COPY = { projectId: 'book', projectPath: 'D:\\备份\\灯塔', leaseId: 'lease-copy' }
const OTHER = { projectId: 'other', projectPath: 'C:\\novels\\雾港', leaseId: 'lease-other' }

let stored: Record<string, UnsavedEdits | null>
const writes = () => invoke.mock.calls.filter(([channel]) => channel === 'unsaved-edits:write').length
const contents = (projectId = 'book') => stored[projectId]?.tabs.map(tab => tab.content) ?? null

function openDraft(session = BOOK, id = 3) {
  const filePath = `ai-novel://draft/${id}`
  useEditorStore.getState().openFile({ id: filePath, name: `第 ${id} 章`, type: 'chapter', filePath, content: '原文', savedContent: '原文', projectKey: session.projectPath })
  return useEditorStore.getState().activeTabId!
}

async function claim(session = BOOK) {
  claimUnsavedEdits(session)
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  stored = {}
  invoke.mockReset()
  invoke.mockImplementation(async (channel: string, projectId: string, edits: UnsavedEdits | null) => {
    if (channel === 'unsaved-edits:write') stored[projectId] = edits
    return { success: true }
  })
  useProjectStore.setState({ currentProject: null })
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})
afterEach(() => {
  stopUnsavedEditsMirror()
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  vi.useRealTimers()
})

describe('未保存内容随编辑写到本机', () => {
  it('打字后 3 秒内写一次，一直打字也照写', async () => {
    await claim()
    const tab = openDraft()
    const before = writes()
    for (let second = 1; second <= 6; second += 1) {
      useEditorStore.getState().updateTabContent(tab, '字'.repeat(second))
      await vi.advanceTimersByTimeAsync(1_000)
    }
    expect(contents()).toEqual(['字'.repeat(6)])
    expect(writes() - before).toBeLessThanOrEqual(3)
  })

  it.each([
    ['保存', (tab: string) => useEditorStore.getState().markTabSaved(tab, '新段落')],
    ['关掉标签', (tab: string) => useEditorStore.getState().closeTab(tab)],
    ['清掉作品的标签', () => useEditorStore.getState().clearProjectTabs(BOOK.projectPath)],
  ])('%s后马上移除，不等 3 秒', async (_name, settle) => {
    await claim()
    const tab = openDraft()
    useEditorStore.getState().updateTabContent(tab, '新段落')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(contents()).toEqual(['新段落'])
    settle(tab)
    await vi.advanceTimersByTimeAsync(0)
    expect(stored.book).toBeNull()
  })

  it('保存期间又打了字，马上换成新的已保存原文', async () => {
    await claim()
    const tab = openDraft()
    useEditorStore.getState().updateTabContent(tab, '第一段')
    useEditorStore.getState().updateTabContent(tab, '第一段第二段')
    useEditorStore.getState().settleTabSave(tab, { content: '第一段', contentRevision: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(stored.book?.tabs).toEqual([expect.objectContaining({ content: '第一段第二段', savedContent: '第一段' })])
  })

  it('账本里的修改放弃后马上移除', async () => {
    await claim()
    const ledger = (projects: object[]) => JSON.stringify({ version: 1, projects })
    useEditorStore.getState().setDraftLedger('config', ledger([{ projectKey: BOOK.projectPath, baseValue: { genre: '悬疑' }, draftValue: { genre: '奇幻' } }]))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book?.ledgers).toHaveLength(1)
    const other = { projectKey: OTHER.projectPath, baseValue: { genre: '武侠' }, draftValue: { genre: '科幻' } }
    useEditorStore.getState().setDraftLedger('config', ledger([other]))
    await vi.advanceTimersByTimeAsync(3_000)
    useEditorStore.getState().setDraftLedger('config', ledger([other, { projectKey: BOOK.projectPath, baseValue: 1, draftValue: 2 }]))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book?.ledgers).toHaveLength(1)
    useEditorStore.getState().setDraftLedger('config', ledger([other]))
    await vi.advanceTimersByTimeAsync(0)
    expect(stored.book).toBeNull()
  })

  it('没接管的作品不写也不删', async () => {
    await claim()
    const tab = openDraft(OTHER)
    useEditorStore.getState().updateTabContent(tab, '还没恢复完')
    await vi.advanceTimersByTimeAsync(3_000)
    useEditorStore.getState().closeTab(tab)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored).not.toHaveProperty('other')
  })

  it('原作品的未保存内容还在内存里时，打开同一编号的副本不会删掉它', async () => {
    await claim()
    useEditorStore.getState().updateTabContent(openDraft(), '原作品里没保存的')
    await vi.advanceTimersByTimeAsync(3_000)

    await claim(COPY)
    expect(contents()).toEqual(['原作品里没保存的'])
    useEditorStore.getState().updateTabContent(openDraft(COPY, 4), '副本里没保存的')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(contents()).toEqual(['原作品里没保存的', '副本里没保存的'])
  })

  it('作品离开界面后角色修改仍带着当时的名单修订号', async () => {
    await claim()
    useCharacterStore.setState({ dataProjectKey: BOOK.projectPath, rosterRevision: 7, identityRevision: 2 })
    useEditorStore.getState().setDraftLedger('character-editor-drafts', JSON.stringify({ version: 1, projects: [{ projectKey: BOOK.projectPath, baseValue: [], draftValue: [{ name: '林岚' }] }] }))
    await vi.advanceTimersByTimeAsync(3_000)
    useCharacterStore.getState().reset()
    useEditorStore.getState().updateTabContent(openDraft(), '又改了一段')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book?.ledgers[0]).toMatchObject({ revisions: { rosterRevision: 7, identityRevision: 2 } })
  })

  it('接回的角色修改在名单加载之前写出，仍带着留存里的修订号', async () => {
    useCharacterStore.getState().reset()
    useEditorStore.getState().setDraftLedger('character-editor-drafts', JSON.stringify({ version: 1, projects: [{ projectKey: BOOK.projectPath, baseValue: [], draftValue: [{ name: '林岚' }] }] }))
    claimUnsavedEdits(BOOK, { rosterRevision: 7, identityRevision: 2 })
    await vi.advanceTimersByTimeAsync(0)
    expect(stored.book?.ledgers[0]).toMatchObject({ revisions: { rosterRevision: 7, identityRevision: 2 } })
  })

  it('改完角色不到 3 秒就离开作品，留存的仍是改动时的名单修订号', async () => {
    await claim()
    const edit = (name: string) => useEditorStore.getState().setDraftLedger('character-editor-drafts', JSON.stringify({ version: 1, projects: [{ projectKey: BOOK.projectPath, baseValue: [], draftValue: [{ name }] }] }))
    useCharacterStore.setState({ dataProjectKey: BOOK.projectPath, rosterRevision: 7, identityRevision: 2 })
    edit('林岚')
    useCharacterStore.getState().reset()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book?.ledgers[0]).toMatchObject({ revisions: { rosterRevision: 7, identityRevision: 2 } })

    useCharacterStore.setState({ dataProjectKey: BOOK.projectPath, rosterRevision: 8, identityRevision: 2 })
    edit('沈砺')
    useCharacterStore.getState().reset()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book?.ledgers[0]).toMatchObject({ revisions: { rosterRevision: 8, identityRevision: 2 } })
  })

  it('写正文时不重复解析没变的账本', async () => {
    await claim()
    const tab = openDraft()
    useEditorStore.getState().setDraftLedger('chapter-card-editor', JSON.stringify({ version: 1, projects: [{ projectKey: BOOK.projectPath, blueprints: [], dirtyChapterNumbers: [1] }] }))
    await vi.advanceTimersByTimeAsync(3_000)
    const parse = vi.spyOn(JSON, 'parse')
    for (let typed = 1; typed <= 3; typed += 1) {
      useEditorStore.getState().updateTabContent(tab, '字'.repeat(typed))
      await vi.advanceTimersByTimeAsync(3_000)
      expect(contents()).toEqual(['字'.repeat(typed)])
    }
    expect(parse).not.toHaveBeenCalled()
    parse.mockRestore()
  })

  it('写失败不打扰作者，下次编辑再写', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await claim()
    const tab = openDraft()
    invoke.mockRejectedValueOnce(new Error('ENOSPC'))
    useEditorStore.getState().updateTabContent(tab, '磁盘满时写的')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book).toBeNull()
    useEditorStore.getState().syncTabContent(tab, '磁盘满时写的')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(contents()).toEqual(['磁盘满时写的'])
    expect(logged).toHaveBeenCalledOnce()
    logged.mockRestore()
  })

  it('放弃修改并重启更新时，等留存删完才请求安装', async () => {
    await claim()
    useEditorStore.getState().updateTabContent(openDraft(), '要放弃的')
    await vi.advanceTimersByTimeAsync(3_000)
    let finishRemoval = () => {}
    invoke.mockImplementationOnce((_channel, projectId: string, edits: UnsavedEdits | null) => new Promise(resolve => {
      finishRemoval = () => { stored[projectId] = edits; resolve({ success: true }) }
    }))
    const requestInstall = vi.fn(async () => { expect(stored.book).toBeNull() })
    const installing = discardChangesThenRequestInstall(requestInstall)
    await vi.advanceTimersByTimeAsync(0)
    expect(requestInstall).not.toHaveBeenCalled()
    finishRemoval()
    await installing
    expect(requestInstall).toHaveBeenCalledOnce()
  })

  it('干净草稿新增批注 3 秒防抖落盘，删除全部批注后立即刷新并删文件；切离作品时不误删原作品批注留存', async () => {
    await claim()
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    const target = makeChapterDraftEphemeralTarget(BOOK, 3, 3)!
    const annotation = { id: 'ann-1', from: 0, to: 2, selectedText: '原文', instruction: '扩写细节' }

    useChapterEphemeralDraftStore.getState().setInlineAnnotations(target, [annotation], '原文')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stored.book).toBeNull()

    await vi.advanceTimersByTimeAsync(2_000)
    expect(stored.book).toEqual({
      version: 1,
      tabs: [],
      ledgers: [],
      chapterAnnotations: [{
        draftId: 3,
        chapterNumber: 3,
        docText: '原文',
        savedContent: '原文',
        annotations: [annotation],
      }],
    })

    useChapterEphemeralDraftStore.getState().syncSession(OTHER)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)

    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(target, {
      annotations: [annotation],
      docText: '原文',
      savedContent: '原文',
    })
    await vi.advanceTimersByTimeAsync(3_000)
    useChapterEphemeralDraftStore.getState().clearInlineAnnotations(target)
    await vi.advanceTimersByTimeAsync(0)
    expect(stored.book).toBeNull()
  })

  it('flushUnsavedEdits 在写盘失败或被拒绝时返回 false，成功时返回 true', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await claim()
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    const target = makeChapterDraftEphemeralTarget(BOOK, 3, 3)!
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      target,
      [{ id: 'ann-fail', from: 0, to: 2, selectedText: '原文', instruction: '修改' }],
      '原文',
    )
    invoke.mockRejectedValueOnce(new Error('ENOSPC'))
    await expect(flushUnsavedEdits()).resolves.toBe(false)

    invoke.mockResolvedValueOnce({ success: false })
    await expect(flushUnsavedEdits()).resolves.toBe(false)

    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)
    logged.mockRestore()
  })

  it('会话切换清除共享防抖定时器时，同时刷出其他已接管作品的待写修改', async () => {
    await claim(BOOK)
    await claim(OTHER)
    const otherTab = openDraft(OTHER, 5)
    useEditorStore.getState().updateTabContent(otherTab, '另一本书防抖中的新字')
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    const target = makeChapterDraftEphemeralTarget(BOOK, 3, 3)!
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      target,
      [{ id: 'ann-a', from: 0, to: 2, selectedText: '原文', instruction: '补细节' }],
      '原文',
    )

    useChapterEphemeralDraftStore.getState().syncSession(OTHER)
    await vi.advanceTimersByTimeAsync(0)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)
    expect(stored.other?.tabs.map(tab => tab.content)).toEqual(['另一本书防抖中的新字'])
  })

  it('放弃退出刷盘不受 3 秒防抖影响：删掉脏章批注与只读副本标签，只保留干净章批注', async () => {
    await claim(BOOK)
    const dirtyTab = openDraft(BOOK, 3)
    openDraft(BOOK, 4)
    useEditorStore.getState().openFile({
      id: 'unsaved-copy:1',
      name: '第 2 章 · 未保存副本',
      type: 'chapter',
      content: '旧副本',
      dirty: true,
      unsavedCopy: true,
      projectKey: BOOK.projectPath,
    })
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    const dirtyTarget = makeChapterDraftEphemeralTarget(BOOK, 3, 3)!
    const cleanTarget = makeChapterDraftEphemeralTarget(BOOK, 4, 4)!
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      dirtyTarget,
      [{ id: 'ann-dirty', from: 0, to: 2, selectedText: '原文', instruction: '要随脏稿放弃' }],
      '原文',
    )
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      cleanTarget,
      [{ id: 'ann-clean', from: 0, to: 2, selectedText: '原文', instruction: '干净章要保留' }],
      '原文',
    )
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stored.book?.chapterAnnotations).toHaveLength(2)

    useEditorStore.getState().updateTabContent(dirtyTab, '3 秒内刚改的脏正文')
    await expect(flushUnsavedEditsForDiscardExit()).resolves.toBe(true)
    expect(stored.book).toEqual({
      version: 1,
      tabs: [],
      ledgers: [],
      chapterAnnotations: [{
        draftId: 4,
        chapterNumber: 4,
        docText: '原文',
        savedContent: '原文',
        annotations: [{ id: 'ann-clean', from: 0, to: 2, selectedText: '原文', instruction: '干净章要保留' }],
      }],
    })
  })

  it('releaseUnsavedEditsProject 写盘失败时保留登记与批注缓存，后续 flush 会重试写盘', async () => {
    await claim(BOOK)
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [{ id: 'ann-retry', from: 0, to: 2, selectedText: '原文', instruction: '重试补写' }],
      '原文',
      '原文',
    )

    let failWrite = true
    invoke.mockImplementation(async (channel: string, projectId: string, edits: UnsavedEdits | null) => {
      if (channel === 'unsaved-edits:write' && failWrite) return { success: false }
      if (channel === 'unsaved-edits:write') stored[projectId] = edits
      return { success: true }
    })

    await expect(releaseUnsavedEditsProject(BOOK)).resolves.toBe(false)
    useChapterEphemeralDraftStore.getState().syncSession(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(stored.book).toBeNull()
    expect(hasPendingChapterAnnotations()).toBe(true)
    expect(hasSurvivingCleanChapterAnnotationsOnDiscard()).toBe(true)
    expect(invoke).not.toHaveBeenCalledWith('unsaved-edits:release', BOOK.projectId)

    failWrite = false
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [{ id: 'ann-retry', from: 0, to: 2, selectedText: '原文', instruction: '重试补写' }],
    }])
  })

  it('releaseUnsavedEditsProject 在途期间同路径重新接管时，旧释放不会撤销新接管或清掉批注', async () => {
    await claim(BOOK)
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [{ id: 'ann-reclaim', from: 0, to: 2, selectedText: '原文', instruction: '保留' }],
      '原文',
      '原文',
    )

    let resolveWrite!: (value: { success: boolean }) => void
    invoke.mockImplementationOnce((_channel, projectId: string, edits: UnsavedEdits | null) => new Promise(resolve => {
      resolveWrite = (value) => {
        if (value.success) stored[projectId] = edits
        resolve(value)
      }
    }))

    const releasing = releaseUnsavedEditsProject(BOOK)
    claimUnsavedEdits(BOOK)
    resolveWrite({ success: true })
    await expect(releasing).resolves.toBe(true)
    expect(invoke).not.toHaveBeenCalledWith('unsaved-edits:release', BOOK.projectId)
    expect(hasPendingChapterAnnotations()).toBe(true)
  })

  it('同编号副本释放但原路径仍接管时，后续 flush 不丢副本批注且重开副本可取回', async () => {
    await claim(BOOK)
    useEditorStore.getState().updateTabContent(openDraft(BOOK, 3), '原作品未保存正文')
    await vi.advanceTimersByTimeAsync(3_000)

    await claim(COPY)
    openDraft(COPY, 4)
    useChapterEphemeralDraftStore.getState().syncSession(COPY)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(COPY, 4, 4)!,
      [{ id: 'ann-copy', from: 0, to: 2, selectedText: '原文', instruction: '副本批注' }],
      '原文',
      '原文',
    )
    useChapterEphemeralDraftStore.getState().syncSession(null)

    await expect(releaseUnsavedEditsProject(COPY)).resolves.toBe(true)
    expect(invoke).not.toHaveBeenCalledWith('unsaved-edits:release', COPY.projectId)

    await claim(OTHER)
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.tabs.map(tab => tab.content)).toEqual(['原作品未保存正文'])
    expect(stored.book?.chapterAnnotations).toEqual([{
      draftId: 4,
      chapterNumber: 4,
      docText: '原文',
      savedContent: '原文',
      annotations: [{ id: 'ann-copy', from: 0, to: 2, selectedText: '原文', instruction: '副本批注' }],
    }])
    expect(getRetainedChapterAnnotationsForReopen(COPY)).toEqual([{
      draftId: 4,
      chapterNumber: 4,
      docText: '原文',
      savedContent: '原文',
      annotations: [{ id: 'ann-copy', from: 0, to: 2, selectedText: '原文', instruction: '副本批注' }],
    }])
  })

  it('discardDeletedUnsavedEditsProject 清理写盘失败时不释放接管，后续 flush 会重试删除留存', async () => {
    await claim(BOOK)
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [{ id: 'ann-del', from: 0, to: 2, selectedText: '原文', instruction: '删除前已有留存' }],
      '原文',
      '原文',
    )
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)

    let failWrite = true
    invoke.mockImplementation(async (channel: string, projectId: string, edits: UnsavedEdits | null) => {
      if (channel === 'unsaved-edits:write' && failWrite) return { success: false }
      if (channel === 'unsaved-edits:write') stored[projectId] = edits
      return { success: true }
    })

    await expect(discardDeletedUnsavedEditsProject(BOOK)).resolves.toBe(false)
    expect(invoke).not.toHaveBeenCalledWith('unsaved-edits:release', BOOK.projectId)
    expect(hasPendingChapterAnnotations()).toBe(false)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)

    failWrite = false
    const callsBeforeRetry = invoke.mock.calls.length
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(invoke.mock.calls.slice(callsBeforeRetry)).toEqual([
      ['unsaved-edits:write', BOOK.projectId, null],
      ['unsaved-edits:release', BOOK.projectId],
    ])
    expect(stored.book).toBeNull()
  })

  it('同 projectId 存在另一已接管路径时，discardDeletedUnsavedEditsProject 立即排除已删路径并在写失败后保留重试能力', async () => {
    await claim(BOOK)
    const bookTab = openDraft(BOOK, 3)
    useEditorStore.getState().updateTabContent(bookTab, '要删掉的未保存正文')
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [{ id: 'ann-book', from: 0, to: 9, selectedText: '要删掉的未保存正文', instruction: '要删掉' }],
      '要删掉的未保存正文',
      '原文',
    )

    await claim(COPY)
    openDraft(COPY, 4)
    useChapterEphemeralDraftStore.getState().syncSession(COPY)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(COPY, 4, 4)!,
      [{ id: 'ann-copy', from: 0, to: 2, selectedText: '原文', instruction: '副本保留' }],
      '原文',
      '原文',
    )
    await expect(flushUnsavedEdits()).resolves.toBe(true)

    let failWrite = true
    const attemptedPayloads: Array<UnsavedEdits | null> = []
    invoke.mockImplementation(async (channel: string, projectId: string, edits: UnsavedEdits | null) => {
      if (channel === 'unsaved-edits:write') {
        attemptedPayloads.push(edits)
        if (failWrite) return { success: false }
        stored[projectId] = edits
      }
      return { success: true }
    })

    await expect(discardDeletedUnsavedEditsProject(BOOK)).resolves.toBe(false)
    expect(invoke).not.toHaveBeenCalledWith('unsaved-edits:release', BOOK.projectId)
    expect(attemptedPayloads).toEqual([{
      version: 1,
      tabs: [],
      ledgers: [],
      chapterAnnotations: [{
        draftId: 4,
        chapterNumber: 4,
        docText: '原文',
        savedContent: '原文',
        annotations: [{ id: 'ann-copy', from: 0, to: 2, selectedText: '原文', instruction: '副本保留' }],
      }],
    }])

    useEditorStore.getState().clearProjectTabs(BOOK.projectPath)
    await vi.advanceTimersByTimeAsync(0)
    failWrite = false
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.tabs).toEqual([])
    expect(stored.book?.chapterAnnotations).toEqual([{
      draftId: 4,
      chapterNumber: 4,
      docText: '原文',
      savedContent: '原文',
      annotations: [{ id: 'ann-copy', from: 0, to: 2, selectedText: '原文', instruction: '副本保留' }],
    }])
  })

  it('同 projectId 副本重开取回批注时沿用原路径未落盘留存并过滤两路径脏章', async () => {
    await claim(BOOK)
    const dirtyBookTab = openDraft(BOOK, 3)
    useEditorStore.getState().updateTabContent(dirtyBookTab, '原目录脏稿')
    openDraft(BOOK, 4)
    openDraft(BOOK, 5)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [{ id: 'ann-a-dirty', from: 0, to: 5, selectedText: '原目录脏稿', instruction: '脏章批注' }],
      '原目录脏稿',
      '原文',
    )
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 4, 4)!,
      [{ id: 'ann-a-clean', from: 0, to: 2, selectedText: '原文', instruction: '原目录干净章' }],
      '原文',
      '原文',
    )
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 5, 5)!,
      [{ id: 'ann-a-copy-dirty', from: 0, to: 2, selectedText: '原文', instruction: '副本侧为脏章' }],
      '原文',
      '原文',
    )

    invoke.mockImplementationOnce(async () => ({ success: false }))
    await expect(releaseUnsavedEditsProject(BOOK)).resolves.toBe(false)
    useChapterEphemeralDraftStore.getState().syncSession(null)

    const dirtyCopyTab = openDraft(COPY, 5)
    useEditorStore.getState().updateTabContent(dirtyCopyTab, '副本脏稿')

    expect(getRetainedChapterAnnotationsForReopen(COPY, { excludeDirtyTabs: true })).toEqual([
      {
        draftId: 4,
        chapterNumber: 4,
        docText: '原文',
        savedContent: '原文',
        annotations: [{ id: 'ann-a-clean', from: 0, to: 2, selectedText: '原文', instruction: '原目录干净章' }],
      },
    ])
  })

  it('A 释放写盘失败后 C 接回并改写批注再刷盘释放，重开 A 不会回退为 A 的旧批注', async () => {
    const annOld = { id: 'ann-old', from: 0, to: 2, selectedText: '原文', instruction: '旧批注' }
    const annNew = { id: 'ann-new', from: 0, to: 2, selectedText: '原文', instruction: '新批注' }
    const annAfterFlush = { id: 'ann-after-flush', from: 0, to: 2, selectedText: '原文', instruction: '二次修改' }

    await claim(BOOK)
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [annOld],
      '原文',
      '原文',
    )

    let failWrite = true
    invoke.mockImplementation(async (channel: string, projectId: string, edits: UnsavedEdits | null) => {
      if (channel === 'unsaved-edits:write' && failWrite) return { success: false }
      if (channel === 'unsaved-edits:write') stored[projectId] = edits
      return { success: true }
    })

    await expect(releaseUnsavedEditsProject(BOOK)).resolves.toBe(false)
    useChapterEphemeralDraftStore.getState().syncSession(null)
    expect(stored.book).toBeNull()
    expect(getRetainedChapterAnnotationsForReopen(COPY)).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [annOld],
    }])

    openDraft(COPY, 3)
    useChapterEphemeralDraftStore.getState().syncSession(COPY)
    const copyTarget = makeChapterDraftEphemeralTarget(COPY, 3, 3)!
    useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(copyTarget, {
      annotations: [annOld],
      docText: '原文',
      savedContent: '原文',
    })
    await claim(COPY)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(copyTarget, [annNew], '原文', '原文')

    failWrite = false
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [annNew],
    }])

    await expect(releaseUnsavedEditsProject(COPY)).resolves.toBe(true)
    useChapterEphemeralDraftStore.getState().syncSession(null)
    expect(invoke).toHaveBeenLastCalledWith('unsaved-edits:release', BOOK.projectId)
    expect(stored.book?.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [annNew],
    }])
    expect(getRetainedChapterAnnotationsForReopen(BOOK)).toEqual([])

    useChapterEphemeralDraftStore.getState().syncSession(COPY)
    useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(copyTarget, {
      annotations: [annNew],
      docText: '原文',
      savedContent: '原文',
    })
    await claim(COPY)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(copyTarget, [annAfterFlush], '原文', '原文')
    failWrite = true
    await expect(releaseUnsavedEditsProject(COPY)).resolves.toBe(false)
    useChapterEphemeralDraftStore.getState().syncSession(null)
    expect(getRetainedChapterAnnotationsForReopen(BOOK)).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [annAfterFlush],
    }])
  })

  it('A 释放写盘失败后 C 接回并清空全部批注再刷盘，写 null 到磁盘且不复活 A 的旧批注', async () => {
    const annOld = { id: 'ann-old-clear', from: 0, to: 2, selectedText: '原文', instruction: '旧批注' }

    await claim(BOOK)
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [annOld],
      '原文',
      '原文',
    )

    let failWrite = true
    invoke.mockImplementation(async (channel: string, projectId: string, edits: UnsavedEdits | null) => {
      if (channel === 'unsaved-edits:write' && failWrite) return { success: false }
      if (channel === 'unsaved-edits:write') stored[projectId] = edits
      return { success: true }
    })

    await expect(releaseUnsavedEditsProject(BOOK)).resolves.toBe(false)
    useChapterEphemeralDraftStore.getState().syncSession(null)
    expect(getRetainedChapterAnnotationsForReopen(COPY)).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [annOld],
    }])

    failWrite = false
    openDraft(COPY, 3)
    useChapterEphemeralDraftStore.getState().syncSession(COPY)
    const copyTarget = makeChapterDraftEphemeralTarget(COPY, 3, 3)!
    useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(copyTarget, {
      annotations: [annOld],
      docText: '原文',
      savedContent: '原文',
    })
    await claim(COPY)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)

    useChapterEphemeralDraftStore.getState().clearInlineAnnotations(copyTarget)
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book).toBeNull()
    expect(hasPendingChapterAnnotations()).toBe(false)
    expect(hasSurvivingCleanChapterAnnotationsOnDiscard()).toBe(false)
    expect(getRetainedChapterAnnotationsForReopen(BOOK)).toEqual([])
  })

  it('旧释放写盘在途期间同 projectId 重新接管并再次释放失败，旧回调晚到不会取消新释放重试', async () => {
    const annA = { id: 'ann-race-a', from: 0, to: 2, selectedText: '原文', instruction: '旧会话批注' }
    const annC = { id: 'ann-race-c', from: 0, to: 2, selectedText: '原文', instruction: '新会话批注' }

    await claim(BOOK)
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [annA],
      '原文',
      '原文',
    )

    let resolveFirstRelease!: (value: { success: boolean }) => void
    invoke.mockImplementationOnce((_channel, projectId: string, edits: UnsavedEdits | null) => new Promise(resolve => {
      resolveFirstRelease = (value) => {
        if (value.success) stored[projectId] = edits
        resolve(value)
      }
    }))

    const firstRelease = releaseUnsavedEditsProject(BOOK)
    useChapterEphemeralDraftStore.getState().syncSession(null)

    openDraft(COPY, 3)
    useChapterEphemeralDraftStore.getState().syncSession(COPY)
    const copyTarget = makeChapterDraftEphemeralTarget(COPY, 3, 3)!
    await claim(COPY)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(copyTarget, [annC], '原文', '原文')

    invoke.mockImplementationOnce(async () => ({ success: false }))
    await expect(releaseUnsavedEditsProject(COPY)).resolves.toBe(false)
    useChapterEphemeralDraftStore.getState().syncSession(null)

    resolveFirstRelease({ success: true })
    await expect(firstRelease).resolves.toBe(true)

    expect(hasPendingChapterAnnotations()).toBe(true)
    expect(invoke).not.toHaveBeenCalledWith('unsaved-edits:release', BOOK.projectId)

    const callsBeforeRetry = invoke.mock.calls.length
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(invoke.mock.calls.slice(callsBeforeRetry)).toEqual([
      ['unsaved-edits:write', BOOK.projectId, {
        version: 1,
        tabs: [],
        ledgers: [],
        chapterAnnotations: [{
          draftId: 3,
          chapterNumber: 3,
          docText: '原文',
          savedContent: '原文',
          annotations: [annC],
        }],
      }],
      ['unsaved-edits:release', BOOK.projectId],
    ])
    expect(stored.book?.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [annC],
    }])
    expect(hasPendingChapterAnnotations()).toBe(false)
  })

  it('旧删除写盘在途期间同 projectId 重新接管并再次删除失败，旧回调晚到不会取消新删除重试', async () => {
    const annA = { id: 'ann-del-race-a', from: 0, to: 2, selectedText: '原文', instruction: '删除前旧批注' }
    const annC = { id: 'ann-del-race-c', from: 0, to: 2, selectedText: '原文', instruction: '重开后新批注' }

    await claim(BOOK)
    openDraft(BOOK, 3)
    useChapterEphemeralDraftStore.getState().syncSession(BOOK)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(BOOK, 3, 3)!,
      [annA],
      '原文',
      '原文',
    )
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)

    let resolveFirstDelete!: (value: { success: boolean }) => void
    invoke.mockImplementationOnce(() => new Promise(resolve => {
      resolveFirstDelete = resolve
    }))

    const firstDelete = discardDeletedUnsavedEditsProject(BOOK)

    openDraft(COPY, 3)
    useChapterEphemeralDraftStore.getState().syncSession(COPY)
    const copyTarget = makeChapterDraftEphemeralTarget(COPY, 3, 3)!
    await claim(COPY)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(copyTarget, [annC], '原文', '原文')
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(stored.book?.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: '原文',
      savedContent: '原文',
      annotations: [annC],
    }])

    invoke.mockImplementationOnce(async () => ({ success: false }))
    await expect(discardDeletedUnsavedEditsProject(COPY)).resolves.toBe(false)

    resolveFirstDelete({ success: true })
    await expect(firstDelete).resolves.toBe(true)

    expect(invoke).not.toHaveBeenCalledWith('unsaved-edits:release', BOOK.projectId)
    expect(stored.book?.chapterAnnotations).toHaveLength(1)

    const callsBeforeRetry = invoke.mock.calls.length
    await expect(flushUnsavedEdits()).resolves.toBe(true)
    expect(invoke.mock.calls.slice(callsBeforeRetry)).toEqual([
      ['unsaved-edits:write', BOOK.projectId, null],
      ['unsaved-edits:release', BOOK.projectId],
    ])
    expect(stored.book).toBeNull()
  })
})
