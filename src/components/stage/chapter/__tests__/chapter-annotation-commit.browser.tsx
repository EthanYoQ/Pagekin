import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { EditorInlineAnnotation } from '../../../../shared/editor-inline-generation'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { makeChapterDraftEphemeralTarget, useChapterEphemeralDraftStore } from '../../../../stores/chapter-ephemeral-draft-store'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { openDraftTab } from '../../../../stores/open-draft-tab'
import { useProjectStore } from '../../../../stores/project-store'
import StageWorkspace from '../../StageWorkspace'
import { BLUEPRINT, SESSION, chapterProject, createChapterBackend, generationModel } from './chapter-fixture'
import { resizeViewport } from '../../../ui/__tests__/viewport'

type CommitAnnotations = (before: string, after: string, annotations: EditorInlineAnnotation[]) => Promise<boolean | void>
const editorProps = vi.hoisted(() => ({ commit: null as CommitAnnotations | null }))
vi.mock('/src/components/editor/CodeMirrorEditor.tsx', () => ({
  default: ({ content, onCommitAnnotations, onSave }: { content: string; onSave?: (body: string) => unknown; onCommitAnnotations?: CommitAnnotations }) => onCommitAnnotations
    ? <>
      {void (editorProps.commit = onCommitAnnotations)}
      <button type="button" onClick={() => void onCommitAnnotations(content, `${content}\n\n批注改出的一段。`, []).catch(() => {})}>接受批注修改</button>
      <button type="button" onClick={() => void onSave?.(content)}>保存正文</button>
    </>
    : null,
}))

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const original = { editor: useEditorStore.getState(), project: useProjectStore.getState(), drafts: useDraftStore.getState(), stage: useStageStore.getState(), llm: useLLMStore.getState() }
let root: Root
let host: HTMLDivElement
let backend: ReturnType<typeof createChapterBackend>
let holdCommit: Promise<void> | null = null

