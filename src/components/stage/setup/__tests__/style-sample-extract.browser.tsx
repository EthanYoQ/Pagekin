import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import type { ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { AnalyzeWritingStyleCommand } from '../../../../services/workflows/commands/analyze-style.command'
import StyleSampleExtractDialog from '../StyleSampleExtractDialog'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: 'p-style', projectPath: 'C:/novels/style', leaseId: 'lease-s' }
const restores = [useProjectStore, useLocaleStore, useLLMStore, useWorkflowStore].map(store => {
  const state = (store as StoreApi<unknown>).getState()
  return () => (store as StoreApi<unknown>).setState(state, true)
})

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN', initialized: true })
  useProjectStore.setState({
    currentProject: {
      id: session.projectId,
      path: session.projectPath,
      sessionLease: session.leaseId,
      name: '样章测试',
      novelConfig: {
        writingLanguage: 'zh-CN',
        writingStyle: '旧的柔和抒情文风',
      },
    } as unknown as ProjectData,
  })
  useLLMStore.setState({
    models: [{ id: 'm1', name: '测试模型', provider: 'openai', modelName: 'gpt-test', apiKey: 'k', baseUrl: 'https://example.test', purposes: ['generation'] }] as never,
    defaultModelId: 'm1',
  })
  setActiveProjectSessionContext(session)
  host = document.createElement('div')
  host.className = 'paper-ink'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setActiveProjectSessionContext(null)
  restores.forEach(restore => restore())
  vi.restoreAllMocks()
})

