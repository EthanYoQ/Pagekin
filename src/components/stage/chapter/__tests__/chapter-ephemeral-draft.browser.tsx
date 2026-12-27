import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import '../../../../index.css'

import { globalEventBus } from '../../../../shared/event-bus'
import { createHumanConfirmedReviewSnapshot, serializeHumanConfirmedReviewSnapshot } from '../../../../shared/human-confirmed-review'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { makeChapterDraftEphemeralTarget, useChapterEphemeralDraftStore } from '../../../../stores/chapter-ephemeral-draft-store'
import { discardCurrentProjectEditorChanges } from '../../../../stores/editor-discard'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { navigate } from '../../../../stores/navigation/navigation-intents'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { openDraftTab } from '../../../../stores/open-draft-tab'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { itemFinding } from '../../../editor/review-checklist'
import StageWorkspace from '../../StageWorkspace'
import { BLUEPRINT, ORIGINAL, SESSION, chapterProject, createChapterBackend, generationModel, reopenOf } from './chapter-fixture'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const original = {
  editor: useEditorStore.getState(),
  project: useProjectStore.getState(),
  drafts: useDraftStore.getState(),
  stage: useStageStore.getState(),
  llm: useLLMStore.getState(),
  workflow: useWorkflowStore.getState(),
}

let root: Root
let host: HTMLDivElement
let backend: ReturnType<typeof createChapterBackend>

async function openChapter(chapterNumber: number, fields: { content?: string; reviewed: boolean }) {
  const draft = backend.addDraft({ status: 'draft', chapterNumber, ...(fields.content ? { content: fields.content } : {}) })
  const review = fields.reviewed ? backend.addReview(draft) : null
  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  await act(async () => {
    await openDraftTab(
      useDraftStore.getState().draftsByChapter[chapterNumber]!.find(candidate => candidate.id === draft.id)!,
      `第 ${chapterNumber} 章`,
      SESSION,
    )
  })
  return { draft, review }
}

async function annotate(line: string, note: string) {
  await act(async () => page.getByText(line, { exact: true }).click({ clickCount: 3 }))
  await expect.element(page.getByRole('toolbar', { name: '选中文字的操作' })).toBeVisible()
  await act(async () => page.getByRole('button', { name: '添加批注' }).click())
  await act(async () => page.getByRole('textbox', { name: '批注意见' }).fill(note))
  await act(async () => page.getByRole('button', { name: '添加批注' }).click())
}

const reviewSheet = () => page.getByRole('complementary', { name: /审稿/ })
const dock = () => page.getByRole('region', { name: '本章批注' })
const activeEditorView = () => {
  const dom = host.querySelector<HTMLElement>('.cm-editor')
  if (!dom) throw new Error('CodeMirror editor not mounted')
  const view = EditorView.findFromDOM(dom)
  if (!view) throw new Error('CodeMirror EditorView unavailable')
  return view
}

beforeEach(async () => {
  await page.viewport(1280, 900)
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  backend = createChapterBackend()
  backend.install()
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: chapterProject() })
  setActiveProjectSessionContext(SESSION)
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useStageStore.setState({
    work: { session: SESSION, architecture: {}, blueprints: [{ chapterNumber: 3, title: BLUEPRINT.title }, { chapterNumber: 4, title: '空站台' }] },
    spineFacts: SESSION,
    chapterRequest: null,
    writeRequest: null,
    sheet: null,
  })
  useLLMStore.setState({ models: [generationModel('grok')], defaultModelId: 'grok', loaded: true })
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'display:flex;flex-direction:column;height:900px;width:1280px'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<StageWorkspace library={false} focus={false} />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  const toasts = document.querySelectorAll<HTMLButtonElement>('.pi-toast:not([data-exiting]) button[aria-label="关闭通知"]')
  for (const close of toasts) await act(async () => close.click())
  await new Promise(resolve => setTimeout(resolve, 160))
  host.remove()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useEditorStore.setState(original.editor, true)
  useProjectStore.setState(original.project, true)
  useDraftStore.setState(original.drafts, true)
  useStageStore.setState(original.stage, true)
  useLLMStore.setState(original.llm, true)
  useWorkflowStore.setState(original.workflow, true)
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

