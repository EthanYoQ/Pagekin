import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import type { ProjectData } from '../../../../shared/ipc-channels'
import type { ImportRunSnapshot } from '../../../../shared/import-run'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useLayoutStore } from '../../../../stores/layout-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore, type WorkflowRun } from '../../../../stores/workflow-store'
import { toast } from '../../../ui/Toast'
import { RunCard } from '../RunCard'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: 'lease-1' }
const restores = [useProjectStore, useLocaleStore, useWorkflowStore, useLayoutStore].map(store => {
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
      name: '灯塔',
      novelConfig: { genre: '都市', writingStyle: '原有作者文风' },
    } as unknown as ProjectData,
  })
  useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
  setActiveProjectSessionContext(session)
  host = document.createElement('div')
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

describe('RunCard failed/cancelled import resume & reference-isolated archive', () => {
  it('shows 从断点继续 on failed resumable novel_import RunCard and launches from checkpoint', async () => {
    const snapshot: ImportRunSnapshot = {
      id: 'import-run-failed-1',
      purpose: 'reference',
      rootRunId: 'import-run-failed-1',
      effectNamespace: 'import:reference:import-run-failed-1',
      referenceIsolated: true,
      skipKnowledge: true,
      skipBlueprints: true,
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'global',
      status: 'failed',
      completedBatches: { style: ['done'] },
      resumable: true,
      cancelRequested: false,
      totalChapters: 12,
      totalContentSize: 1200,
      manifestChapterCount: 12,
      manifestContentSize: 1200,
      manifestWordCount: 36000,
      completedChapters: 0,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [snapshot]
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const startWorkflow = vi.fn<(...args: unknown[]) => Promise<string>>(async () => snapshot.id)
    useWorkflowStore.setState({ startWorkflow: startWorkflow as never })

    const failedRun: WorkflowRun = {
      id: snapshot.id,
      importRunId: snapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（12 章）',
      status: 'failed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'NETWORK_ERROR' },
      steps: [
        { id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] },
        { id: 's2', name: { key: 'import.global' }, status: 'failed', logs: [] },
      ],
    }

    await act(async () => root.render(<RunCard run={failedRun} primary />))
    const resumeButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))
    await expect.poll(resumeButton).toBeDefined()

    await act(async () => resumeButton()!.click())
    await expect.poll(() => startWorkflow.mock.calls.length).toBe(1)
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({
      runId: snapshot.id,
      importRunId: snapshot.id,
      type: 'novel_import',
    })
  })

  it('hides resume button when run is excluded by listResumable (e.g. frozen)', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const frozenRun: WorkflowRun = {
      id: 'import-run-frozen',
      importRunId: 'import-run-frozen',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（12 章）',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'NETWORK_ERROR' },
      steps: [{ id: 's1', name: { key: 'import.global' }, status: 'failed', logs: [] }],
    }
    await act(async () => root.render(<RunCard run={frozenRun} primary />))
    await expect.poll(() => invoke.mock.calls.some(([channel]) => channel === 'db:import-run-list-resumable')).toBe(true)
    const resumeButton = [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))
    expect(resumeButton).toBeUndefined()
  })

  it('renders isolated reference archive with explicit 复制到本书设定 and read-only cast/outline previews', async () => {
    const core: Record<string, unknown> = { genre: '都市', writingStyle: '原有作者文风', worldSetting: '' }
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句凌厉，镜头切换快' },
          }
        }
        if (args[1] === 'global') {
          return {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '奇幻', worldSetting: '蒸汽朋克浮空城' },
              characterEntries: [{ name: '参考主角', role: 'protagonist', personality: '沉着冷静' }],
            },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [
          {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句凌厉，镜头切换快' },
          },
          {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '奇幻', worldSetting: '蒸汽朋克浮空城' },
              characterEntries: [{ name: '参考主角', role: 'protagonist', personality: '沉着冷静' }],
            },
          },
          {
            state: 'committed',
            stage: 'blueprints',
            kind: 'chapter-blueprint-range',
            effectReceipt: {
              mode: 'reference-isolated',
              startChapter: 1,
              endChapter: 1,
              blueprints: [{ chapterNumber: 1, title: '雾港初遇', keyEvents: '参考开篇冲突' }],
            },
          },
        ]
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, unknown>
        const expected = args[2] as Record<string, unknown> | undefined
        if (expected && !Object.entries(expected).every(([key, value]) => core[key] === value)) {
          return { success: false, failure: { code: 'PROJECT_CORE_CONFLICT' } }
        }
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedRun: WorkflowRun = {
      id: 'isolated-done-1',
      importRunId: 'isolated-done-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（1 章）',
      status: 'completed',
      currentStepIndex: 2,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [
        { id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] },
      ],
    }

    await act(async () => root.render(<RunCard run={completedRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="run-reference-isolated-archive"]')).not.toBeNull()
    expect(host.textContent).toContain('参考书拆解档案（已隔离，未写入本书设定）')
    expect(host.textContent).toContain('仅供查阅借鉴，未写入本书角色与蓝图')
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:project-core-update')).toBe(false)

    const copyStyleBtn = [...host.querySelectorAll('button')].find(
      btn => btn.getAttribute('aria-label')?.includes('文风'),
    )
    expect(copyStyleBtn).toBeDefined()
    await act(async () => copyStyleBtn!.click())

    await expect.poll(() => core.writingStyle).toBe('短句凌厉，镜头切换快')
    expect(core.genre).toBe('都市')
  })

  it('rejects stale 复制到本书设定 copy and refreshes preview when author edited the field', async () => {
    const core: Record<string, unknown> = { genre: '都市', writingStyle: '原有作者文风', worldSetting: '' }
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '参考书文风' },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [{
          state: 'committed',
          stage: 'style',
          kind: 'project-writing-style',
          effectReceipt: { mode: 'reference-isolated', writingStyle: '参考书文风' },
        }]
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, unknown>
        const expected = args[2] as Record<string, unknown> | undefined
        if (expected && !Object.entries(expected).every(([key, value]) => core[key] === value)) {
          return { success: false, failure: { code: 'PROJECT_CORE_CONFLICT' } }
        }
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedRun: WorkflowRun = {
      id: 'isolated-stale-1',
      importRunId: 'isolated-stale-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（1 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }
    await act(async () => root.render(<RunCard run={completedRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="run-reference-isolated-archive"]')).not.toBeNull()

    core.writingStyle = '作者刚刚手改的新文风'
    const copyStyleBtn = [...host.querySelectorAll('button')].find(
      btn => btn.getAttribute('aria-label')?.includes('文风'),
    )!
    await act(async () => copyStyleBtn.click())

    await expect.poll(() => host.querySelector('[role="alert"]')?.textContent).toContain('已被修改')
    expect(core.writingStyle).toBe('作者刚刚手改的新文风')
    await expect.poll(() => host.textContent).toContain('作者刚刚手改的新文风')
  })

  it('passes explicit checkpoint runId and purpose when opening import dialog for parsing reselection', async () => {
    const authorParsingSnapshot: ImportRunSnapshot = {
      id: 'author-parsing-2',
      purpose: 'author-manuscript',
      rootRunId: 'author-parsing-2',
      effectNamespace: 'import:author-manuscript:author-parsing-2',
      sourceDisplay: [{ displayName: '我的原稿.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'parsing',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 0,
      totalContentSize: 0,
      manifestChapterCount: 0,
      manifestContentSize: 0,
      manifestWordCount: 0,
      completedChapters: 0,
      progressCompleted: 0,
      progressTotal: 1,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [authorParsingSnapshot]
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const failedParsingRun: WorkflowRun = {
      id: authorParsingSnapshot.id,
      importRunId: authorParsingSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '导入作者原稿',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED' },
      steps: [{ id: 's1', name: { key: 'import.author-commit' }, status: 'failed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={failedParsingRun} primary />))
    const reselectButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('重新选择文件继续'))
    await expect.poll(reselectButton).toBeDefined()

    await act(async () => reselectButton()!.click())
    expect(useLayoutStore.getState().importNovelOpen).toBe(true)
    expect(useLayoutStore.getState().importNovelResumeRequest).toEqual({
      runId: 'author-parsing-2',
      purpose: 'author-manuscript',
      styleOnly: undefined,
      moduleOptions: {
        authorInference: undefined,
        skipStyle: undefined,
        skipGlobal: undefined,
        skipBlueprints: undefined,
      },
    })
  })

  it('passes moduleOptions in importNovelResumeRequest when reopening reference parsing reselection', async () => {
    const refParsingSnapshot: ImportRunSnapshot = {
      id: 'ref-parsing-knowledge-1',
      purpose: 'reference',
      rootRunId: 'ref-parsing-knowledge-1',
      effectNamespace: 'import:reference:ref-parsing-knowledge-1',
      referenceIsolated: true,
      skipKnowledge: false,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'parsing',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 0,
      totalContentSize: 0,
      manifestChapterCount: 0,
      manifestContentSize: 0,
      manifestWordCount: 0,
      completedChapters: 0,
      progressCompleted: 0,
      progressTotal: 1,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [refParsingSnapshot]
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const failedParsingRun: WorkflowRun = {
      id: refParsingSnapshot.id,
      importRunId: refParsingSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED' },
      steps: [{ id: 's1', name: { key: 'import.knowledge' }, status: 'failed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={failedParsingRun} primary />))
    const reselectButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('重新选择文件继续'))
    await expect.poll(reselectButton).toBeDefined()

    await act(async () => reselectButton()!.click())
    expect(useLayoutStore.getState().importNovelResumeRequest).toEqual({
      runId: 'ref-parsing-knowledge-1',
      purpose: 'reference',
      styleOnly: undefined,
      moduleOptions: {
        styleOnly: undefined,
        referenceIsolated: true,
        skipKnowledge: false,
        skipStyle: true,
        skipGlobal: true,
        skipBlueprints: true,
      },
    })
  })

  it('preserves structured backend Failure in toast when finalize-parsing fails during RunCard resume', async () => {
    const fullyParsedSnapshot: ImportRunSnapshot = {
      id: 'ref-parsing-finalize-fail',
      purpose: 'reference',
      rootRunId: 'ref-parsing-finalize-fail',
      effectNamespace: 'import:reference:ref-parsing-finalize-fail',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'parsing',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 0,
      totalContentSize: 0,
      manifestChapterCount: 0,
      manifestContentSize: 0,
      manifestWordCount: 0,
      completedChapters: 0,
      progressCompleted: 1,
      progressTotal: 1,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [fullyParsedSnapshot]
      if (channel === 'db:import-run-get') return fullyParsedSnapshot
      if (channel === 'db:import-run-finalize-parsing') {
        return {
          success: false,
          failure: { code: 'IMPORT_RUN_OPTIONS_LOCKED' },
        }
      }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')

    const failedParsingRun: WorkflowRun = {
      id: fullyParsedSnapshot.id,
      importRunId: fullyParsedSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'NETWORK_ERROR' },
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'failed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={failedParsingRun} primary />))
    const resumeButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))
    await expect.poll(resumeButton).toBeDefined()

    await act(async () => resumeButton()!.click())
    await expect.poll(() => toastSpy.mock.calls.length).toBe(1)
    const message = toastSpy.mock.calls[0]?.[0] ?? ''
    expect(message).not.toContain('暂时说不清原因')
    expect(message).toContain('导入已开始，不能再改勾选模块')
  })

  it('flags leaked proper nouns in isolated style receipt and supports editing + append before applying', async () => {
    const core: Record<string, unknown> = { genre: '都市', writingStyle: '原有作者文风' }
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '多用顾沉舟式的冷峻短句' },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [{
          state: 'committed',
          stage: 'style',
          kind: 'project-writing-style',
          effectReceipt: { mode: 'reference-isolated', writingStyle: '多用顾沉舟式的冷峻短句' },
        }]
      }
      if (channel === 'db:import-run-get-reference-archive') {
        return {
          summary: { runId: 'style-only-preview-1', sourceTitle: '长夜录' },
          writingStyle: '多用顾沉舟式的冷峻短句',
          core: {},
          characters: [],
          blueprints: [],
          leakCheckSource: {
            sourceTitle: '长夜录',
            sourceFileNames: ['长夜录.txt'],
            chapterTitles: ['第1章 雨夜'],
            sampleTexts: ['顾沉舟站在长街尽头。顾沉舟低声道。'],
            characterNames: ['顾沉舟'],
          },
        }
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, unknown>
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedStyleOnlyRun: WorkflowRun = {
      id: 'style-only-preview-1',
      importRunId: 'style-only-preview-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '只学文风与写法（1 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={completedStyleOnlyRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="style-leak-warning"]')?.textContent).toContain('顾沉舟')
    expect(core.writingStyle).toBe('原有作者文风')

    const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(editor, '多用冷峻短句与动作收束')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.poll(() => host.querySelector('[data-testid="style-leak-warning"]')).toBeNull()

    const appendBtn = [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('追加到当前文风'))!
    await act(async () => appendBtn.click())

    const applyBtn = () => [...host.querySelectorAll('button')].find(btn => btn.getAttribute('aria-label')?.includes('文风'))!
    await act(async () => applyBtn().click())

    await expect.poll(() => core.writingStyle).toBe('原有作者文风\n\n多用冷峻短句与动作收束')
    await expect.poll(() => applyBtn().disabled).toBe(true)

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(editor, '补充节奏控制要求')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.poll(() => applyBtn().disabled).toBe(false)
  })

  it('keeps duplicate-append blocked when post-write reload fails, and clears obsolete applied state once a later reload brings a different writingStyle', async () => {
    const core: Record<string, string> = { genre: '都市', writingStyle: '原有作者文风' }
    let failCoreReadsAfterWrite = true
    let styleWrites = 0
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句白描，留白克制' },
          }
        }
        if (args[1] === 'global') {
          return {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '悬疑' },
              characterEntries: [],
            },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [
          {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句白描，留白克制' },
          },
          {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '悬疑' },
              characterEntries: [],
            },
          },
        ]
      }
      if (channel === 'db:import-run-get-reference-archive') return null
      if (channel === 'db:project-core-get') {
        if (styleWrites > 0 && failCoreReadsAfterWrite) {
          failCoreReadsAfterWrite = false
          throw new Error('TEMPORARY_CORE_READ_FAIL')
        }
        return { ...core }
      }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, string>
        if ('writingStyle' in patch) styleWrites += 1
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedRun: WorkflowRun = {
      id: 'isolated-reconcile-1',
      importRunId: 'isolated-reconcile-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（1 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={completedRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="run-isolated-style-card"]')).not.toBeNull()

    const appendBtn = [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('追加到当前文风'))!
    await act(async () => appendBtn.click())

    const applyStyleBtn = () => [...host.querySelectorAll('button')].find(
      btn => btn.getAttribute('aria-label')?.includes('文风'),
    )!
    await act(async () => applyStyleBtn().click())
    await expect.poll(() => styleWrites).toBe(1)
    expect(core.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制')
    await expect.poll(() => host.querySelector('[role="alert"]')).not.toBeNull()
    expect(applyStyleBtn().disabled).toBe(true)
    expect(useProjectStore.getState().currentProject?.novelConfig.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制')

    failCoreReadsAfterWrite = false
    const styleTextarea = host.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(styleTextarea, '补充细节：善用留白')
      styleTextarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.poll(() => applyStyleBtn().disabled).toBe(false)
    await act(async () => applyStyleBtn().click())
    await expect.poll(() => styleWrites).toBe(2)
    expect(core.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制\n\n补充细节：善用留白')
    expect(useProjectStore.getState().currentProject?.novelConfig.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制\n\n补充细节：善用留白')

    core.writingStyle = '作者外部修改后的新文风'
    const copyGenreBtn = [...host.querySelectorAll('button')].find(
      btn => btn.getAttribute('aria-label')?.includes('类型'),
    )!
    await act(async () => copyGenreBtn.click())

    await expect.poll(() => core.genre).toBe('悬疑')
    await expect.poll(() => applyStyleBtn().disabled).toBe(false)
  })
})
