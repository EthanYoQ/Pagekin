import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import '../../../index.css'

import type { EditorInlineAnnotation } from '../../../shared/editor-inline-generation'
import type { StaleAnnotationWarning } from '../../../shared/unsaved-edits'
import { useChapterEphemeralDraftStore } from '../../../stores/chapter-ephemeral-draft-store'
import { useEditorStore } from '../../../stores/editor-store'
import { useLocaleStore } from '../../../stores/locale-store'
import EditorAnnotationPanel from '../EditorAnnotationPanel'
import { useStaleAnnotationToast } from '../use-stale-annotation-toast'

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
  const toasts = document.querySelectorAll<HTMLButtonElement>('.pi-toast:not([data-exiting]) button[aria-label="关闭通知"], .pi-toast:not([data-exiting]) button[aria-label="Dismiss notification"]')
  for (const close of toasts) await act(async () => close.click())
  await vi.waitFor(() => expect(document.querySelector('.pi-toast')).toBeNull())
  host.remove()
  useEditorStore.setState({ tabs: [], activeTabId: null })
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

describe('useStaleAnnotationToast', () => {
  function StaleToastHarness({
    warning,
    projectKey,
    chapterNumber,
    suppressed,
    onDismiss,
  }: {
    warning: StaleAnnotationWarning | null
    projectKey?: string
    chapterNumber?: number
    suppressed?: boolean
    onDismiss?: () => void
  }) {
    useStaleAnnotationToast({ warning, projectKey, chapterNumber, suppressed, onDismiss })
    return null
  }

  it('精确匹配当前作品同章批注副本并支持查看副本，关闭副本后隐藏按钮，卸载不误触发 onDismiss', async () => {
    const onDismiss = vi.fn()
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-3',
          name: '第 3 章',
          type: 'chapter',
          draftId: 301,
          chapterNumber: 3,
          projectKey: 'C:\\novels\\A',
        },
        {
          id: 'copy-foreign',
          name: '第 3 章 · 批注 · 未保存副本',
          type: 'chapter',
          unsavedCopy: true,
          unsavedCopyMeta: { kind: 'annotations', chapterNumber: 3 },
          projectKey: 'C:\\novels\\B',
        },
        {
          id: 'copy-prose',
          name: '第 3 章 · 未保存副本',
          type: 'chapter',
          unsavedCopy: true,
          projectKey: 'C:\\novels\\A',
        },
      ],
      activeTabId: 'tab-3',
    })

    await act(async () => root.render(
      <StaleToastHarness
        warning={{ invalidatedCount: 2, snippets: ['旧句甲', '旧句乙'] }}
        projectKey="C:\\novels\\A"
        chapterNumber={3}
        onDismiss={onDismiss}
      />,
    ))

    await expect.element(page.getByText('有 2 条批注因正文改动已失效')).toBeVisible()
    await expect.element(page.getByText('已放进「失效批注（只读）」标签页供查阅。')).toBeVisible()
    expect(page.getByRole('button', { name: '查看副本' }).query()).toBeNull()

    await act(async () => {
      useEditorStore.setState(state => ({
        tabs: [
          ...state.tabs,
          {
            id: 'copy-own-meta',
            name: '自定义重命名副本',
            type: 'chapter',
            unsavedCopy: true,
            unsavedCopyMeta: { kind: 'annotations', chapterNumber: 3 },
            projectKey: 'c:/novels/a/',
          },
        ],
      }))
    })
    await expect.element(page.getByRole('button', { name: '查看副本' })).toBeVisible()

    await act(async () => {
      useEditorStore.getState().closeTab('copy-own-meta')
    })
    await vi.waitFor(() => expect(page.getByRole('button', { name: '查看副本' }).query()).toBeNull())

    await act(async () => {
      useEditorStore.setState(state => ({
        tabs: [
          ...state.tabs,
          {
            id: 'copy-own-name',
            name: '第 3 章 · 批注 · 未保存副本',
            type: 'chapter',
            unsavedCopy: true,
            projectKey: 'c:/novels/a/',
          },
        ],
      }))
    })
    await expect.element(page.getByRole('button', { name: '查看副本' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: '查看副本' }).click())
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(useEditorStore.getState().activeTabId).toBe('copy-own-name')

    const onUnmountDismiss = vi.fn()
    await act(async () => root.render(
      <StaleToastHarness
        warning={{ invalidatedCount: 1, snippets: ['旧句丙'] }}
        projectKey="C:\\novels\\A"
        chapterNumber={3}
        onDismiss={onUnmountDismiss}
      />,
    ))
    await vi.waitFor(() => expect(document.querySelector('.pi-toast:not([data-exiting])')).not.toBeNull())
    await act(async () => root.unmount())
    expect(onUnmountDismiss).not.toHaveBeenCalled()
    root = createRoot(host)
  })

  it('英文界面下 Chapter 1 不误匹配 Chapter 10 批注副本或正文副本，且缺 projectKey 不跨作品匹配', async () => {
    useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' })
    useEditorStore.setState({
      tabs: [
        {
          id: 'copy-ch10',
          name: 'Chapter 10 · Annotations · Unsaved copy',
          type: 'chapter',
          unsavedCopy: true,
          projectKey: 'C:\\novels\\A',
        },
        {
          id: 'copy-ch1-prose',
          name: 'Chapter 1 · Unsaved copy',
          type: 'chapter',
          unsavedCopy: true,
          projectKey: 'C:\\novels\\A',
        },
      ],
      activeTabId: null,
    })

    await act(async () => root.render(
      <StaleToastHarness
        warning={{ invalidatedCount: 1, snippets: ['old line'] }}
        projectKey="C:\\novels\\A"
        chapterNumber={1}
      />,
    ))
    await expect.element(page.getByText('1 annotation became stale after edits')).toBeVisible()
    expect(page.getByRole('button', { name: 'View copy' }).query()).toBeNull()

    await act(async () => {
      useEditorStore.setState(state => ({
        tabs: [
          ...state.tabs,
          {
            id: 'copy-ch1-ann',
            name: 'Chapter 1 · Annotations · Unsaved copy',
            type: 'chapter',
            unsavedCopy: true,
            projectKey: 'C:\\novels\\A',
          },
        ],
      }))
    })
    await expect.element(page.getByRole('button', { name: 'View copy' })).toBeVisible()

    await act(async () => root.render(
      <StaleToastHarness
        warning={{ invalidatedCount: 1, snippets: ['old line'] }}
        projectKey={undefined}
        chapterNumber={1}
      />,
    ))
    await vi.waitFor(() => expect(page.getByRole('button', { name: 'View copy' }).query()).toBeNull())
  })

  it('同章同时存在较早的旧命名副本与较新的元数据副本时，点击查看副本优先打开最新的元数据副本', async () => {
    const onDismiss = vi.fn()
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-3',
          name: '第 3 章',
          type: 'chapter',
          draftId: 301,
          chapterNumber: 3,
          projectKey: 'C:\\novels\\A',
        },
        {
          id: 'copy-legacy-older',
          name: '第 3 章 · 批注 · 未保存副本',
          type: 'chapter',
          unsavedCopy: true,
          projectKey: 'C:\\novels\\A',
        },
        {
          id: 'copy-meta-older',
          name: '较早恢复副本',
          type: 'chapter',
          unsavedCopy: true,
          unsavedCopyMeta: { kind: 'annotations', chapterNumber: 3 },
          projectKey: 'C:\\novels\\A',
        },
        {
          id: 'copy-meta-newer',
          name: '最新恢复副本',
          type: 'chapter',
          unsavedCopy: true,
          unsavedCopyMeta: { kind: 'annotations', chapterNumber: 3 },
          projectKey: 'c:/novels/a/',
        },
      ],
      activeTabId: 'tab-3',
    })

    await act(async () => root.render(
      <StaleToastHarness
        warning={{ invalidatedCount: 1, snippets: ['旧句'] }}
        projectKey="C:\\novels\\A"
        chapterNumber={3}
        onDismiss={onDismiss}
      />,
    ))

    await expect.element(page.getByRole('button', { name: '查看副本' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: '查看副本' }).click())
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(useEditorStore.getState().activeTabId).toBe('copy-meta-newer')
  })

  it('同一份失效批注警告在反复开关侧页切换 suppressed 时不重复弹通知，新警告到来才会再次弹出', async () => {
    const warning = { invalidatedCount: 1, snippets: ['旧句甲'] }
    await act(async () => root.render(
      <StaleToastHarness warning={warning} projectKey="C:\\novels\\A" chapterNumber={3} suppressed={false} />,
    ))
    await expect.element(page.getByText('有 1 条批注因正文改动已失效')).toBeVisible()

    await act(async () => root.render(
      <StaleToastHarness warning={warning} projectKey="C:\\novels\\A" chapterNumber={3} suppressed={true} />,
    ))
    await vi.waitFor(() => expect(document.querySelector('.pi-toast:not([data-exiting])')).toBeNull())

    await act(async () => root.render(
      <StaleToastHarness warning={warning} projectKey="C:\\novels\\A" chapterNumber={3} suppressed={false} />,
    ))
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(document.querySelector('.pi-toast:not([data-exiting])')).toBeNull()

    await act(async () => root.render(
      <StaleToastHarness
        warning={{ invalidatedCount: 2, snippets: ['旧句甲', '旧句乙'] }}
        projectKey="C:\\novels\\A"
        chapterNumber={3}
        suppressed={false}
      />,
    ))
    await expect.element(page.getByText('有 2 条批注因正文改动已失效')).toBeVisible()
  })

  it('8 秒自动到期不清除失效批注警告，只有用户手动关闭通知才清除', async () => {
    await userEvent.hover(document.body, { position: { x: 4, y: 4 } })
    vi.useFakeTimers()
    const onDismiss = vi.fn()
    try {
      await act(async () => root.render(
        <StaleToastHarness
          warning={{ invalidatedCount: 1, snippets: ['超时测试句'] }}
          projectKey="C:\\novels\\A"
          chapterNumber={3}
          suppressed={false}
          onDismiss={onDismiss}
        />,
      ))
      expect(document.querySelector('.pi-toast:not([data-exiting])')?.textContent).toContain('有 1 条批注因正文改动已失效')

      await act(async () => { vi.advanceTimersByTime(8200) })
      expect(document.querySelector('.pi-toast:not([data-exiting])')).toBeNull()
      expect(onDismiss).not.toHaveBeenCalled()

      await act(async () => root.render(
        <StaleToastHarness
          warning={{ invalidatedCount: 2, snippets: ['手动关闭句一', '手动关闭句二'] }}
          projectKey="C:\\novels\\A"
          chapterNumber={3}
          suppressed={false}
          onDismiss={onDismiss}
        />,
      ))
      const closeBtn = document.querySelector<HTMLButtonElement>('.pi-toast button[aria-label="关闭通知"]')!
      expect(closeBtn).not.toBeNull()
      await act(async () => closeBtn.click())
      await act(async () => { vi.advanceTimersByTime(200) })
      expect(onDismiss).toHaveBeenCalledOnce()
      expect(document.querySelector('.pi-toast')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('EditorAnnotationPanel', () => {
  it('单条批注点击清空直接执行；多条批注点击清空弹出居中危险确认框，取消与 Escape 不清空，确认后清空', async () => {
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
    const dialog = page.getByRole('dialog', { name: '清空本章批注？' })
    await expect.element(dialog).toBeVisible()
    await expect.element(dialog).toHaveTextContent('将删除本章全部 2 条待修改批注。草稿与正文不受影响。')
    await expect.element(dialog).toHaveTextContent('清空后无法恢复。')

    await act(async () => userEvent.keyboard('{Escape}'))
    await expect.element(dialog).not.toBeInTheDocument()
    expect(onClearMulti).not.toHaveBeenCalled()

    await act(async () => page.getByRole('button', { name: '清空…' }).click())
    await act(async () => page.getByRole('dialog', { name: '清空本章批注？' }).getByRole('button', { name: '清空全部' }).click())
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
    await expect.element(page.getByRole('dialog', { name: '清空本章批注？' })).toBeVisible()

    await renderPanel(ONE_ANNOTATION)
    await renderPanel(TWO_ANNOTATIONS)
    await expect.element(page.getByRole('dialog', { name: '清空本章批注？' })).not.toBeInTheDocument()

    await act(async () => page.getByRole('button', { name: '清空…' }).click())
    await expect.element(page.getByRole('dialog', { name: '清空本章批注？' })).toBeVisible()
    await act(async () => {
      useEditorStore.setState({
        tabs: [
          { id: 'tab-3', name: '第 3 章', type: 'chapter', draftId: 3, chapterNumber: 3 },
          { id: 'tab-4', name: '第 4 章', type: 'chapter', draftId: 4, chapterNumber: 4 },
        ],
        activeTabId: 'tab-4',
      })
    })
    await expect.element(page.getByRole('dialog', { name: '清空本章批注？' })).not.toBeInTheDocument()
  })

  it('面板按改进后审稿卡片排布：批注意见在引文上方，头尾各有 1px 分隔线，失效批注以无框 Notice 展示', async () => {
    const onDismissStaleWarning = vi.fn()
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-3',
          name: '第 3 章',
          type: 'chapter',
          draftId: 301,
          chapterNumber: 3,
          projectKey: 'C:\\novels\\A',
        },
        {
          id: 'copy-stale-3',
          name: '第 3 章 · 失效批注（只读）',
          type: 'chapter',
          unsavedCopy: true,
          unsavedCopyMeta: { kind: 'annotations', chapterNumber: 3 },
          projectKey: 'C:\\novels\\A',
        },
      ],
      activeTabId: 'tab-3',
    })
    await act(async () => root.render(
      <EditorAnnotationPanel
        themeName="light"
        chapterAnnotations
        persisted
        annotations={TWO_ANNOTATIONS}
        staleWarning={{ invalidatedCount: 1, snippets: ['旧句'] }}
        projectKey="C:\\novels\\A"
        chapterNumber={3}
        onDismissStaleWarning={onDismissStaleWarning}
        onClear={vi.fn()}
        onLocate={vi.fn()}
        onRemove={vi.fn()}
        onBatchRevision={vi.fn()}
      />,
    ))

    const panel = host.querySelector<HTMLElement>('.cm-annotations')!
    const head = panel.querySelector<HTMLElement>('.cm-annotations-head')!
    const foot = panel.querySelector<HTMLElement>('.cm-annotations-foot')!
    const card = panel.querySelector<HTMLElement>('.cm-annotation')!
    const notice = panel.querySelector<HTMLElement>('.pi-notice')!
    const textRect = card.querySelector<HTMLElement>('.cm-annotation-text')!.getBoundingClientRect()
    const quoteRect = card.querySelector<HTMLElement>('.cm-annotation-quote')!.getBoundingClientRect()
    expect(textRect.top).toBeLessThan(quoteRect.top)
    expect(getComputedStyle(head).borderBottomWidth).toBe('1px')
    expect(getComputedStyle(foot).borderTopWidth).toBe('1px')
    expect(Math.round(foot.getBoundingClientRect().bottom)).toBe(Math.round(panel.getBoundingClientRect().bottom))
    expect(notice).not.toBeNull()
    expect(notice.textContent).toContain('有 1 条批注因正文改动已失效')
    expect(getComputedStyle(notice).borderTopWidth).toBe('0px')
    await act(async () => page.getByRole('button', { name: '查看副本' }).click())
    expect(onDismissStaleWarning).toHaveBeenCalledOnce()
    expect(useEditorStore.getState().activeTabId).toBe('copy-stale-3')
  })
})