describe('审稿修稿意见与未执行行内批注跨页保留（#1413 / #1398）', () => {
  it('修改审稿勾选、编辑条目、新增自定义意见与总体修稿指导后切去设定页再切回：全部原样保留，新一轮审稿或定稿后自动重置', async () => {
    const { draft } = await openChapter(3, { reviewed: true })
    const chapterTabId = useEditorStore.getState().activeTabId!
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(page.getByRole('button', { name: '按 2 项意见修稿' })).toBeVisible()

    await act(async () => reviewSheet().getByRole('checkbox', { name: /晚点与道歉两句信息重叠/ }).element().closest('label')!.click())
    await act(async () => reviewSheet().getByRole('button', { name: '编辑' }).first().click())
    await act(async () => reviewSheet().getByRole('textbox', { name: '审稿问题' }).first().fill('母亲离开的时间线需与第 2 章对齐。'))
    await act(async () => reviewSheet().getByRole('button', { name: '收起' }).first().click())

    await act(async () => reviewSheet().getByRole('button', { name: '添加我的意见' }).click())
    await act(async () => reviewSheet().getByRole('textbox', { name: '审稿问题' }).fill('结尾要停在林舟回头之前。'))

    await act(async () => reviewSheet().element().querySelector<HTMLElement>('.stage-ch-guidance > summary')!.click())
    await act(async () => reviewSheet().getByRole('textbox', { name: '总体修稿指导' }).fill('保持本章冷峻克制的叙事节奏。'))
    await expect.element(page.getByRole('button', { name: '按 2 项意见修稿' })).toBeVisible()

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    await expect.element(reviewSheet()).not.toBeInTheDocument()
    expect(host.querySelector('.stage-ch')).toBeNull()

    await act(async () => useEditorStore.getState().setActiveTab(chapterTabId))
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(page.getByRole('button', { name: '按 2 项意见修稿' })).toBeVisible()
    await expect.element(reviewSheet().getByText('母亲离开的时间线需与第 2 章对齐。')).toBeVisible()
    await expect.element(reviewSheet().getByRole('checkbox', { name: /晚点与道歉两句信息重叠/ })).not.toBeChecked()
    await expect.element(reviewSheet().getByRole('textbox', { name: '审稿问题' })).toHaveValue('结尾要停在林舟回头之前。')
    await expect.element(reviewSheet().getByRole('textbox', { name: '总体修稿指导' })).toHaveValue('保持本章冷峻克制的叙事节奏。')

    const freshReviewJson = JSON.stringify({
      summary: '新一轮审稿结论。',
      items: [
        { category: '结构', severity: 'warning', description: '新审稿唯一一条建议。' },
      ],
    })
    backend.addReview(draft, freshReviewJson)
    await act(async () => globalEventBus.emit('WORKFLOW_COMPLETE', { type: 'review', projectPath: SESSION.projectPath, projectSession: SESSION, runId: 'review-2' }))

    await expect.element(reviewSheet().getByText('新一轮审稿结论。', { exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '按 1 项意见修稿' })).toBeVisible()
    await expect.element(reviewSheet().getByText('母亲离开的时间线需与第 2 章对齐。')).not.toBeInTheDocument()
    expect(reviewSheet().getByRole('textbox', { name: '审稿问题' }).elements()).toEqual([])
  })

  it('添加未执行行内批注后切去设定页或另一章再切回：右侧批注栏与编辑器高亮完整恢复，不串章，越界时安全裁剪或丢弃不崩溃', async () => {
    const { draft: draft3 } = await openChapter(3, { reviewed: true })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await annotate('雨从傍晚开始就没有停过。', '放慢起笔节奏')
    await annotate('他第三次展开信纸。', '写出信纸上的字迹')
    await expect.element(dock()).toBeVisible()
    await expect.element(page.getByText('本章批注 · 2')).toBeVisible()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(2)

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    expect(host.querySelector('.stage-ch')).toBeNull()

    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(dock()).toBeVisible()
    await expect.element(page.getByText('本章批注 · 2')).toBeVisible()
    await expect.element(dock().getByText('写出信纸上的字迹')).toBeVisible()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(2)

    const ch4 = await openChapter(4, { reviewed: false, content: '第四章空站台只有风声。' })
    const ch4TabId = useEditorStore.getState().activeTabId!
    await expect.element(page.getByText('第四章空站台只有风声。')).toBeVisible()
    await expect.element(dock()).not.toBeInTheDocument()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(0)

    const partiallyTruncated = '雨从傍晚开始'
    draft3.content = partiallyTruncated
    await act(async () => {
      useEditorStore.getState().updateTabContent(ch3TabId, partiallyTruncated)
      useEditorStore.getState().setActiveTab(ch3TabId)
    })
    await expect.element(page.getByText('本章批注 · 1')).toBeVisible()
    await expect.element(dock().getByText('放慢起笔节奏')).toBeVisible()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(1)
    expect(host.querySelector('.cm-editor-annotation')?.textContent).toBe('雨从傍晚开始')

    await act(async () => useEditorStore.getState().setActiveTab(ch4TabId))
    await annotate('第四章空站台只有风声。', '删除前测试清理')
    expect(Object.keys(useChapterEphemeralDraftStore.getState().byDraft)).toHaveLength(2)
    await act(async () => page.getByRole('button', { name: '更多操作' }).click())
    await act(async () => page.getByRole('menuitem', { name: '删除这一稿…' }).click())
    await act(async () => page.getByRole('dialog', { name: `删除第 4 章 v${ch4.draft.version}？` }).getByRole('button', { name: '删除这一稿' }).click())
    expect(Object.keys(useChapterEphemeralDraftStore.getState().byDraft)).toHaveLength(1)
  })

  it('批注执行提交、定稿或关闭作品时清理暂存批注，切回后不会幽灵残留', async () => {
    const answer = backend.invoke.getMockImplementation()!
    let recovery: { view: object; modelId: string; sourceStatus: string; context: object } | null = null
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-get') return []
      if (channel === 'editor-inline:begin') {
        const input = (args[0] as { input: { documentText: string } }).input
        const documentHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.documentText))), byte => byte.toString(16).padStart(2, '0')).join('')
        const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root', runId: 'batch' }
        recovery = { view: { handle, status: 'running', artifacts: [] }, modelId: 'grok', sourceStatus: 'current', context: { ...input, kind: 'author-draft', documentHash } }
        return recovery
      }
      if (channel === 'editor-inline:execute') {
        const content = ORIGINAL.replace('他第三次展开信纸。', '他第三次展开信纸，上面只有两个字：等我。')
        const run = { ...recovery!.view, status: 'completed', artifacts: [{ ...(recovery!.view as { handle: object }).handle, artifactId: 'proof', textHash: 'proof-hash', text: content, status: 'completed', compositionEligible: true }] }
        recovery = { ...recovery!, view: run }
        return { run, sourceStatus: 'current', outcome: { status: 'completed', content, finishReason: 'stop', receipt: { finishReason: 'stop' } } }
      }
      if (channel === 'editor-inline:read-recovery') return recovery
      if (channel === 'editor-inline:delivered') return undefined
      if (channel === 'db:annotation-commit') {
        const { draftId, after } = args[0] as { draftId: number; after: string }
        Object.assign(backend.state.drafts.find(draft => draft.id === draftId)!, { content: after })
        return { success: true }
      }
      return answer(channel, ...args)
    })

    const { draft } = await openChapter(3, { reviewed: false })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await annotate('他第三次展开信纸。', '写出信纸上的字')
    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    const review = page.getByRole('region', { name: '批注修改对比' })
    await expect.element(review).toBeVisible()
    await act(async () => review.getByRole('button', { name: '接受全部' }).click())
    await expect.element(dock()).not.toBeInTheDocument()

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(dock()).not.toBeInTheDocument()

    await annotate('雨从傍晚开始就没有停过。', '写出雨声')
    await expect.element(dock()).toBeVisible()
    expect(Object.keys(useChapterEphemeralDraftStore.getState().byDraft)).toHaveLength(1)

    await act(async () => {
      draft.status = 'finalized'
      globalEventBus.emit('FINALIZE_COMPLETE', {
        tabId: ch3TabId,
        chapterNumber: 3,
        chapterTitle: BLUEPRINT.title,
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        draftId: draft.id,
        finalizationId: 'fin-3',
        contentHash: 'd'.repeat(64),
        contentRevision: 1,
        snapshotContent: draft.content,
        publicationStatus: 'published',
      })
    })
    expect(useChapterEphemeralDraftStore.getState().byDraft).toEqual({})

    await openChapter(4, { reviewed: false, content: '第四章空站台只有风声。' })
    await annotate('第四章空站台只有风声。', '补充风向细节')
    expect(Object.keys(useChapterEphemeralDraftStore.getState().byDraft)).toHaveLength(1)

    await act(async () => useProjectStore.setState({ currentProject: null }))
    expect(useChapterEphemeralDraftStore.getState().session).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().byDraft).toEqual({})
  })

  it('含 CRLF 文本恢复批注 selectedText 无偏移，且编辑器内打字新增段落后打批注切页往返完整保留', async () => {
    const crlfContent = [
      '雨从傍晚开始就没有停过。',
      '最后一班列车晚点了十七分钟。',
      '他第三次展开信纸。',
    ].join('\r\n\r\n')
    await openChapter(3, { reviewed: false, content: crlfContent })
    const ch3TabId = useEditorStore.getState().activeTabId!

    await annotate('他第三次展开信纸。', '写出信纸上的字迹')
    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(dock().getByRole('button', { name: '定位批注 1' })).toHaveTextContent('他第三次展开信纸。')

    const view = activeEditorView()
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\n守塔人把煤油灯吹灭了。' } })
    })
    await annotate('守塔人把煤油灯吹灭了。', '补出风吹门缝的声音')
    await expect.element(page.getByText('本章批注 · 2')).toBeVisible()

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    expect(host.querySelector('.stage-ch')).toBeNull()

    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(dock()).toBeVisible()
    await expect.element(page.getByText('本章批注 · 2')).toBeVisible()
    await expect.element(dock().getByRole('button', { name: '定位批注 1' })).toHaveTextContent('他第三次展开信纸。')
    await expect.element(dock().getByRole('button', { name: '定位批注 2' })).toHaveTextContent('守塔人把煤油灯吹灭了。')
    await expect.element(dock().getByText('补出风吹门缝的声音')).toBeVisible()
    expect([...host.querySelectorAll('.cm-editor-annotation')].map(node => node.textContent)).toEqual([
      '他第三次展开信纸。',
      '守塔人把煤油灯吹灭了。',
    ])
  })

  it('放弃未保存修改切换版本后再切回原稿：旧脏稿批注被清理，绝不错挂到原稿无关句子上', async () => {
    const v1 = backend.addDraft({
      status: 'draft',
      chapterNumber: 3,
      version: 1,
      content: '雨从傍晚开始就没有停过。\n\n最后一班列车晚点了十七分钟。',
    })
    backend.addDraft({
      status: 'draft',
      chapterNumber: 3,
      version: 2,
      content: '第二稿从车站钟楼写起。',
    })
    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === v1.id)!,
        '第 3 章',
        SESSION,
      )
    })

    const view = activeEditorView()
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 12, insert: '站台上的挂钟停在十一点半。' } })
    })
    await annotate('站台上的挂钟停在十一点半。', '强化时间压迫感')
    await expect.element(page.getByText('本章批注 · 1')).toBeVisible()

    await act(async () => page.getByRole('button', { name: /本章版本：/ }).click())
    await act(async () => page.getByRole('menuitemradio', { name: /草稿 v2/ }).click())
    await act(async () => page.getByRole('dialog', { name: '切换前保存修改？' }).getByRole('button', { name: '放弃修改并切换' }).click())
    await expect.element(page.getByText('第二稿从车站钟楼写起。')).toBeVisible()
    await expect.element(dock()).not.toBeInTheDocument()

    await act(async () => page.getByRole('button', { name: /本章版本：/ }).click())
    await act(async () => page.getByRole('menuitemradio', { name: /草稿 v1/ }).click())
    await expect.element(page.getByText('雨从傍晚开始就没有停过。')).toBeVisible()
    await expect.element(dock()).not.toBeInTheDocument()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(0)
  })

  it('从另一开着审稿侧页的已审稿章切回带未执行批注的已审稿章时，右侧让位显示本章批注栏', async () => {
    await openChapter(3, { reviewed: true })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await annotate('雨从傍晚开始就没有停过。', '放慢起笔节奏')
    await expect.element(dock()).toBeVisible()
    await expect.element(reviewSheet()).not.toBeInTheDocument()

    await openChapter(4, { reviewed: true, content: '第四章空站台只有风声。' })
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(dock()).not.toBeInTheDocument()

    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(dock()).toBeVisible()
    await expect.element(page.getByText('本章批注 · 1')).toBeVisible()
    await expect.element(reviewSheet()).not.toBeInTheDocument()
  })

  it('重新打开定稿章复用既有重开稿（created: false）时保留该重开稿上的未提交批注', async () => {
    const finalized = backend.addDraft({
      status: 'finalized',
      chapterNumber: 3,
      version: 1,
      content: ORIGINAL,
    })
    const reopened = backend.addDraft({
      status: 'draft',
      chapterNumber: 3,
      version: 2,
      content: ORIGINAL,
      ...reopenOf(finalized),
    })
    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === reopened.id)!,
        '第 3 章 v2',
        SESSION,
      )
    })
    const reopenedTabId = useEditorStore.getState().activeTabId!
    await annotate('雨从傍晚开始就没有停过。', '重开稿未提交批注')
    await expect.element(page.getByText('本章批注 · 1')).toBeVisible()
    await act(async () => useEditorStore.getState().closeTab(reopenedTabId))

    await act(async () => {
      useDraftStore.setState(state => ({
        draftsByChapter: {
          ...state.draftsByChapter,
          3: state.draftsByChapter[3]!.filter(candidate => candidate.id === finalized.id),
        },
      }))
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]![0]!,
        '第 3 章',
        SESSION,
      )
    })
    await act(async () => page.getByRole('button', { name: '重新打开修改' }).click())
    await act(async () => page.getByRole('dialog', { name: '重新打开第 3 章？' }).getByRole('button', { name: '重新打开' }).click())

    await expect.element(dock()).toBeVisible()
    await expect.element(page.getByText('本章批注 · 1')).toBeVisible()
    await expect.element(dock().getByText('重开稿未提交批注')).toBeVisible()
  })

  it('确认不修改后继续重新勾选 author-waived 条目并填写指导，切页往返后原样保留', async () => {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review = backend.addReview(draft)
    backend.state.cycles.set(review.id, {
      cycleId: `cycle-${review.id}`,
      reviewId: review.id,
      revisionStatus: 'not-generated',
      recheckCount: 0,
      findings: [
        { findingId: 'finding-0', reviewItemIndex: 0, category: '前后矛盾', kind: 'objective', status: 'unresolved' },
        { findingId: 'finding-1', reviewItemIndex: 1, category: '节奏', kind: 'literary', status: 'author-waived' },
      ],
    })
    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
        '第 3 章',
        SESSION,
      )
    })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(page.getByRole('button', { name: '按 1 项意见修稿' })).toBeVisible()

    await act(async () => reviewSheet().getByRole('button', { name: '不修改此项' }).click())
    await expect.element(page.getByRole('button', { name: '确认不修改' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: '确认不修改' }).click())
    await expect.element(reviewSheet().getByText('已按你的勾选保存清单，AI 原审稿没动。')).toBeVisible()

    await act(async () => reviewSheet().getByRole('checkbox', { name: /晚点与道歉两句信息重叠/ }).element().closest('label')!.click())
    await act(async () => reviewSheet().element().querySelector<HTMLElement>('.stage-ch-guidance > summary')!.click())
    await act(async () => reviewSheet().getByRole('textbox', { name: '总体修稿指导' }).fill('还是把晚点那句删精炼些。'))
    await expect.element(page.getByRole('button', { name: '按 1 项意见修稿' })).toBeVisible()

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    expect(host.querySelector('.stage-ch')).toBeNull()

    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(page.getByRole('button', { name: '按 1 项意见修稿' })).toBeVisible()
    await expect.element(reviewSheet().getByRole('checkbox', { name: /晚点与道歉两句信息重叠/ })).toBeChecked()
    await expect.element(reviewSheet().getByRole('textbox', { name: '总体修稿指导' })).toHaveValue('还是把晚点那句删精炼些。')
  })

  it('confirmChecklist 异步期间的新修改不被完成回调误清，且挂载非当前作品的残留标签不会清空活跃作品暂存', async () => {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review = backend.addReview(draft)
    backend.state.cycles.set(review.id, {
      cycleId: `cycle-${review.id}`,
      reviewId: review.id,
      revisionStatus: 'not-generated',
      recheckCount: 0,
      findings: [
        { findingId: 'finding-0', reviewItemIndex: 0, category: '前后矛盾', kind: 'objective', status: 'unresolved' },
        { findingId: 'finding-1', reviewItemIndex: 1, category: '节奏', kind: 'literary', status: 'author-waived' },
      ],
    })
    let releaseCreate!: () => void
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
    const answer = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:review-create') await createGate
      return answer(channel, ...args)
    })

    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
        '第 3 章',
        SESSION,
      )
    })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await expect.element(reviewSheet()).toBeVisible()

    await act(async () => reviewSheet().getByRole('button', { name: '不修改此项' }).click())
    await act(async () => page.getByRole('button', { name: '确认不修改' }).click())

    await act(async () => {
      reviewSheet().element().querySelector<HTMLElement>('.stage-ch-guidance > summary')!.click()
    })
    await act(async () => {
      await reviewSheet().getByRole('textbox', { name: '总体修稿指导' }).fill('异步确认期间新增的指导。')
    })
    await act(async () => { releaseCreate() })

    await act(async () => {
      useEditorStore.getState().openFile({
        id: 'foreign-chapter',
        name: '其他作品章节',
        type: 'chapter',
        filePath: 'ai-novel://draft/999',
        chapterNumber: 1,
        projectKey: 'C:\\novels\\other-book',
        content: '其他作品内容',
      })
    })
    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(reviewSheet().getByRole('textbox', { name: '总体修稿指导' })).toHaveValue('异步确认期间新增的指导。')
  })

  it('已存在确认快照或在已审稿章节正文打字重渲染时，db:review-get-latest 不重复触发且 byDraft 不无故重写', async () => {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const rawReview = backend.addReview(draft)
    backend.state.cycles.set(rawReview.id, {
      cycleId: `cycle-${rawReview.id}`,
      reviewId: rawReview.id,
      revisionStatus: 'not-generated',
      recheckCount: 0,
      findings: [
        { findingId: 'finding-0', reviewItemIndex: 0, category: '前后矛盾', kind: 'objective', status: 'unresolved' },
        { findingId: 'finding-1', reviewItemIndex: 1, category: '节奏', kind: 'literary', status: 'unresolved' },
      ],
    })
    const confirmedSnapshot = createHumanConfirmedReviewSnapshot({
      sourceReviewId: rawReview.id,
      sourceDraft: {
        id: draft.id,
        chapterNumber: 3,
        version: draft.version,
        status: 'draft',
        content: draft.content,
      },
      cycleId: `cycle-${rawReview.id}`,
      summary: '已确认摘要',
      authorGuidance: '已落库确认指导',
      items: [
        {
          category: '前后矛盾',
          severity: 'error',
          description: '母亲三十年前已离开，此处写她去年还在车站。',
          findingId: 'finding-0',
          decision: 'apply',
          origin: 'ai',
        },
      ],
    })!
    const answer = backend.invoke.getMockImplementation()!
    let latestCalls = 0
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:review-get-latest') {
        latestCalls += 1
        return {
          id: rawReview.id + 100,
          baseDraftId: draft.id,
          reviewIndex: 2,
          content: serializeHumanConfirmedReviewSnapshot(confirmedSnapshot),
          createdAt: '2026-10-12 20:10:00',
        }
      }
      return answer(channel, ...args)
    })

    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
        '第 3 章',
        SESSION,
      )
    })
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(reviewSheet().getByText('已按你的勾选保存清单，AI 原审稿没动。')).toBeVisible()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(latestCalls).toBe(1)

    const view = activeEditorView()
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\n新增一句正文触发重渲染。' } })
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(latestCalls).toBe(1)

    await act(async () => {
      await reviewSheet().getByRole('textbox', { name: '总体修稿指导' }).fill('修改一次指导')
    })
    const byDraftBeforeTyping = useChapterEphemeralDraftStore.getState().byDraft
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: '又打几个字。' } })
    })
    expect(useChapterEphemeralDraftStore.getState().byDraft).toBe(byDraftBeforeTyping)
  })

  it('confirmChecklist 异步期间切页卸载并重挂载后在新实例中的修改不被旧实例完成回调误清，且作者补充项不误绑 AI findingId', async () => {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review = backend.addReview(draft)
    const cycle = {
      cycleId: `cycle-${review.id}`,
      reviewId: review.id,
      revisionStatus: 'not-generated' as const,
      recheckCount: 0 as const,
      findings: [
        { findingId: 'finding-0', reviewItemIndex: 0, category: '前后矛盾', kind: 'objective' as const, status: 'unresolved' as const },
        { findingId: 'finding-1', reviewItemIndex: 1, category: '节奏', kind: 'literary' as const, status: 'author-waived' as const },
      ],
    }
    backend.state.cycles.set(review.id, cycle)

    expect(itemFinding({
      id: 'author-1',
      reviewItemIndex: 1,
      category: '作者补充',
      severity: 'warning',
      description: '自添意见恰好落在索引 1',
      decision: 'apply',
      origin: 'author',
    }, cycle)).toBeUndefined()

    let releaseCreate!: () => void
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
    const answer = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:review-create') await createGate
      return answer(channel, ...args)
    })

    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
        '第 3 章',
        SESSION,
      )
    })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await expect.element(reviewSheet()).toBeVisible()

    await act(async () => reviewSheet().getByRole('button', { name: '不修改此项' }).click())
    await act(async () => page.getByRole('button', { name: '确认不修改' }).click())

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    expect(host.querySelector('.stage-ch')).toBeNull()

    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(reviewSheet()).toBeVisible()
    await act(async () => {
      reviewSheet().element().querySelector<HTMLElement>('.stage-ch-guidance > summary')!.click()
    })
    await act(async () => {
      await reviewSheet().getByRole('textbox', { name: '总体修稿指导' }).fill('重挂载实例 B 新增的指导')
    })

    await act(async () => { releaseCreate() })
    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(reviewSheet()).toBeVisible()
    await expect.element(reviewSheet().getByRole('textbox', { name: '总体修稿指导' })).toHaveValue('重挂载实例 B 新增的指导')
  })

  it('只读定稿章打开审稿报告时禁用编辑控件，不暴露添加意见、编辑按钮与总体修稿指导输入框', async () => {
    const finalized = backend.addDraft({
      status: 'finalized',
      chapterNumber: 3,
      version: 1,
      content: ORIGINAL,
    })
    const review = backend.addReview(finalized)
    backend.state.cycles.set(review.id, {
      cycleId: `cycle-${review.id}`,
      reviewId: review.id,
      revisionStatus: 'not-generated',
      recheckCount: 0,
      findings: [
        { findingId: 'finding-0', reviewItemIndex: 0, category: '前后矛盾', kind: 'objective', status: 'unresolved' },
        { findingId: 'finding-1', reviewItemIndex: 1, category: '节奏', kind: 'literary', status: 'unresolved' },
      ],
    })
    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === finalized.id)!,
        '第 3 章',
        SESSION,
      )
    })
    await expect.element(page.getByText('已定稿，只读')).toBeVisible()
    await act(async () => page.getByRole('button', { name: '更多操作' }).click())
    await act(async () => page.getByRole('menuitem', { name: '审稿报告' }).click())
    await expect.element(reviewSheet()).toBeVisible()
    expect(reviewSheet().getByRole('checkbox').elements()).toEqual([])
    expect(reviewSheet().getByRole('button', { name: '编辑' }).elements()).toEqual([])
    expect(reviewSheet().getByRole('button', { name: '不修改此项' }).elements()).toEqual([])
    expect(reviewSheet().getByRole('button', { name: '添加我的意见' }).elements()).toEqual([])
    expect(reviewSheet().getByRole('textbox', { name: '总体修稿指导' }).elements()).toEqual([])
  })

  it('已挂载固定页签外部放弃清理同步、MergeView 稍后合并保留而完成合并清理、版本切换失败保留批注及 CRLF 外部同步不冲掉批注', async () => {
    const crlfDoc = [
      '雨从傍晚开始就没有停过。',
      '最后一班列车晚点了十七分钟。',
      '他第三次展开信纸。',
    ].join('\r\n\r\n')
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3, version: 1, content: crlfDoc })
    const v2 = backend.addDraft({ status: 'draft', chapterNumber: 3, version: 2, content: '第二稿内容。' })
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(target, [{
      id: 'pre-crlf',
      from: 0,
      to: 12,
      selectedText: '雨从傍晚开始就没有停过。',
      instruction: '预存 CRLF 首段批注',
    }], crlfDoc)

    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
        '第 3 章',
        SESSION,
      )
    })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await expect.element(dock()).toBeVisible()
    await expect.element(dock().getByText('预存 CRLF 首段批注')).toBeVisible()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(1)
    expect(useEditorStore.getState().tabs.find(tab => tab.id === ch3TabId)?.dirty).toBeFalsy()

    const updatedCrlfDoc = [
      '雨从傍晚开始就没有停过。',
      '最后一班列车晚点了二十分钟。',
      '他第三次展开信纸。',
    ].join('\r\n\r\n')
    draft.content = updatedCrlfDoc
    await act(async () => {
      useEditorStore.getState().syncTabContent(ch3TabId, updatedCrlfDoc)
    })
    await expect.element(dock().getByText('预存 CRLF 首段批注')).toBeVisible()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(1)

    await act(async () => {
      useEditorStore.setState(state => ({
        tabs: state.tabs.map(tab => tab.id === ch3TabId ? { ...tab, pinned: true } : tab),
      }))
    })
    let view = activeEditorView()
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\n未保存脏段落。' } })
    })

    const answer = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:draft-get-full' && args[0] === v2.id) {
        throw new Error('READ_DEST_DRAFT_FAILED')
      }
      return answer(channel, ...args)
    })
    await act(async () => page.getByRole('button', { name: /本章版本：/ }).click())
    await act(async () => page.getByRole('menuitemradio', { name: /草稿 v2/ }).click())
    await act(async () => page.getByRole('dialog', { name: '切换前保存修改？' }).getByRole('button', { name: '放弃修改并切换' }).click())
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toHaveLength(1)
    await expect.element(dock().getByText('预存 CRLF 首段批注')).toBeVisible()
    backend.invoke.mockImplementation(answer)

    await act(async () => {
      discardCurrentProjectEditorChanges(SESSION.projectPath, SESSION)
    })
    await expect.element(dock()).not.toBeInTheDocument()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(0)

    view = activeEditorView()
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: '按键不再复活旧批注。' } })
    })
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toEqual([])
    await expect.element(dock()).not.toBeInTheDocument()

    await act(async () => {
      draft.content = ORIGINAL
      useEditorStore.getState().syncTabContent(ch3TabId, ORIGINAL)
      useEditorStore.getState().markTabSaved(ch3TabId, ORIGINAL)
    })
    await annotate('雨从傍晚开始就没有停过。', '合并前保留批注')
    await expect.element(dock().getByText('合并前保留批注')).toBeVisible()

    backend.addRevision(draft, 'refine')
    await act(async () => {
      globalEventBus.emit('WORKFLOW_COMPLETE', {
        type: 'refine',
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        runId: 'rev-1',
      })
    })
    const mergeRegion = page.getByRole('region', { name: '修稿合并' })
    await expect.element(mergeRegion).toBeVisible()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toHaveLength(1)

    await act(async () => mergeRegion.getByRole('button', { name: '稍后再合并' }).click())
    await expect.element(dock().getByText('合并前保留批注')).toBeVisible()
    expect(host.querySelectorAll('.cm-editor-annotation')).toHaveLength(1)

    await act(async () => page.getByRole('button', { name: '打开修稿合并' }).click())
    await expect.element(mergeRegion).toBeVisible()
    await act(async () => mergeRegion.getByRole('button', { name: '全部用修稿' }).click())
    await act(async () => mergeRegion.getByRole('button', { name: '完成合并' }).click())
    await expect.element(mergeRegion).not.toBeInTheDocument()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toEqual([])
    await expect.element(dock()).not.toBeInTheDocument()
  })

  it('未编辑的 CRLF 草稿直接统一修改并接受全部可正常落库且落定页签状态', async () => {
    const answer = backend.invoke.getMockImplementation()!
    let recovery: { view: object; modelId: string; sourceStatus: string; context: object } | null = null
    const crlfOriginal = '雨从傍晚开始就没有停过。\r\n\r\n他第三次展开信纸。'
    const lfBefore = '雨从傍晚开始就没有停过。\n\n他第三次展开信纸。'
    const lfAfterCrlf = '雨从傍晚开始就没有停过。\n\n他第三次展开信纸，上面写着归期。'
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-get') return []
      if (channel === 'editor-inline:begin') {
        const input = (args[0] as { input: { documentText: string } }).input
        const documentHash = Array.from(
          new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.documentText))),
          byte => byte.toString(16).padStart(2, '0'),
        ).join('')
        const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root', runId: 'batch-crlf' }
        recovery = {
          view: { handle, status: 'running', artifacts: [] },
          modelId: 'grok',
          sourceStatus: 'current',
          context: { ...input, kind: 'author-draft', documentHash },
        }
        return recovery
      }
      if (channel === 'editor-inline:execute') {
        const run = {
          ...recovery!.view,
          status: 'completed',
          artifacts: [{
            ...(recovery!.view as { handle: object }).handle,
            artifactId: 'proof',
            textHash: 'proof-hash',
            text: lfAfterCrlf,
            status: 'completed',
            compositionEligible: true,
          }],
        }
        recovery = { ...recovery!, view: run }
        return {
          run,
          sourceStatus: 'current',
          outcome: { status: 'completed', content: lfAfterCrlf, finishReason: 'stop', receipt: { finishReason: 'stop' } },
        }
      }
      if (channel === 'editor-inline:read-recovery') return recovery
      if (channel === 'editor-inline:delivered') return undefined
      if (channel === 'db:annotation-commit') {
        const { draftId, expectedSaved, after } = args[0] as { draftId: number; expectedSaved: string; after: string }
        const targetDraft = backend.state.drafts.find(candidate => candidate.id === draftId)!
        if (targetDraft.content !== expectedSaved) throw new Error('SOURCE_DRAFT_CHANGED')
        Object.assign(targetDraft, { content: after })
        return { success: true }
      }
      return answer(channel, ...args)
    })

    const { draft } = await openChapter(3, { reviewed: false, content: crlfOriginal })
    const ch3TabId = useEditorStore.getState().activeTabId!
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!

    await annotate('他第三次展开信纸。', '补出信纸字迹')
    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    const review = page.getByRole('region', { name: '批注修改对比' })
    await expect.element(review).toBeVisible()
    await act(async () => review.getByRole('button', { name: '接受全部' }).click())
    await expect.element(dock()).not.toBeInTheDocument()
    const commitCalls = backend.invoke.mock.calls.filter(([channel]) => channel === 'db:annotation-commit')
    expect(commitCalls).toHaveLength(1)
    expect(commitCalls[0]![1]).toMatchObject({
      draftId: draft.id,
      expectedSaved: crlfOriginal,
      before: lfBefore,
      after: lfAfterCrlf,
    })
    expect(activeEditorView().state.doc.toString()).toBe(lfAfterCrlf)
    expect(useEditorStore.getState().tabs.find(tab => tab.id === ch3TabId)).toMatchObject({
      content: lfAfterCrlf,
      savedContent: lfAfterCrlf,
      dirty: false,
    })
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toEqual([])
  })

  it('db:annotation-commit 在途期间切页重挂：未改文新增批注仅消费已提交项并保留新批注，改文新增批注返回 false 不清空新批注', async () => {
    const answer = backend.invoke.getMockImplementation()!
    let recovery: { view: object; modelId: string; sourceStatus: string; context: object } | null = null
    let nextGeneratedText = ''
    let holdCommit: Promise<void> | null = null
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-get') return []
      if (channel === 'editor-inline:begin') {
        const input = (args[0] as { input: { documentText: string } }).input
        const documentHash = Array.from(
          new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.documentText))),
          byte => byte.toString(16).padStart(2, '0'),
        ).join('')
        const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root', runId: 'batch-late' }
        recovery = {
          view: { handle, status: 'running', artifacts: [] },
          modelId: 'grok',
          sourceStatus: 'current',
          context: { ...input, kind: 'author-draft', documentHash },
        }
        return recovery
      }
      if (channel === 'editor-inline:execute') {
        const run = {
          ...recovery!.view,
          status: 'completed',
          artifacts: [{
            ...(recovery!.view as { handle: object }).handle,
            artifactId: 'proof',
            textHash: 'proof-hash',
            text: nextGeneratedText,
            status: 'completed',
            compositionEligible: true,
          }],
        }
        recovery = { ...recovery!, view: run }
        return {
          run,
          sourceStatus: 'current',
          outcome: { status: 'completed', content: nextGeneratedText, finishReason: 'stop', receipt: { finishReason: 'stop' } },
        }
      }
      if (channel === 'editor-inline:read-recovery') return recovery
      if (channel === 'editor-inline:delivered') return undefined
      if (channel === 'db:annotation-commit') {
        const { draftId, expectedSaved, after } = args[0] as { draftId: number; expectedSaved: string; after: string }
        const targetDraft = backend.state.drafts.find(candidate => candidate.id === draftId)!
        if (targetDraft.content !== expectedSaved) throw new Error('SOURCE_DRAFT_CHANGED')
        Object.assign(targetDraft, { content: after })
        await holdCommit
        return { success: true }
      }
      return answer(channel, ...args)
    })

    const { draft } = await openChapter(3, { reviewed: false })
    const ch3TabId = useEditorStore.getState().activeTabId!
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!

    let releaseSameBodyCommit!: () => void
    holdCommit = new Promise(resolve => { releaseSameBodyCommit = resolve })
    const firstAfter = ORIGINAL.replace('他第三次展开信纸。', '他第三次展开信纸，上面写着归期。')
    nextGeneratedText = firstAfter
    await annotate('他第三次展开信纸。', '已提交首轮批注')
    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    const review = page.getByRole('region', { name: '批注修改对比' })
    await expect.element(review).toBeVisible()
    await act(async () => review.getByRole('button', { name: '接受全部' }).click())

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    expect(host.querySelector('.stage-ch')).toBeNull()
    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await annotate('雨从傍晚开始就没有停过。', '未改文重挂新增批注')
    await expect.element(page.getByText('本章批注 · 2')).toBeVisible()

    await act(async () => { releaseSameBodyCommit() })
    await expect.element(page.getByText('本章批注 · 1')).toBeVisible()
    expect(activeEditorView().state.doc.toString()).toBe(firstAfter)
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target).map(item => item.instruction)).toEqual([
      '未改文重挂新增批注',
    ])

    let releaseEditedBodyCommit!: () => void
    holdCommit = new Promise(resolve => { releaseEditedBodyCommit = resolve })
    nextGeneratedText = firstAfter.replace('雨从傍晚开始就没有停过。', '雨在午夜渐渐停了。')
    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await expect.element(review).toBeVisible()
    await act(async () => review.getByRole('button', { name: '接受全部' }).click())

    await act(async () => navigate({ kind: 'stage', stage: 'setup' }))
    expect(host.querySelector('.stage-ch')).toBeNull()

    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    const replacementView = activeEditorView()
    await act(async () => {
      replacementView.dispatch({
        changes: { from: replacementView.state.doc.length, insert: '\n\n站台尽头的信号灯亮了。' },
      })
    })
    await annotate('站台尽头的信号灯亮了。', '重挂改文后新增批注')
    await expect.element(dock().getByText('重挂改文后新增批注')).toBeVisible()

    await act(async () => { releaseEditedBodyCommit() })
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(activeEditorView().state.doc.toString()).toContain('站台尽头的信号灯亮了。')
    await expect.element(dock().getByText('重挂改文后新增批注')).toBeVisible()
    expect(
      useChapterEphemeralDraftStore.getState().getInlineAnnotations(target).map(item => item.instruction),
    ).toContain('重挂改文后新增批注')
    expect(
      [...host.querySelectorAll('.cm-editor-annotation')].map(node => node.textContent),
    ).toContain('站台尽头的信号灯亮了。')
  })

  it('章节 A 确认不修改或启动修稿异步挂起期间切到章节 B，释放后绝不覆盖或关闭章节 B 的审稿抽屉', async () => {
    const draft3 = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review3 = backend.addReview(draft3)
    backend.state.cycles.set(review3.id, {
      cycleId: `cycle-${review3.id}`,
      reviewId: review3.id,
      revisionStatus: 'not-generated',
      recheckCount: 0,
      findings: [
        { findingId: 'finding-0', reviewItemIndex: 0, category: '前后矛盾', kind: 'objective', status: 'unresolved' },
        { findingId: 'finding-1', reviewItemIndex: 1, category: '节奏', kind: 'literary', status: 'author-waived' },
      ],
    })
    const draft4 = backend.addDraft({ status: 'draft', chapterNumber: 4, content: '第四章空站台只有风声。' })
    backend.addReview(draft4)

    let holdCh3WaiverCreate = true
    let markCh3CreateEntered!: () => void
    const ch3CreateEntered = new Promise<void>(resolve => { markCh3CreateEntered = resolve })
    let releaseCh3Create!: () => void
    const ch3CreateGate = new Promise<void>(resolve => { releaseCh3Create = resolve })
    let armRevisePhase = false
    let reviseCreateFinished = false
    let markCh3ReviseReadEntered!: () => void
    const ch3ReviseReadEntered = new Promise<void>(resolve => { markCh3ReviseReadEntered = resolve })
    let releaseCh3ReviseRead!: () => void
    const ch3ReviseReadGate = new Promise<void>(resolve => { releaseCh3ReviseRead = resolve })
    const answer = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:review-create' && (args[0] as { baseDraftId?: number })?.baseDraftId === draft3.id) {
        if (holdCh3WaiverCreate) {
          holdCh3WaiverCreate = false
          markCh3CreateEntered()
          await ch3CreateGate
        }
        const created = await answer(channel, ...args)
        if (armRevisePhase) reviseCreateFinished = true
        return created
      }
      if (channel === 'db:draft-get-full' && args[0] === draft3.id && armRevisePhase && reviseCreateFinished) {
        armRevisePhase = false
        markCh3ReviseReadEntered()
        await ch3ReviseReadGate
      }
      return answer(channel, ...args)
    })

    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft3.id)!,
        '第 3 章',
        SESSION,
      )
    })
    const ch3TabId = useEditorStore.getState().activeTabId!
    await expect.element(reviewSheet()).toBeVisible()

    await act(async () => reviewSheet().getByRole('button', { name: '不修改此项' }).click())
    await act(async () => {
      await page.getByRole('button', { name: '确认不修改' }).click()
      await ch3CreateEntered
    })

    await act(async () => {
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[4]!.find(candidate => candidate.id === draft4.id)!,
        '第 4 章',
        SESSION,
      )
    })
    const ch4TabId = useEditorStore.getState().activeTabId!
    const ch4ExpectedSheet = { kind: 'review' as const, filePath: `ai-novel://draft/${draft4.id}` }
    await expect.element(reviewSheet()).toBeVisible()
    expect(useStageStore.getState().sheet).toEqual(ch4ExpectedSheet)

    await act(async () => {
      releaseCh3Create()
      await Promise.resolve()
    })
    expect(useStageStore.getState().sheet).toEqual(ch4ExpectedSheet)
    await expect.element(reviewSheet()).toBeVisible()

    await act(async () => useEditorStore.getState().setActiveTab(ch3TabId))
    await expect.element(reviewSheet()).toBeVisible()
    await act(async () => reviewSheet().getByRole('checkbox', { name: /晚点与道歉两句信息重叠/ }).element().closest('label')!.click())
    await expect.element(page.getByRole('button', { name: '按 1 项意见修稿' })).toBeVisible()

    armRevisePhase = true
    await act(async () => {
      await page.getByRole('button', { name: '按 1 项意见修稿' }).click()
      await ch3ReviseReadEntered
    })
    await act(async () => {
      useEditorStore.getState().setActiveTab(ch4TabId)
      useStageStore.setState({ sheet: ch4ExpectedSheet })
    })
    expect(useStageStore.getState().sheet).toEqual(ch4ExpectedSheet)

    await act(async () => {
      releaseCh3ReviseRead()
      await Promise.resolve()
    })
    expect(useStageStore.getState().sheet).toEqual(ch4ExpectedSheet)
    await expect.element(reviewSheet()).toBeVisible()
  })

  it('恢复失效批注警告：批注栏打开时走栏内无框 Notice 并支持查看副本与知道了，全失效时走右下角 Toast，清空多条弹出危险确认框', async () => {
    const { draft } = await openChapter(3, { reviewed: false })
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!
    const surviving = [
      { id: 's1', from: 0, to: 12, selectedText: '雨从傍晚开始就没有停过。', instruction: '放慢首段节奏' },
      { id: 's2', from: ORIGINAL.indexOf('他第三次展开信纸。'), to: ORIGINAL.indexOf('他第三次展开信纸。') + 9, selectedText: '他第三次展开信纸。', instruction: '补出字迹细节' },
    ]
    await act(async () => {
      useEditorStore.getState().openFile({
        id: 'unsaved-copy:ch3',
        name: '第 3 章 · 批注 · 未保存副本',
        type: 'chapter',
        content: '失效批注备份内容',
        dirty: true,
        unsavedCopy: true,
        projectKey: SESSION.projectPath,
      })
      const ch3Tab = useEditorStore.getState().tabs.find(tab => tab.draftId === draft.id)!
      useEditorStore.getState().setActiveTab(ch3Tab.id)
      useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(target, {
        annotations: surviving,
        docText: ORIGINAL,
        savedContent: ORIGINAL,
        staleWarning: { invalidatedCount: 1, snippets: ['被外部改掉的旧句'] },
      })
    })

    await expect.element(dock()).toBeVisible()
    expect(host.querySelectorAll('.stage-ch-notices .pi-notice')).toHaveLength(0)
    expect(document.querySelector('.pi-toast')).toBeNull()
    await expect.element(dock().getByText('有 1 条批注因正文改动已失效')).toBeVisible()
    await expect.element(dock().getByRole('button', { name: '查看副本' })).toBeVisible()

    await act(async () => dock().getByRole('button', { name: '知道了' }).click())
    await vi.waitFor(() => expect(dock().element().querySelector('.cm-annotations-stale-notice')).toBeNull())
    expect(useChapterEphemeralDraftStore.getState().getStaleAnnotationWarning(target)).toBeNull()

    await act(async () => dock().getByRole('button', { name: '清空…' }).click())
    const confirmDialog = page.getByRole('dialog', { name: '清空本章批注？' })
    await expect.element(confirmDialog).toBeVisible()
    await act(async () => confirmDialog.getByRole('button', { name: '清空全部' }).click())
    await expect.element(dock()).not.toBeInTheDocument()

    await act(async () => {
      useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(target, {
        annotations: [],
        docText: ORIGINAL,
        savedContent: ORIGINAL,
        staleWarning: { invalidatedCount: 2, snippets: ['旧句一', '旧句二'] },
      })
    })
    expect(host.querySelectorAll('.stage-ch-notices .pi-notice')).toHaveLength(0)
    await expect.element(page.getByText('有 2 条批注因正文改动已失效')).toBeVisible()
    await act(async () => page.getByRole('button', { name: '关闭通知' }).click())
    await vi.waitFor(() => expect(document.querySelector('.pi-toast')).toBeNull())
    expect(useChapterEphemeralDraftStore.getState().getStaleAnnotationWarning(target)).toBeNull()
  })

  it('修稿合并卸载正文编辑器或普通内联 AI 预览遮挡批注栏时，失效批注 Toast 不被误抑制', async () => {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3, version: 1, content: ORIGINAL })
    backend.addRevision(draft, 'refine')
    await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!
    const surviving = [
      { id: 'm1', from: 0, to: 12, selectedText: '雨从傍晚开始就没有停过。', instruction: '保留批注' },
    ]
    await act(async () => {
      useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(target, {
        annotations: surviving,
        docText: ORIGINAL,
        savedContent: ORIGINAL,
        staleWarning: { invalidatedCount: 1, snippets: ['合并视图下失效句'] },
      })
      await openDraftTab(
        useDraftStore.getState().draftsByChapter[3]!.find(candidate => candidate.id === draft.id)!,
        '第 3 章',
        SESSION,
      )
    })

    await expect.element(page.getByRole('button', { name: '完成合并' })).toBeVisible()
    expect(host.querySelector('.cm-annotations')).toBeNull()
    await expect.element(page.getByText('有 1 条批注因正文改动已失效')).toBeVisible()

    await act(async () => page.getByRole('button', { name: '关闭通知' }).click())
    await vi.waitFor(() => expect(document.querySelector('.pi-toast:not([data-exiting])')).toBeNull())
    await act(async () => page.getByRole('button', { name: '稍后再合并' }).click())
    await expect.element(dock()).toBeVisible()

    const baseInvoke = backend.invoke.getMockImplementation()!
    let resolveInline: ((value: unknown) => void) | null = null
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-get') return []
      if (channel === 'db:character-roster-read') return { entries: [], aliases: [] }
      if (channel === 'db:narrative-thread-list') return []
      if (channel === 'editor-inline:begin') {
        const input = (args[0] as { input: { documentText: string } }).input
        const hash = Array.from(
          new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.documentText))),
          byte => byte.toString(16).padStart(2, '0'),
        ).join('')
        const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root', runId: 'inline-1' }
        return {
          view: { handle, status: 'running', artifacts: [] },
          modelId: 'grok',
          sourceStatus: 'current',
          context: { ...input, kind: 'author-draft', documentHash: hash },
        }
      }
      if (channel === 'editor-inline:delivered' || channel === 'usage-stats:mark-used') return undefined
      if (channel === 'editor-inline:execute') {
        return new Promise(resolve => { resolveInline = resolve })
      }
      if (channel === 'editor-inline:cancel') {
        resolveInline?.({ run: { status: 'cancelled', artifacts: [] }, sourceStatus: 'current', outcome: { status: 'incomplete', content: '', finishReason: 'cancelled', receipt: { finishReason: 'cancelled' } } })
        return { status: 'cancelled', artifacts: [] }
      }
      return baseInvoke(channel, ...args)
    })

    const view = activeEditorView()
    const passage = '雨从傍晚开始就没有停过。'
    await act(async () => {
      view.focus()
      view.dispatch({ selection: { anchor: 0, head: passage.length } })
    })
    await expect.element(page.getByRole('button', { name: '润色' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: '润色' }).click())
    await vi.waitFor(() => expect(host.querySelector('.cm-annotations')).toBeNull())

    await act(async () => {
      useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(target, {
        annotations: surviving,
        docText: ORIGINAL,
        savedContent: ORIGINAL,
        staleWarning: { invalidatedCount: 2, snippets: ['内联遮挡一', '内联遮挡二'] },
      })
    })
    await expect.element(page.getByText('有 2 条批注因正文改动已失效')).toBeVisible()
  })
})
