import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import '../../../index.css'

import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import type { ProjectData } from '../../../shared/ipc-channels'
import { useEditorStore } from '../../../stores/editor-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import ArchFileViewer from '../ArchFileViewer'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROJECT_PATH = 'C:\\novels\\arch-long-world'
const project: ProjectData = {
  id: 'arch-long-world-project',
  sessionLease: 'arch-long-world-lease',
  name: 'Long World',
  path: PROJECT_PATH,
  novelConfig: {
    genre: '', subGenre: '', targetAudience: '', totalChapters: 12, wordsPerChapter: 2500,
    plotStructure: 'three_act', narrativePOV: 'third_limited', coreOutline: '', worldSetting: '',
    goldenFinger: '', protagonistProfile: '', globalGuidance: '',
  },
  characterStates: '',
  createdAt: '',
  updatedAt: '',
}

const LONG_WORLDBUILDING = Array.from(
  { length: 320 },
  (_, index) => `第 ${index + 1} 段设定：群岛以潮汐历计年，钟楼在每次大潮前响三声，港内船队据此起锚，夜航灯塔按四更轮换值守。`,
).join('\n\n')
const TARGET_PARAGRAPH = '第 318 段设定：群岛以潮汐历计年，钟楼在每次大潮前响三声，港内船队据此起锚，夜航灯塔按四更轮换值守。'
const REVISED_PARAGRAPH = '第 318 段设定：群岛以潮汐历计年，北堤钟楼在大潮前鸣响三声青铜钟，港内船队据此起锚，夜航灯塔按四更轮换值守。'

type FinishFn = (data: { fullText: string; finishReason: string; failureCode?: string }) => void

let host: HTMLDivElement
let root: Root
let invoke: ReturnType<typeof vi.fn>
let finishExecution: FinishFn | null

const originalLocale = useLocaleStore.getState()
const originalProject = useProjectStore.getState()
const originalEditor = useEditorStore.getState()
const originalLLM = useLLMStore.getState()
const originalWorkflow = useWorkflowStore.getState()

const nextFrames = () => act(async () => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
})

const getEditorView = () => EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!

const scrollEditorTo = async (scrollTop: number) => {
  const scroller = host.querySelector<HTMLElement>('.cm-scroller')!
  await act(async () => {
    scroller.scrollTop = scrollTop
    scroller.dispatchEvent(new Event('scroll'))
  })
  await nextFrames()
  await nextFrames()
}

const annotateBottomParagraph = async () => {
  const scroller = host.querySelector<HTMLElement>('.cm-scroller')!
  const view = getEditorView()

  const from = LONG_WORLDBUILDING.indexOf(TARGET_PARAGRAPH)
  const to = from + TARGET_PARAGRAPH.length
  await act(async () => {
    view.focus()
    view.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: 'center' }),
    })
  })
  await nextFrames()
  await nextFrames()
  await expect.element(page.getByRole('button', { name: '添加批注' })).toBeVisible()
  await act(async () => page.getByRole('button', { name: '添加批注' }).click())
  await act(async () => page.getByRole('textbox', { name: '批注意见' }).fill('写明钟楼位于北堤且为青铜钟'))
  await act(async () => page.getByRole('button', { name: '添加批注' }).last().click())
  await expect.element(page.getByRole('button', { name: '统一修改（1）' })).toBeVisible()

  await act(async () => {
    view.dispatch({ selection: { anchor: to } })
    window.getSelection()?.removeAllRanges()
  })
  await nextFrames()
  await vi.waitFor(() => expect(view.coordsAtPos(0)).toBeNull())
  return { view, scroller, from, to }
}