beforeEach(async () => {
  await resizeViewport(1280, 900)
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  backend = createChapterBackend()
  backend.install()
  const answer = backend.invoke.getMockImplementation()!
  holdCommit = null
  backend.invoke.mockImplementation(async (channel, ...args) => {
    if (channel !== 'db:annotation-commit') return answer(channel, ...args)
    const { draftId, expectedSaved, after } = args[0] as { draftId: number; expectedSaved: string; after: string }
    const target = backend.state.drafts.find(draft => draft.id === draftId)!
    if (target.content !== expectedSaved) throw new Error('SOURCE_DRAFT_CHANGED')
    Object.assign(target, { content: after })
    await holdCommit
    return { success: true }
  })
  useProjectStore.setState({ currentProject: chapterProject() })
  setActiveProjectSessionContext(SESSION)
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useStageStore.setState({ work: { session: SESSION, architecture: {}, blueprints: [{ chapterNumber: 3, title: BLUEPRINT.title }] }, chapterRequest: null, writeRequest: null, sheet: null })
  useLLMStore.setState({ models: [generationModel('grok')], defaultModelId: 'grok', loaded: true })
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'display:flex;flex-direction:column;height:900px;width:1028px'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<StageWorkspace library={false} focus={false} />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useEditorStore.setState(original.editor, true)
  useProjectStore.setState(original.project, true)
  useDraftStore.setState(original.drafts, true)
  useStageStore.setState(original.stage, true)
  useLLMStore.setState(original.llm, true)
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

it('批注修改写进这一稿后，生成在先的修稿立刻显示为不能再合并', async () => {
  const draft = backend.addDraft({ status: 'draft' })
  backend.addRevision(draft, 'refine')
  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  await act(async () => { await openDraftTab(useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!, '第 3 章 · 雨夜车站', SESSION) })
  await act(async () => page.getByRole('button', { name: '稍后再合并' }).click())
  await expect.element(page.getByText('有 1 份修稿不能再合并')).not.toBeInTheDocument()

  await act(async () => page.getByRole('button', { name: '接受批注修改' }).click())

  await expect.element(page.getByText('有 1 份修稿不能再合并')).toBeVisible()
})

it('批注修改还在写入时作者按了保存：保存等写入完成后再取正文，不把写入的结果改回去', async () => {
  const draft = backend.addDraft({ status: 'draft' })
  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  await act(async () => { await openDraftTab(useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!, '第 3 章 · 雨夜车站', SESSION) })
  let release!: () => void
  holdCommit = new Promise(resolve => { release = resolve })
  const after = `${draft.content}\n\n批注改出的一段。`

  await act(async () => page.getByRole('button', { name: '接受批注修改' }).click())
  await act(async () => page.getByRole('button', { name: '保存正文' }).click())
  await act(async () => release())

  await vi.waitFor(() => expect(backend.writes('db:draft-update-content').length).toBeGreaterThan(0))
  expect(backend.writes('db:draft-update-content').map(args => args[1])).toEqual([after])
  expect(backend.state.drafts.find(candidate => candidate.id === draft.id)!.content).toBe(after)
})

const OTHER_SESSION = Object.freeze({ projectId: 'other-work', leaseId: 'other-lease', projectPath: 'C:/另一部作品' })

async function switchToOtherWorkWhileCommitPending(retagTab: boolean) {
  const draft = backend.addDraft({ status: 'draft' })
  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  await act(async () => { await openDraftTab(useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!, '第 3 章 · 雨夜车站', SESSION) })
  await expect.element(page.getByRole('button', { name: '接受批注修改' })).toBeVisible()
  const commit = editorProps.commit!
  const tab = useEditorStore.getState().tabs[0]!
  await act(async () => {
    useProjectStore.setState({ currentProject: { ...chapterProject(), id: OTHER_SESSION.projectId, sessionLease: OTHER_SESSION.leaseId, path: OTHER_SESSION.projectPath } })
    setActiveProjectSessionContext(OTHER_SESSION)
    if (retagTab) useEditorStore.setState({ tabs: [{ ...tab, projectKey: OTHER_SESSION.projectPath }] })
  })
  return { tab, outcome: await commit(tab.content!, `${tab.content}\n\n批注改出的一段。`, []).then(() => 'committed', (error: Error) => error.message) }
}

it('作者已切到另一部作品，同一标签号的标签属于那部作品：批注修改不写进那部作品', async () => {
  const { tab, outcome } = await switchToOtherWorkWhileCommitPending(true)

  expect(outcome).toBe('SOURCE_DRAFT_CHANGED')
  expect(backend.invoke.mock.calls.filter(([channel]) => channel === 'db:annotation-commit')).toEqual([])
  expect(useEditorStore.getState().tabs[0]!.content).toBe(tab.content)
})

it('作者已切到另一部作品，原标签还在：批注修改不按当前作品的会话写入', async () => {
  const { tab, outcome } = await switchToOtherWorkWhileCommitPending(false)

  expect(outcome).toBe('SOURCE_DRAFT_CHANGED')
  expect(backend.invoke.mock.calls.filter(([channel]) => channel === 'db:annotation-commit')).toEqual([])
  expect(useEditorStore.getState().tabs[0]!.content).toBe(tab.content)
})

it('同一标签已换成这一章的另一稿：批注修改不写进那一稿', async () => {
  const draft = backend.addDraft({ status: 'draft' })
  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  await act(async () => { await openDraftTab(useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!, '第 3 章 · 雨夜车站', SESSION) })
  await expect.element(page.getByRole('button', { name: '接受批注修改' })).toBeVisible()
  const commit = editorProps.commit!
  const tab = useEditorStore.getState().tabs[0]!
  await act(async () => useEditorStore.setState({ tabs: [{ ...tab, draftId: draft.id + 1 }] }))

  const outcome = await commit(tab.content!, `${tab.content}\n\n批注改出的一段。`, []).then(() => 'committed', (error: Error) => error.message)

  expect(outcome).toBe('SOURCE_DRAFT_CHANGED')
  expect(backend.invoke.mock.calls.filter(([channel]) => channel === 'db:annotation-commit')).toEqual([])
})

it('未编辑的 CRLF 草稿传入编辑器 LF before 时正常提交：expectedSaved 保持原始 CRLF，页签落定为 after 且返回 true', async () => {
  const crlfSaved = '第一段\r\n第二段'
  const lfBefore = '第一段\n第二段'
  const lfAfter = '第一段改后\n第二段'
  const submitted: EditorInlineAnnotation[] = [
    { id: 'crlf-ann-1', from: 0, to: 3, selectedText: '第一段', instruction: '精炼首句' },
  ]
  const draft = backend.addDraft({ status: 'draft', content: crlfSaved })
  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  await act(async () => {
    await openDraftTab(
      useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
      '第 3 章 · 雨夜车站',
      SESSION,
    )
  })
  await expect.element(page.getByRole('button', { name: '接受批注修改' })).toBeVisible()
  expect(useEditorStore.getState().tabs[0]).toMatchObject({
    content: crlfSaved,
    savedContent: crlfSaved,
  })

  let committed: boolean | void = undefined
  await act(async () => {
    committed = await editorProps.commit!(lfBefore, lfAfter, submitted)
  })

  expect(committed).toBe(true)
  const commitCalls = backend.invoke.mock.calls.filter(([channel]) => channel === 'db:annotation-commit')
  expect(commitCalls).toHaveLength(1)
  expect(commitCalls[0]![1]).toEqual({
    draftId: draft.id,
    expectedSaved: crlfSaved,
    before: lfBefore,
    after: lfAfter,
    annotations: submitted,
  })
  expect(useEditorStore.getState().tabs[0]).toMatchObject({
    content: lfAfter,
    savedContent: lfAfter,
    dirty: false,
  })
})

it('db:annotation-commit 在途期间正文已改并新增批注：迟到完成返回 false，不覆盖新正文且不抹掉新批注', async () => {
  const draft = backend.addDraft({ status: 'draft', content: '第一段\n\n第二段' })
  const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!
  const submitted: EditorInlineAnnotation = {
    id: 'submitted-1',
    from: 0,
    to: 3,
    selectedText: '第一段',
    instruction: '已提交批注',
  }
  const editedBody = '第一段手改\n\n第二段'
  const addedLater: EditorInlineAnnotation = {
    id: 'later-2',
    from: editedBody.indexOf('第二段'),
    to: editedBody.indexOf('第二段') + '第二段'.length,
    selectedText: '第二段',
    instruction: '在途期间新增批注',
  }
  useChapterEphemeralDraftStore.getState().syncSession(SESSION)
  useChapterEphemeralDraftStore.getState().setInlineAnnotations(target, [submitted], draft.content)

  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  await act(async () => {
    await openDraftTab(
      useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
      '第 3 章 · 雨夜车站',
      SESSION,
    )
  })
  await expect.element(page.getByRole('button', { name: '接受批注修改' })).toBeVisible()

  let release!: () => void
  holdCommit = new Promise(resolve => { release = resolve })
  const tabId = useEditorStore.getState().tabs[0]!.id
  const inflight = editorProps.commit!(draft.content, '第一段改后\n\n第二段', [submitted])

  await act(async () => {
    useEditorStore.getState().updateTabContent(tabId, editedBody)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(target, [addedLater], editedBody)
  })

  let committed: boolean | void = undefined
  await act(async () => {
    release()
    committed = await inflight
  })

  expect(useEditorStore.getState().tabs[0]).toMatchObject({
    content: editedBody,
    dirty: true,
  })
  expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toEqual([addedLater])
  expect(committed).toBe(false)
})
