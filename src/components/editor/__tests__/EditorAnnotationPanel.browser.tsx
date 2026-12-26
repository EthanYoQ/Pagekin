import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import '../../../index.css'

import type { EditorInlineAnnotation } from '../../../shared/editor-inline-generation'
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
})