beforeEach(async () => {
  await page.viewport(1200, 768)
  window.getSelection()?.removeAllRanges()
  finishExecution = null
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN', initialized: true })
  useProjectStore.setState({ currentProject: project, loading: false })
  setActiveProjectSessionContext({
    projectId: project.id,
    leaseId: project.sessionLease!,
    projectPath: PROJECT_PATH,
  })
  useEditorStore.setState({
    tabs: [{
      id: 'arch-world',
      name: '世界观',
      type: 'arch-file',
      projectKey: PROJECT_PATH,
      filePath: 'ai-novel://core/worldbuilding',
      content: LONG_WORLDBUILDING,
      savedContent: LONG_WORLDBUILDING,
      dirty: false,
    }],
    activeTabId: 'arch-world',
    draftLedgers: {},
  })
  useLLMStore.setState({
    models: [{ id: 'editor-model', name: 'Editor', purposes: ['generation'] } as never],
    defaultModelId: 'editor-model',
    stageModelIds: {},
    loaded: true,
  })

  const recoveries = new Map<string, { view: unknown; modelId: string; sourceStatus: string; context: unknown }>()
  let runIndex = 0
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'editor-inline:begin') {
      runIndex += 1
      const input = (args[0] as { input: { documentText: string } }).input
      const hash = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.documentText))),
        byte => byte.toString(16).padStart(2, '0'),
      ).join('')
      const handle = { projectId: project.id, epoch: project.sessionLease!, rootActionId: 'root', runId: `batch-${runIndex}` }
      const recovery = {
        view: { handle, status: 'running', artifacts: [] },
        modelId: 'editor-model',
        sourceStatus: 'current',
        context: { ...input, kind: 'author-draft', documentHash: hash },
      }
      recoveries.set(handle.runId, recovery)
      return recovery
    }
    if (channel === 'editor-inline:execute') {
      const handle = (args[0] as { handle: { runId: string } }).handle
      return new Promise(resolve => {
        finishExecution = data => {
          const ok = data.finishReason === 'stop' && !data.failureCode
          const artifact = {
            ...handle,
            artifactId: 'proof',
            textHash: 'proof-hash',
            text: data.fullText,
            status: ok ? 'completed' : 'failed',
            compositionEligible: ok,
          }
          const run = { handle, status: artifact.status, artifacts: [artifact] }
          const stored = recoveries.get(handle.runId)!
          stored.view = run
          resolve({
            run,
            sourceStatus: 'current',
            outcome: {
              status: ok ? 'completed' : 'incomplete',
              content: data.fullText,
              finishReason: data.finishReason,
              receipt: {
                finishReason: data.finishReason,
                ...(data.failureCode ? { failureCode: data.failureCode } : {}),
              },
            },
          })
        }
      })
    }
    if (channel === 'editor-inline:read-recovery') {
      return recoveries.get((args[0] as { handle: { runId: string } }).handle.runId)
    }
    if (channel === 'editor-inline:delivered' || channel === 'usage-stats:mark-used') return undefined
    if (channel === 'editor-inline:cancel') return { handle: (args[0] as { handle: object }).handle, status: 'cancelled', artifacts: [] }
    return { success: true }
  })

  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: {
      invoke,
      on: vi.fn(() => () => {}),
      once: vi.fn(),
      send: vi.fn(),
    },
  })

  host = document.createElement('div')
  host.className = 'paper-ink'
  host.style.cssText = 'height:560px;width:1100px;display:flex;flex-direction:column;'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(
    <ArchFileViewer
      tabId="arch-world"
      filePath="ai-novel://core/worldbuilding"
      projectKey={PROJECT_PATH}
      content={LONG_WORLDBUILDING}
      savedContent={LONG_WORLDBUILDING}
    />,
  ))
  await nextFrames()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useLocaleStore.setState(originalLocale, true)
  useProjectStore.setState(originalProject, true)
  useEditorStore.setState(originalEditor, true)
  useLLMStore.setState(originalLLM, true)
  useWorkflowStore.setState(originalWorkflow, true)
  vi.restoreAllMocks()
})

