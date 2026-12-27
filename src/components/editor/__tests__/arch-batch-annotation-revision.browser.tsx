import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { openSearchPanel } from '@codemirror/search'
import '../../../index.css'

import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import type { ProjectData } from '../../../shared/ipc-channels'
import { useEditorStore } from '../../../stores/editor-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import ArchFileViewer from '../ArchFileViewer'
import CodeMirrorEditor, { type AnnotationRevision } from '../CodeMirrorEditor'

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

type FinishFn = (data: {
  fullText: string
  finishReason: string
  failureCode?: string
  sourceStatus?: 'current' | 'changed'
}) => void

let host: HTMLDivElement
let root: Root
let invoke: ReturnType<typeof vi.fn>
let finishExecution: FinishFn | null
let extraOmitted: { kind: 'characters' | 'threads' | 'previous-ending'; reason: 'budget' }[]

const originalLocale = useLocaleStore.getState()
const originalProject = useProjectStore.getState()
const originalEditor = useEditorStore.getState()
const originalLLM = useLLMStore.getState()
const originalWorkflow = useWorkflowStore.getState()
const originalStage = useStageStore.getState()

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

const addAnnotationAtParagraph = async (paragraph: string, noteText: string, expectedCount: number) => {
  const view = getEditorView()
  const doc = view.state.doc.toString()
  const from = doc.indexOf(paragraph)
  const to = from + paragraph.length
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
  await act(async () => page.getByRole('textbox', { name: '批注意见' }).fill(noteText))
  await act(async () => page.getByRole('button', { name: '添加批注' }).last().click())
  await expect.element(page.getByRole('button', { name: `统一修改（${expectedCount}）` })).toBeVisible()
  return { view, from, to }
}