describe('StyleSampleExtractDialog', () => {
  it('loads sample via main-process IPC, shows FieldDiff preview, and only writes on 应用到文风', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'dialog:select-style-sample-file') {
        return {
          success: true,
          displayName: 'sample.docx',
          sampleText: '冷雨敲打青瓦，他没有回头。',
          sampleTexts: ['第一章\n冷雨敲打青瓦', '第二章\n他没有回头'],
          chapterCount: 18,
          sampledChapterCount: 5,
        }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const executeSpy = vi.spyOn(AnalyzeWritingStyleCommand.prototype, 'execute').mockResolvedValue('风格档案：\n- 句式与场景：冷峻短句，动作收束')

    const onApply = vi.fn()
    const onClose = vi.fn()

    await act(async () => root.render(
      <StyleSampleExtractDialog
        open
        projectKey={session.projectPath}
        currentValue="旧的柔和抒情文风"
        onClose={onClose}
        onApply={onApply}
      />,
    ))

    const fileBtn = document.querySelector<HTMLButtonElement>('[data-testid="style-sample-file-button"]')!
    await act(async () => fileBtn.click())
    await expect.poll(() => document.querySelector('[data-testid="style-sample-file-badge"]')?.textContent).toContain('sample.docx')

    const extractBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('提取文风'))!
    await act(async () => extractBtn.click())

    await expect.poll(() => document.querySelector('[data-testid="style-extract-diff-preview"]')).not.toBeNull()
    expect(executeSpy).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-testid="style-extract-diff-preview"]')?.textContent).toContain('冷峻短句')
    expect(onApply).not.toHaveBeenCalled()

    const applyBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('应用到文风'))!
    await act(async () => applyBtn.click())

    expect(onApply).toHaveBeenCalledWith('风格档案：\n- 句式与场景：冷峻短句，动作收束')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('cancels active generation on close and disables extraction while file picking is pending', async () => {
    let resolveFile: ((value: unknown) => void) | undefined
    const invoke = vi.fn((channel: string) => {
      if (channel === 'dialog:select-style-sample-file') {
        return new Promise(resolve => { resolveFile = resolve })
      }
      return Promise.resolve({ success: true })
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const cancelMain = vi.fn(async () => undefined)
    let capturedContext: { cancelled: boolean; requestMainGenerationCancellation?: () => Promise<void> } | undefined
    vi.spyOn(AnalyzeWritingStyleCommand.prototype, 'execute').mockImplementation(async ({ context }) => {
      context.requestMainGenerationCancellation = cancelMain
      capturedContext = context
      return new Promise(() => undefined)
    })

    const onClose = vi.fn()
    await act(async () => root.render(
      <StyleSampleExtractDialog
        open
        projectKey={session.projectPath}
        currentValue=""
        onClose={onClose}
        onApply={vi.fn()}
      />,
    ))

    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '已有正文样本')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const fileBtn = document.querySelector<HTMLButtonElement>('[data-testid="style-sample-file-button"]')!
    await act(async () => { fileBtn.click() })
    const extractBtnWhilePicking = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('提取文风')) as HTMLButtonElement
    expect(extractBtnWhilePicking.disabled).toBe(true)
    expect(textarea.disabled).toBe(true)

    await act(async () => { resolveFile?.(null) })
    await expect.poll(() => textarea.disabled).toBe(false)

    await act(async () => { extractBtnWhilePicking.click() })
    await expect.poll(() => capturedContext).toBeDefined()

    const cancelBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent === '取消')!
    await act(async () => cancelBtn.click())
    expect(capturedContext?.cancelled).toBe(true)
    expect(cancelMain).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('clears sourceFile badge when sample text is edited and resets stale error on handleApply', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'dialog:select-style-sample-file') {
        return {
          success: true,
          displayName: 'sample.docx',
          sampleText: '原文件样章正文',
          sampleTexts: ['第一章\n原文件样章正文'],
          chapterCount: 12,
          sampledChapterCount: 5,
        }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const executeSpy = vi.spyOn(AnalyzeWritingStyleCommand.prototype, 'execute')
      .mockResolvedValueOnce('冷峻克制的短句文风')
      .mockRejectedValueOnce(new Error('NETWORK_ERROR'))

    const onApply = vi.fn()
    let open = true
    const renderDialog = async () => {
      await act(async () => root.render(
        <StyleSampleExtractDialog
          open={open}
          projectKey={session.projectPath}
          currentValue="旧文风"
          onClose={() => { open = false }}
          onApply={onApply}
        />,
      ))
    }

    await renderDialog()
    const fileBtn = document.querySelector<HTMLButtonElement>('[data-testid="style-sample-file-button"]')!
    await act(async () => fileBtn.click())
    await expect.poll(() => document.querySelector('[data-testid="style-sample-file-badge"]')?.textContent).toContain('sample.docx')

    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '手动修改后的正文样本')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(document.querySelector('[data-testid="style-sample-file-badge"]')).toBeNull()

    const extractBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('提取文风'))!
    await act(async () => extractBtn.click())
    await expect.poll(() => document.querySelector('[data-testid="style-extract-diff-preview"]')).not.toBeNull()
    expect(executeSpy).toHaveBeenCalledTimes(1)

    const reextractBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('重新提取'))!
    await act(async () => reextractBtn.click())
    await expect.poll(() => document.querySelector('[role="alert"]')).not.toBeNull()

    const applyBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('应用到文风'))!
    await act(async () => applyBtn.click())
    expect(onApply).toHaveBeenCalledWith('冷峻克制的短句文风')

    await renderDialog()
    open = true
    await renderDialog()
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('flags leaked proper nouns with zero extra LLM call, allows editing and append mode, and shows short-fallback badge', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'dialog:select-style-sample-file') {
        return {
          success: true,
          displayName: '《雪夜长歌》.docx',
          sampleText: '顾沉舟推开木门，青云宗的钟声在远处响起。顾沉舟低声道。',
          sampleTexts: ['第一章 血月祭坛\n顾沉舟推开木门，青云宗的钟声在远处响起。顾沉舟低声道。'],
          chapterCount: 2,
          sampledChapterCount: 2,
          chapterTitles: ['第一章 血月祭坛'],
          styleSample: {
            totalChapters: 2,
            nonEmptyChapters: 2,
            qualifiedChapters: 0,
            selectedCount: 2,
            skippedShortChapters: 2,
            skippedFrontOrBackMatter: 0,
            usedShortFallback: true,
            sampledCharacters: 60,
            sampledDraftUnits: 45,
            sampledTokens: 60,
          },
        }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    vi.spyOn(AnalyzeWritingStyleCommand.prototype, 'execute')
      .mockResolvedValue('风格档案：\n- 句式：像顾沉舟在青云宗那样用短句收束')

    const onApply = vi.fn()
    await act(async () => root.render(
      <StyleSampleExtractDialog
        open
        projectKey={session.projectPath}
        currentValue="原有柔和文风"
        onClose={vi.fn()}
        onApply={onApply}
      />,
    ))

    const fileBtn = document.querySelector<HTMLButtonElement>('[data-testid="style-sample-file-button"]')!
    await act(async () => fileBtn.click())
    await expect.poll(() => document.querySelector('[data-testid="style-sample-file-badge"]')?.textContent)
      .toContain('退回采用 2 个短样章')

    const extractBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('提取文风'))!
    await act(async () => extractBtn.click())
    await expect.poll(() => document.querySelector('[data-testid="style-leak-warning"]')?.textContent).toContain('顾沉舟')
    expect(document.querySelector('[data-testid="style-leak-warning"]')?.textContent).toContain('青云宗')

    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(editor, '风格档案：\n- 句式：短句动作收束')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.poll(() => document.querySelector('[data-testid="style-leak-warning"]')).toBeNull()

    const appendBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('追加到当前文风'))!
    await act(async () => appendBtn.click())

    const applyBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('应用到文风'))!
    await act(async () => applyBtn.click())
    expect(onApply).toHaveBeenCalledWith('原有柔和文风\n\n风格档案：\n- 句式：短句动作收束')
  })

  it('surfaces qualified count, skipped short chapters, skipped front/back matter, and dynamic token estimate like ImportIntentPicker', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'dialog:select-style-sample-file') {
        return {
          success: true,
          displayName: '长篇参考.txt',
          sampleText: '正文采样内容',
          sampleTexts: ['第一章\n正文采样内容'],
          chapterCount: 20,
          sampledChapterCount: 5,
          styleSample: {
            totalChapters: 20,
            nonEmptyChapters: 20,
            qualifiedChapters: 14,
            selectedCount: 5,
            skippedShortChapters: 4,
            skippedFrontOrBackMatter: 2,
            usedShortFallback: false,
            sampledCharacters: 10_000,
            sampledDraftUnits: 9_800,
            sampledTokens: 11_500,
          },
        }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    await act(async () => root.render(
      <StyleSampleExtractDialog
        open
        projectKey={session.projectPath}
        currentValue=""
        onClose={vi.fn()}
        onApply={vi.fn()}
      />,
    ))

    const fileBtn = document.querySelector<HTMLButtonElement>('[data-testid="style-sample-file-button"]')!
    await act(async () => fileBtn.click())
    await expect.poll(() => document.querySelector('[data-testid="style-sample-file-badge"]')?.textContent ?? '')
      .toContain('长篇参考.txt')
    const badgeText = document.querySelector('[data-testid="style-sample-file-badge"]')?.textContent ?? ''
    expect(badgeText).toContain('共 14 章达标')
    expect(badgeText).toContain('已选取 5 个有效样章')
    expect(badgeText).toContain('另有 4 章因正文过短未采用')
    expect(badgeText).toContain('另有 2 章序章或感言类内容已跳过')
    expect(badgeText).toMatch(/预估 ~\d+(?:\.\d+)?K（1 次调用）/)
  })

  it('shows fallback token estimate capped at 4000 chars when a heading-less local prose file has no styleSample stats', async () => {
    const longProse = '夜雨落在青石巷口，灯笼在风里微微晃动。'.repeat(300)
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'dialog:select-style-sample-file') {
        return {
          success: true,
          displayName: '无章节标题散文.txt',
          sampleText: longProse,
        }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    await act(async () => root.render(
      <StyleSampleExtractDialog
        open
        projectKey={session.projectPath}
        currentValue=""
        onClose={vi.fn()}
        onApply={vi.fn()}
      />,
    ))

    const fileBtn = document.querySelector<HTMLButtonElement>('[data-testid="style-sample-file-button"]')!
    await act(async () => fileBtn.click())
    await expect.poll(() => document.querySelector('[data-testid="style-sample-file-badge"]')?.textContent ?? '')
      .toContain('无章节标题散文.txt')
    const estimateEl = document.querySelector('[data-testid="style-sample-estimate"]')
    expect(estimateEl).not.toBeNull()
    expect(estimateEl?.textContent ?? '').toMatch(/预估 ~\d+(?:\.\d+)?K（1 次调用）/)
  })

  it('当前文风为空时在凹槽里直接展示提取结果且不整段标绿；非空时标题写「与现有文风的差别」且不含「红删绿增」', async () => {
    vi.spyOn(AnalyzeWritingStyleCommand.prototype, 'execute').mockResolvedValue('短句收束，克制白描。')

    await act(async () => root.render(
      <StyleSampleExtractDialog
        open
        projectKey={session.projectPath}
        currentValue=""
        onClose={vi.fn()}
        onApply={vi.fn()}
      />,
    ))

    const dialogText = document.querySelector('.pi-dialog-text')?.textContent ?? ''
    expect(dialogText.length).toBeLessThanOrEqual(30)

    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '冷雨敲打青瓦，他没有回头。')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const extractBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('提取文风'))!
    await act(async () => extractBtn.click())

    await expect.poll(() => document.querySelector('[data-testid="style-extract-diff-preview"]')).not.toBeNull()
    const previewWrap = document.querySelector('[data-testid="style-extract-diff-preview"]')!
    expect(previewWrap.textContent).toContain('提取结果')
    expect(previewWrap.textContent).not.toContain('红删绿增')
    expect(previewWrap.querySelectorAll('ins')).toHaveLength(0)
    expect(previewWrap.querySelector('.stage-style-extract-prose')?.textContent).toBe('短句收束，克制白描。')

    await act(async () => root.render(
      <StyleSampleExtractDialog
        open
        projectKey={session.projectPath}
        currentValue="原有柔和抒情文风"
        onClose={vi.fn()}
        onApply={vi.fn()}
      />,
    ))

    const diffWrap = document.querySelector('[data-testid="style-extract-diff-preview"]')!
    expect(diffWrap.textContent).toContain('与现有文风的差别')
    expect(diffWrap.textContent).not.toContain('红删绿增')
    expect(diffWrap.querySelectorAll('ins').length).toBeGreaterThan(0)
  })
})