describe('ArchFileViewer long-document batch annotation revision (#1480)', () => {
  it('keeps loading and preview visible when line 1 is virtualized, pins on scroll away, and applies on replace', async () => {
    const { view, scroller } = await annotateBottomParagraph()

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await nextFrames()

    const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
    await expect.element(toolbar).toBeVisible()
    await expect.element(toolbar.getByText('正在生成', { exact: false })).toBeVisible()
    await expect.element(page.getByText('正在根据批注统一修改…')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '回到预览' })).toBeVisible()

    const barRect = host.querySelector<HTMLElement>('.cm-selbar')!.getBoundingClientRect()
    expect(barRect.top).toBeGreaterThanOrEqual(0)
    expect(barRect.bottom).toBeLessThanOrEqual(window.innerHeight)

    await scrollEditorTo(0)
    await expect.element(toolbar).toBeVisible()
    const pinnedRect = host.querySelector<HTMLElement>('.cm-selbar')!.getBoundingClientRect()
    expect(pinnedRect.top).toBeGreaterThanOrEqual(0)
    expect(pinnedRect.bottom).toBeLessThanOrEqual(window.innerHeight)

    const revisedDoc = LONG_WORLDBUILDING.replace(TARGET_PARAGRAPH, REVISED_PARAGRAPH)
    await act(async () => finishExecution?.({ fullText: revisedDoc, finishReason: 'stop' }))
    await nextFrames()

    await expect.element(toolbar.getByRole('button', { name: '替换' })).toBeEnabled()
    await expect.element(page.getByText('批注修改已生成，请在预览中确认')).toBeVisible()
    const previewBox = host.querySelector<HTMLElement>('.cm-selbar')!.getBoundingClientRect()
    const replaceBox = toolbar.getByRole('button', { name: '替换' }).element().getBoundingClientRect()
    expect(replaceBox.bottom).toBeLessThanOrEqual(previewBox.bottom + 1)
    expect(replaceBox.top).toBeGreaterThanOrEqual(previewBox.top)

    await act(async () => page.getByRole('button', { name: '回到预览' }).click())
    await nextFrames()
    await nextFrames()
    expect(scroller.scrollTop).toBeGreaterThan(0)

    await act(async () => toolbar.getByRole('button', { name: '替换' }).click())
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain(REVISED_PARAGRAPH))
    expect(host.querySelector('.cm-selbar')).toBeNull()
  })

  it('scrolls to the first annotation when triggered from the top of a long document', async () => {
    const { scroller } = await annotateBottomParagraph()
    await scrollEditorTo(0)
    expect(scroller.scrollTop).toBe(0)

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await nextFrames()

    await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0))
    const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
    await expect.element(toolbar).toBeVisible()
    await expect.element(toolbar.getByText('正在生成', { exact: false })).toBeVisible()
  })

  it('keeps provider failure error alert visible when line 1 is virtualized and selection is collapsed', async () => {
    await annotateBottomParagraph()

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await act(async () => finishExecution?.({
      fullText: '',
      finishReason: 'error',
      failureCode: 'GENERATION_PROVIDER_FAILED',
    }))
    await nextFrames()

    const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
    await expect.element(toolbar).toBeVisible()
    await expect.element(toolbar.getByRole('alert')).toHaveTextContent('AI 模型出错了，请到「设置 → AI 模型」测试连接。')

    await scrollEditorTo(0)
    await expect.element(toolbar).toBeVisible()
    await expect.element(toolbar.getByRole('alert')).toBeVisible()
  })

  it('still hides the plain selection menu when scrolled out of view without active AI', async () => {
    const scroller = host.querySelector<HTMLElement>('.cm-scroller')!
    await scrollEditorTo(scroller.scrollHeight)
    const view = getEditorView()
    const from = LONG_WORLDBUILDING.indexOf(TARGET_PARAGRAPH)
    const to = from + 12
    await act(async () => {
      view.focus()
      view.dispatch({ selection: { anchor: from, head: to } })
    })
    await nextFrames()
    await expect.element(page.getByRole('toolbar', { name: '选中文字的操作' })).toBeVisible()

    await scrollEditorTo(0)
    await vi.waitFor(() => expect(host.querySelector('.cm-selbar')).toBeNull())
  })
})
