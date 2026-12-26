import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import '../../../index.css'

import type { EditorInlineAnnotation } from '../../../shared/editor-inline-generation'
import {
  makeChapterDraftEphemeralTarget,
  useChapterEphemeralDraftStore,
} from '../../../stores/chapter-ephemeral-draft-store'
import { useEditorStore } from '../../../stores/editor-store'
import { useLocaleStore } from '../../../stores/locale-store'
import EditorAnnotationPanel from '../EditorAnnotationPanel'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ONE_ANNOTATION: EditorInlineAnnotation[] = [
  { id: 'a1', from: 0, to: 6, selectedText: '雨从傍晚开始', instruction: '放慢起笔节奏' },
]

const TWO_ANNOTATIONS: EditorInlineAnnotation[] = [
  ...ONE_ANNOTATION,
  { id: 'a2', from: 8, to: 16, selectedText: '他第三次展开信纸', instruction: '写出信纸字迹' },
]

let root: Root
let host: HTMLDivElement

beforeEach(async () => {
  await page.viewport(960, 720)
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  host = document.createElement('div')
  host.className = 'paper-ink'
  host.style.cssText = 'display:flex;height:600px;width:420px'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useEditorStore.setState({ tabs: [], activeTabId: null })
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

describe('EditorAnnotationPanel', () => {
  it('展示外部改动导致的失效批注 Notice 并支持一键关闭', async () => {
    const onDismiss = vi.fn()
    await act(async () => root.render(
      <EditorAnnotationPanel
        themeName="light"
        chapterAnnotations
        persisted
        annotations={ONE_ANNOTATION}
        staleWarning={{ invalidatedCount: 2, snippets: ['旧句甲', '旧句乙'] }}
        onDismissStaleWarning={onDismiss}
        onClear={vi.fn()}
        onLocate={vi.fn()}
        onRemove={vi.fn()}
        onBatchRevision={vi.fn()}
      />,
    ))

    const notice = page.getByRole('status')
    await expect.element(notice).toBeVisible()
    await expect.element(notice).toHaveTextContent('有 2 条批注因正文改动已失效')
    await expect.element(notice).toHaveTextContent('旧句甲')
    await expect.element(notice).toHaveTextContent('旧句乙')

    await act(async () => notice.getByRole('button', { name: '知道了' }).click())
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('单条批注点击清空直接执行；多条批注点击清空需就地二次确认，取消与 Escape 不清空，确认后清空', async () => {
    const onClearSingle = vi.fn()
    await act(async () => root.render(
      <EditorAnnotationPanel
        themeName="light"
        chapterAnnotations
        persisted
        annotations={ONE_ANNOTATION}
        onClear={onClearSingle}
        onLocate={vi.fn()}
        onRemove={vi.fn()}
        onBatchRevision={vi.fn()}
      />,
    ))

    await act(async () => page.getByRole('button', { name: '清空' }).click())
    expect(onClearSingle).toHaveBeenCalledOnce()

    const onClearMulti = vi.fn()
    await act(async () => root.render(
      <EditorAnnotationPanel
        themeName="light"
        chapterAnnotations
        persisted
        annotations={TWO_ANNOTATIONS}
        onClear={onClearMulti}
        onLocate={vi.fn()}
        onRemove={vi.fn()}
        onBatchRevision={vi.fn()}
      />,
    ))

    await act(async () => page.getByRole('button', { name: '清空…' }).click())
    expect(onClearMulti).not.toHaveBeenCalled()
    const confirmGroup = page.getByRole('group', { name: '清空后这 2 条批注无法恢复。' })
    await expect.element(confirmGroup).toBeVisible()
    expect(document.activeElement?.textContent).toBe('取消')

    await act(async () => userEvent.keyboard('{Escape}'))
    await expect.element(confirmGroup).not.toBeInTheDocument()
    expect(onClearMulti).not.toHaveBeenCalled()

    await act(async () => page.getByRole('button', { name: '清空…' }).click())
    await act(async () => page.getByRole('group', { name: '清空后这 2 条批注无法恢复。' }).getByRole('button', { name: '确认清空' }).click())
    expect(onClearMulti).toHaveBeenCalledOnce()
  })

  it('展开清空确认后删减到 1 条再加回 2 条，或切换草稿页签时，确认框不会自动重新弹出', async () => {
    const onRemove = vi.fn()
    useEditorStore.setState({
      tabs: [{ id: 'tab-3', name: '第 3 章', type: 'chapter', draftId: 3, chapterNumber: 3 }],
      activeTabId: 'tab-3',
    })
    const renderPanel = (list: EditorInlineAnnotation[]) => act(async () => root.render(
      <EditorAnnotationPanel
        themeName="light"
        chapterAnnotations
        persisted
        annotations={list}
        onClear={vi.fn()}
        onLocate={vi.fn()}
        onRemove={onRemove}
        onBatchRevision={vi.fn()}
      />,
    ))

    await renderPanel(TWO_ANNOTATIONS)
    await act(async () => page.getByRole('button', { name: '清空…' }).click())
    await expect.element(page.getByRole('group', { name: '清空后这 2 条批注无法恢复。' })).toBeVisible()

    await act(async () => page.getByRole('button', { name: '删除批注 1' }).click())
    expect(onRemove).toHaveBeenCalledWith('a1')
    await renderPanel(ONE_ANNOTATION)
    await renderPanel(TWO_ANNOTATIONS)
    await expect.element(page.getByRole('group', { name: '清空后这 2 条批注无法恢复。' })).not.toBeInTheDocument()

    await act(async () => page.getByRole('button', { name: '清空…' }).click())
    await expect.element(page.getByRole('group', { name: '清空后这 2 条批注无法恢复。' })).toBeVisible()
    await act(async () => {
      useEditorStore.setState({
        tabs: [
          { id: 'tab-3', name: '第 3 章', type: 'chapter', draftId: 3, chapterNumber: 3 },
          { id: 'tab-4', name: '第 4 章', type: 'chapter', draftId: 4, chapterNumber: 4 },
        ],
        activeTabId: 'tab-4',
      })
    })
    await expect.element(page.getByRole('group', { name: '清空后这 2 条批注无法恢复。' })).not.toBeInTheDocument()
  })

  it('从 store 回退读取失效警告时校验作品路径与会话租约，跨作品不串读也不误清', async () => {
    const sessionA = { projectId: 'book-a', leaseId: 'lease-a', projectPath: 'C:\\novels\\A' }
    const targetA = makeChapterDraftEphemeralTarget(sessionA, 3, 301)!
    useChapterEphemeralDraftStore.getState().syncSession(sessionA)
    useChapterEphemeralDraftStore.getState().restoreInlineAnnotations(targetA, {
      annotations: ONE_ANNOTATION,
      docText: '雨从傍晚开始没停过。',
      savedContent: '雨从傍晚开始没停过。',
      staleWarning: { invalidatedCount: 1, snippets: ['作品 A 的旧句'] },
    })

    useEditorStore.setState({
      tabs: [{
        id: 'foreign-tab',
        name: '第 3 章',
        type: 'chapter',
        draftId: 301,
        chapterNumber: 3,
        projectKey: 'C:\\novels\\B',
        projectSessionLease: 'lease-b',
      }],
      activeTabId: 'foreign-tab',
    })
    await act(async () => root.render(
      <EditorAnnotationPanel
        themeName="light"
        chapterAnnotations
        persisted
        annotations={ONE_ANNOTATION}
        onClear={vi.fn()}
        onLocate={vi.fn()}
        onRemove={vi.fn()}
        onBatchRevision={vi.fn()}
      />,
    ))
    await expect.element(page.getByRole('status')).not.toBeInTheDocument()

    await act(async () => {
      useEditorStore.setState({
        tabs: [{
          id: 'own-tab',
          name: '第 3 章',
          type: 'chapter',
          draftId: 301,
          chapterNumber: 3,
          projectKey: 'c:/novels/a/',
          projectSessionLease: 'lease-a',
        }],
        activeTabId: 'own-tab',
      })
    })
    await expect.element(page.getByRole('status')).toHaveTextContent('作品 A 的旧句')

    await act(async () => page.getByRole('status').getByRole('button', { name: '知道了' }).click())
    expect(useChapterEphemeralDraftStore.getState().getStaleAnnotationWarning(targetA)).toBeNull()
  })
})