const annotateBottomParagraph = async () => {
  const scroller = host.querySelector<HTMLElement>('.cm-scroller')!
  const { view, from, to } = await addAnnotationAtParagraph(
    TARGET_PARAGRAPH,
    '写明钟楼位于北堤且为青铜钟',
    1,
  )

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
  extraOmitted = []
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
        context: {
          ...input,
          kind: 'author-draft',
          documentHash: hash,
          ...(extraOmitted.length > 0 ? { materials: { included: [], omitted: extraOmitted } } : {}),
        },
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
          stored.sourceStatus = data.sourceStatus ?? 'current'
          resolve({
            run,
            sourceStatus: stored.sourceStatus,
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
  useStageStore.setState(originalStage, true)
  vi.restoreAllMocks()
})

describe('ArchFileViewer long-document batch annotation revision (#1480)', () => {
  it('keeps loading visible when line 1 is virtualized, opens MergeView on completion, and applies merged changes', async () => {
    const { view } = await annotateBottomParagraph()

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await nextFrames()

    const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
    await expect.element(toolbar).toBeVisible()
    await expect.element(toolbar.getByText('正在生成', { exact: false })).toBeVisible()
    await expect.element(page.getByText('正在根据批注统一修改…')).toBeVisible()
    expect(host.querySelector('.arch-annotation-notice .pi-notice')).not.toBeNull()
    expect(host.querySelector<HTMLElement>('.cm-selbar')?.dataset.pinned).toBeUndefined()
    await expect.element(page.getByRole('button', { name: '回到预览' })).not.toBeInTheDocument()

    const barRect = host.querySelector<HTMLElement>('.cm-selbar')!.getBoundingClientRect()
    expect(barRect.top).toBeGreaterThanOrEqual(0)
    expect(barRect.bottom).toBeLessThanOrEqual(window.innerHeight)

    await scrollEditorTo(0)
    await expect.element(toolbar).toBeVisible()
    await vi.waitFor(() => expect(host.querySelector<HTMLElement>('.cm-selbar')?.dataset.pinned).toBe('true'))
    expect(getComputedStyle(host.querySelector<HTMLElement>('.cm-selbar[data-pinned="true"]')!).borderTopWidth).toBe('0px')
    await expect.element(page.getByRole('button', { name: '回到预览' })).toBeVisible()

    const revisedDoc = LONG_WORLDBUILDING.replace(TARGET_PARAGRAPH, REVISED_PARAGRAPH)
    await act(async () => finishExecution?.({ fullText: revisedDoc, finishReason: 'stop' }))
    await nextFrames()

    expect(host.querySelector('.cm-selbar')).toBeNull()
    const mergeView = host.querySelector<HTMLElement>('.arch-merge-view .stage-ch-merge')
    expect(mergeView).not.toBeNull()
    await expect.element(page.getByRole('button', { name: '完成合并' })).toBeEnabled()
    await act(async () => page.getByRole('button', { name: '全部用修稿' }).click())
    const activeChoiceKeys = Object.keys(useStageStore.getState().mergeChoices)
    expect(activeChoiceKeys).toHaveLength(1)
    expect(activeChoiceKeys[0]).toContain('ai-novel://core/worldbuilding')
    await act(async () => page.getByRole('button', { name: '稍后再合并' }).click())
    await nextFrames()

    expect(host.querySelector('.arch-merge-view')).toBeNull()
    expect(view.state.doc.toString()).not.toContain(REVISED_PARAGRAPH)
    await expect.element(page.getByText('批注修改已生成，请在预览中确认')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '回到预览' })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '放弃修改' })).toBeVisible()

    await act(async () => page.getByRole('button', { name: '回到预览' }).click())
    await nextFrames()
    expect(host.querySelector('.arch-merge-view .stage-ch-merge')).not.toBeNull()

    await act(async () => page.getByRole('button', { name: '完成合并' }).click())
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain(REVISED_PARAGRAPH))
    expect(host.querySelector('.arch-merge-view')).toBeNull()
    expect(Object.keys(useStageStore.getState().mergeChoices)).toEqual([])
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
    await vi.waitFor(() => expect(host.querySelector<HTMLElement>('.cm-selbar')?.dataset.pinned).toBe('true'))
    await expect.element(toolbar.getByRole('alert')).toBeVisible()
  })

  it('does not throw when the document shrinks below the stored batch anchor while preview is open', async () => {
    const uncaught: unknown[] = []
    const onError = (event: ErrorEvent) => uncaught.push(event.error ?? event.message)
    window.addEventListener('error', onError)
    try {
      const { view } = await annotateBottomParagraph()

      await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
      await nextFrames()

      await act(async () => {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '极短重写正文。' } })
      })
      await nextFrames()

      await act(async () => finishExecution?.({ fullText: REVISED_PARAGRAPH, finishReason: 'stop' }))
      await nextFrames()
      await scrollEditorTo(0)
      window.dispatchEvent(new Event('resize'))
      await nextFrames()

      expect(uncaught).toEqual([])
      await expect.element(page.getByText('批注修改结果仅可复制')).toBeVisible()
      await expect.element(page.getByRole('button', { name: '完成合并' })).toBeDisabled()
      await expect.element(page.getByRole('button', { name: '复制改写结果' })).toBeVisible()
    } finally {
      window.removeEventListener('error', onError)
    }
  })

  it('anchors batch revision on the earliest annotation even when a later annotation stays selected', async () => {
    const firstParagraph = '第 1 段设定：群岛以潮汐历计年，钟楼在每次大潮前响三声，港内船队据此起锚，夜航灯塔按四更轮换值守。'
    const laterParagraph = '第 5 段设定：群岛以潮汐历计年，钟楼在每次大潮前响三声，港内船队据此起锚，夜航灯塔按四更轮换值守。'

    const { view, from: firstFrom } = await addAnnotationAtParagraph(firstParagraph, '先改第一段', 1)
    const { from: laterFrom } = await addAnnotationAtParagraph(laterParagraph, '再改第五段', 2)
    await scrollEditorTo(0)

    const firstCoords = view.coordsAtPos(firstFrom)!
    const laterCoords = view.coordsAtPos(laterFrom)!
    expect(laterCoords.top - firstCoords.top).toBeGreaterThan(80)

    await act(async () => page.getByRole('button', { name: '统一修改（2）' }).click())
    await nextFrames()
    await nextFrames()

    const barRect = host.querySelector<HTMLElement>('.cm-selbar')!.getBoundingClientRect()
    const distanceToFirst = Math.abs(barRect.bottom - firstCoords.top)
    const distanceToLater = Math.abs(barRect.bottom - laterCoords.top)
    expect(distanceToFirst).toBeLessThan(distanceToLater)
  })

  it('keeps a pinned preview bubble below an open FindPanel without overlapping it', async () => {
    const { view } = await annotateBottomParagraph()

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await scrollEditorTo(0)
    await vi.waitFor(() => expect(host.querySelector<HTMLElement>('.cm-selbar')?.dataset.pinned).toBe('true'))

    await act(async () => {
      openSearchPanel(view)
    })
    await nextFrames()
    await nextFrames()

    const findPanel = host.querySelector<HTMLElement>('.cm-panels-top')!
    const pinnedBar = host.querySelector<HTMLElement>('.cm-selbar[data-pinned="true"]')!
    expect(findPanel).not.toBeNull()
    expect(pinnedBar).not.toBeNull()
    expect(pinnedBar.getBoundingClientRect().top).toBeGreaterThanOrEqual(findPanel.getBoundingClientRect().bottom - 1)
  })

  it('renders copy-only MergeView cleanly when sources changed during batch revision', async () => {
    extraOmitted = [
      { kind: 'characters', reason: 'budget' },
      { kind: 'threads', reason: 'budget' },
      { kind: 'previous-ending', reason: 'budget' },
    ]
    await annotateBottomParagraph()

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    const longResult = Array.from({ length: 12 }, (_, idx) => `第 ${idx + 1} 行改写内容：${REVISED_PARAGRAPH}`).join('\n')
    await act(async () => finishExecution?.({
      fullText: longResult,
      finishReason: 'stop',
      sourceStatus: 'changed',
    }))
    await nextFrames()

    expect(host.querySelector('.arch-merge-view .stage-ch-merge')).not.toBeNull()
    await expect.element(page.getByText('批注修改结果仅可复制')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '完成合并' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '复制改写结果' })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '稍后再合并' })).toBeEnabled()
  })

  it('parks an active AI preview offscreen in a fitContent editor without soft-locking on return', async () => {
    await act(async () => root.unmount())
    const longChapter = Array.from(
      { length: 240 },
      (_, index) => `第 ${index + 1} 段正文：夜雾沿着河岸低垂，渡口灯笼在风中微微摇晃。`,
    ).join('\n\n')
    root = createRoot(host)
    await act(async () => root.render(
      <div data-testid="fit-scroller" style={{ height: 320, overflow: 'auto' }}>
        <CodeMirrorEditor content={longChapter} mode="prose" fitContent />
      </div>,
    ))
    await nextFrames()

    const scroller = host.querySelector<HTMLElement>('[data-testid="fit-scroller"]')!
    const view = getEditorView()
    const firstLine = view.state.doc.line(1)
    await act(async () => {
      view.focus()
      view.dispatch({ selection: { anchor: firstLine.from, head: firstLine.to } })
    })
    await nextFrames()
    await expect.element(page.getByRole('button', { name: '润色' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: '润色' }).click())
    await nextFrames()

    await act(async () => {
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll'))
    })
    await nextFrames()
    await nextFrames()
    await vi.waitFor(() => {
      const coords = view.coordsAtPos(0)
      expect(coords === null || coords.bottom < scroller.getBoundingClientRect().top).toBe(true)
    })
    expect(host.querySelector('.cm-selbar')).toBeNull()

    await act(async () => finishExecution?.({ fullText: '第 1 段润色结果：夜雾沉在河面上。', finishReason: 'stop' }))
    await nextFrames()
    expect(host.querySelector('.cm-selbar')).toBeNull()
    expect(invoke.mock.calls.filter(([channel]) => channel === 'editor-inline:delivered')).toHaveLength(0)

    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
    })
    await nextFrames()
    await nextFrames()

    const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
    await expect.element(toolbar).toBeVisible()
    await expect.element(toolbar.getByText('第 1 段润色结果：夜雾沉在河面上。')).toBeVisible()
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'editor-inline:delivered')).toHaveLength(1))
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

  it('parks an active fitContent preview and exposes reveal when the anchor is covered by a sticky chapter header', async () => {
    await act(async () => root.unmount())
    const longChapter = Array.from(
      { length: 80 },
      (_, index) => `第 ${index + 1} 段正文：夜雾沿着河岸低垂，渡口灯笼在风中微微摇晃。`,
    ).join('\n\n')
    const revisions: Array<AnnotationRevision | null> = []
    root = createRoot(host)
    await act(async () => root.render(
      <div data-testid="fit-sticky-scroller" style={{ height: 320, overflow: 'auto', position: 'relative' }}>
        <div data-testid="sticky-header" style={{ position: 'sticky', top: 0, height: 96, zIndex: 2 }} />
        <CodeMirrorEditor
          content={longChapter}
          mode="prose"
          fitContent
          stickyTopInset={() => 96}
          onAnnotationRevisionChange={revision => revisions.push(revision)}
        />
      </div>,
    ))
    await nextFrames()

    const scroller = host.querySelector<HTMLElement>('[data-testid="fit-sticky-scroller"]')!
    const view = getEditorView()
    const firstLine = view.state.doc.line(1)
    await act(async () => {
      view.focus()
      view.dispatch({ selection: { anchor: firstLine.from, head: firstLine.to } })
    })
    await nextFrames()
    await expect.element(page.getByRole('button', { name: '添加批注' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: '添加批注' }).click())
    await act(async () => page.getByRole('textbox', { name: '批注意见' }).fill('改写第一段'))
    await act(async () => page.getByRole('button', { name: '添加批注' }).last().click())
    await expect.element(page.getByRole('button', { name: '统一修改（1）' })).toBeVisible()

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await nextFrames()

    const lineRect = view.coordsAtPos(firstLine.from)!
    const scrollerRect = scroller.getBoundingClientRect()
    const scrollUnderSticky = Math.max(1, Math.round(lineRect.top - scrollerRect.top - 24))
    await act(async () => {
      scroller.scrollTop = scrollUnderSticky
      scroller.dispatchEvent(new Event('scroll'))
    })
    await nextFrames()
    await nextFrames()

    const coveredStart = view.coordsAtPos(firstLine.from)!
    const coveredEnd = view.coordsAtPos(firstLine.to, -1)!
    expect(coveredEnd.bottom).toBeGreaterThanOrEqual(scrollerRect.top)
    expect(coveredEnd.bottom).toBeLessThan(scrollerRect.top + 96)
    expect(coveredStart.top).toBeLessThan(scrollerRect.bottom)
    expect(host.querySelector('.cm-selbar')).toBeNull()
    expect(revisions.at(-1)?.reveal).toBeTypeOf('function')

    await act(async () => finishExecution?.({ fullText: '第 1 段批注结果：夜雾沉在河面上。', finishReason: 'stop' }))
    await nextFrames()
    expect(host.querySelector('.cm-selbar')).toBeNull()
    expect(invoke.mock.calls.filter(([channel]) => channel === 'editor-inline:delivered')).toHaveLength(0)

    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
    })
    await nextFrames()
    await nextFrames()

    const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
    await expect.element(toolbar).toBeVisible()
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'editor-inline:delivered')).toHaveLength(1))
  })

  it('recovers a batch-instruct run without overwriting the author selection', async () => {
    await act(async () => root.unmount())
    const documentText = '第一段原文。\n\n第二段原文。'
    const documentHash = Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(documentText))),
      byte => byte.toString(16).padStart(2, '0'),
    ).join('')
    const handle = { projectId: project.id, epoch: project.sessionLease!, rootActionId: 'root', runId: 'batch-recover' }
    const annotations = [{ id: 'a1', from: 0, to: 6, selectedText: '第一段原文。', instruction: '润色第一段' }]
    const baseInvoke = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'editor-inline:read-recovery') {
        return {
          view: {
            handle,
            status: 'completed',
            artifacts: [{
              ...handle,
              artifactId: 'proof',
              textHash: 'proof-hash',
              text: '改写后的第一段。\n\n第二段原文。',
              status: 'completed',
              compositionEligible: true,
            }],
          },
          modelId: 'editor-model',
          sourceStatus: 'current',
          context: {
            action: 'batch-instruct',
            annotations,
            kind: 'author-draft',
            documentText,
            documentHash,
            from: 0,
            to: documentText.length,
            selectedText: documentText,
          },
        }
      }
      return baseInvoke(channel, ...args)
    })

    root = createRoot(host)
    await act(async () => root.render(<CodeMirrorEditor content={documentText} />))
    await nextFrames()
    const view = getEditorView()
    const secondFrom = documentText.indexOf('第二段原文。')
    const secondTo = secondFrom + '第二段原文。'.length
    await act(async () => {
      view.dispatch({ selection: { anchor: secondFrom, head: secondTo } })
    })

    await act(async () => root.render(<CodeMirrorEditor content={documentText} recoveryHandle={handle} recoveryNonce={1} />))
    await expect.element(page.getByText('改写后的第一段。', { exact: false })).toBeVisible()
    expect(view.state.selection.main.from).toBe(secondFrom)
    expect(view.state.selection.main.to).toBe(secondTo)
  })

  it('scrolls to the mapped anchor offset when clicking reveal after inserting text above the annotation during active AI', async () => {
    const { view, scroller, from: originalFrom } = await annotateBottomParagraph()

    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await nextFrames()

    const insertedPrefix = `${Array.from(
      { length: 180 },
      (_, index) => `前置新增第 ${index + 1} 段：潮汐日志补录港口水位与夜航风向记录。`,
    ).join('\n\n')}\n\n`
    const mappedFrom = originalFrom + insertedPrefix.length

    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 0, insert: insertedPrefix } })
    })
    await nextFrames()
    expect(view.state.doc.toString().indexOf(TARGET_PARAGRAPH)).toBe(mappedFrom)

    await scrollEditorTo(0)
    await vi.waitFor(() => expect(host.querySelector<HTMLElement>('.cm-selbar')?.dataset.pinned).toBe('true'))
    await expect.element(page.getByRole('button', { name: '回到预览' })).toBeVisible()

    await act(async () => page.getByRole('button', { name: '回到预览' }).click())
    await nextFrames()
    await nextFrames()

    const scrollerRect = scroller.getBoundingClientRect()
    await vi.waitFor(() => {
      const mappedCoords = view.coordsAtPos(mappedFrom)
      expect(mappedCoords).not.toBeNull()
      expect(mappedCoords!.top).toBeGreaterThanOrEqual(scrollerRect.top)
      expect(mappedCoords!.bottom).toBeLessThanOrEqual(scrollerRect.bottom)
    })
    const staleCoords = view.coordsAtPos(originalFrom)
    expect(staleCoords === null || staleCoords.bottom < scrollerRect.top).toBe(true)
    await vi.waitFor(() => expect(host.querySelector<HTMLElement>('.cm-selbar')?.dataset.pinned).toBeUndefined())
    await expect.element(page.getByRole('button', { name: '回到预览' })).not.toBeInTheDocument()
  })

  it('detects live CodeMirror edits made while deferred and clears scoped merge choices on discard', async () => {
    const { view } = await annotateBottomParagraph()
    await act(async () => page.getByRole('button', { name: '统一修改（1）' }).click())
    await nextFrames()
    await nextFrames()

    const revisedDoc = LONG_WORLDBUILDING.replace(TARGET_PARAGRAPH, REVISED_PARAGRAPH)
    await act(async () => finishExecution?.({ fullText: revisedDoc, finishReason: 'stop' }))
    await nextFrames()

    await act(async () => page.getByRole('button', { name: '全部用修稿' }).click())
    const keysBeforeLater = Object.keys(useStageStore.getState().mergeChoices)
    expect(keysBeforeLater).toHaveLength(1)
    expect(keysBeforeLater[0]).toContain('ai-novel://core/worldbuilding')

    await act(async () => page.getByRole('button', { name: '稍后再合并' }).click())
    await nextFrames()
    expect(host.querySelector('.arch-merge-view')).toBeNull()

    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 0, insert: '作者暂离后补充的新段落。\n\n' } })
    })
    await nextFrames()

    await act(async () => page.getByRole('button', { name: '回到预览' }).click())
    await nextFrames()
    expect(host.querySelector('.arch-merge-view .stage-ch-merge')).not.toBeNull()
    await expect.element(page.getByText('正文或原目标已变化', { exact: false })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '完成合并' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '复制改写结果' })).toBeVisible()

    await act(async () => page.getByRole('button', { name: '稍后再合并' }).click())
    await nextFrames()
    await act(async () => page.getByRole('button', { name: '放弃修改' }).click())
    await nextFrames()

    expect(Object.keys(useStageStore.getState().mergeChoices)).toEqual([])
    await expect.element(page.getByRole('button', { name: '回到预览' })).not.toBeInTheDocument()
  })
})
