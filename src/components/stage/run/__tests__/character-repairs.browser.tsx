import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import '../../../../index.css'
import '../../../../styles/paper-ink/index.css'
import '../../stage.css'

const genMocks = vi.hoisted(() => ({
  runFinalizationGeneration: vi.fn(),
}))

vi.mock('../../../../services/finalization-generation', () => ({
  runFinalizationGeneration: genMocks.runFinalizationGeneration,
}))

import type { FinalizedCharacterRepairRecord } from '../../../../shared/finalization-character-repair'
import type { ProjectData, ProjectSessionContext } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore, type WorkflowRun } from '../../../../stores/workflow-store'
import { globalEventBus } from '../../../../shared/event-bus'
import { toast } from '../../../ui/Toast'
import RunCapsule from '../../RunCapsule'
import RunSheet from '../RunSheet'
import { isCharacterRepairRunningForSession } from '../use-character-repairs'
import StageCharacters from '../../characters/StageCharacters'
import PostProcessSteps from '../../chapter/PostProcessSteps'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SESSION: ProjectSessionContext = {
  projectId: 'p-1642',
  leaseId: 'lease-1642',
  projectPath: 'C:/novels/p-1642',
}

function snapshot<T>(store: StoreApi<T>): () => void {
  const s = store.getState()
  return () => store.setState(s, true)
}

const restores = [
  useProjectStore,
  useWorkflowStore,
  useStageStore,
  useLocaleStore,
  useLLMStore,
].map(store => snapshot(store as StoreApi<unknown>))

function makeRepair(overrides: Partial<FinalizedCharacterRepairRecord> & { chapterNumber: number }): FinalizedCharacterRepairRecord {
  const n = overrides.chapterNumber
  return {
    version: 1,
    finalizationId: `fin-${n}`,
    draftId: 100 + n,
    chapterTitle: `第${n}章`,
    kind: 'partial',
    status: 'open',
    failureCode: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
    summary: `已更新 1 位角色，另有 1 项待补修`,
    failedItems: [{
      characterId: 'char-zhou',
      characterName: '周研',
      code: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
      field: 'evidence.text',
      reason: '引用的正文依据在原文中找不到',
    }],
    appliedCharacterNames: ['林岚'],
    rawExcerpt: '{"updates":[{"characterId":"char-zhou"}]}',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  }
}

let root: Root | undefined
let host: HTMLDivElement | undefined
let openRepairs: FinalizedCharacterRepairRecord[]
let invokeSpy: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>
let clipboardWrite: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  openRepairs = [
    makeRepair({ chapterNumber: 5, chapterTitle: '北塔暗潮', kind: 'circuit-broken', failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING', summary: '已连续 3 章提取失败，本章已自动跳过，可换模型补修', failedItems: [], rawExcerpt: undefined }),
    makeRepair({ chapterNumber: 2, chapterTitle: '雾钟初响', kind: 'partial' }),
  ]
  clipboardWrite = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboardWrite } })
  invokeSpy = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'finalization:character-repairs-list') return [...openRepairs]
    if (channel === 'finalization:character-repairs-record') {
      const payload = args[0] as Omit<FinalizedCharacterRepairRecord, 'version' | 'status' | 'createdAt' | 'updatedAt'>
      const next: FinalizedCharacterRepairRecord = {
        version: 1,
        status: 'open',
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
        ...payload,
      }
      openRepairs = [...openRepairs.filter(item => item.finalizationId !== next.finalizationId), next]
      return next
    }
    if (channel === 'finalization:character-repairs-mark-handled') {
      const id = String(args[0])
      const target = openRepairs.find(item => item.finalizationId === id) ?? null
      openRepairs = openRepairs.filter(item => item.finalizationId !== id)
      return { handled: Boolean(target), record: target ? { ...target, status: 'handled' } : null }
    }
    if (channel === 'db:continuity-read-source') {
      const draftId = Number(args[0])
      const rec = openRepairs.find(item => item.draftId === draftId)
      if (!rec) return { status: 'invalid' }
      return {
        status: 'valid',
        snapshot: {
          source: { draftId, finalizationId: rec.finalizationId, chapterNumber: rec.chapterNumber, contentHash: 'a'.repeat(64) },
          chapterTitle: rec.chapterTitle,
          content: '正文',
          projectionGeneration: 1,
        },
      }
    }
    if (channel === 'db:post-process-get-latest-run') return { id: 'pp-1', sourceLabel: '定稿', createdAt: '', updatedAt: '', allCriticalPassed: true }
    if (channel === 'db:post-process-get-steps') {
      return [
        { stepKey: 'kb_import', label: '导入知识库', critical: true, ok: true, attemptCount: 1 },
        { stepKey: 'chapter_notes', label: '章节剧情要点', critical: true, ok: true, attemptCount: 1 },
        { stepKey: 'character_cards', label: '角色状态更新', critical: false, ok: true, attemptCount: 1 },
      ]
    }
    if (channel === 'db:post-process-mark-step-ok') return { success: true }
    if (channel === 'db:recovery-candidate-list') return []
    if (channel === 'generation:list-recovery') return { planning: [], editors: [], reviews: [], drafts: [], batches: [], partial: false }
    if (channel === 'finalized-character:list-relation-candidates') return []
    if (channel === 'character-proposal:list-pending-finalized') return []
    if (channel === 'character-proposal:list-pending-finalized-groups') return []
    if (channel === 'finalized-character:list-state-candidates') return []
    if (channel === 'character-avatar:read-batch') return { success: true, avatars: [] }
    if (channel === 'db:project-core-get') return null
    if (channel === 'db:story-secrets-get') return []
    if (channel === 'kb:missing-final-chapters') return []
    if (channel === 'finalization-generation:read') return null
    return undefined
  })
  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: { invoke: invokeSpy, on: () => () => {} },
  })
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      path: SESSION.projectPath,
      sessionLease: SESSION.leaseId,
      name: '灯塔测试',
      novelConfig: {},
    } as unknown as ProjectData,
  })
  setActiveProjectSessionContext(SESSION)
  useLLMStore.setState({
    models: [
      { id: 'model-a', name: '模型甲', modelName: 'gpt-a', purposes: ['generation'] },
      { id: 'model-b', name: '模型乙', modelName: 'gpt-b', purposes: ['generation'] },
    ] as never,
    defaultModelId: 'model-a',
    stageModelIds: { finalization: 'model-a' },
    loaded: true,
  })
  useWorkflowStore.setState({ activeRuns: [], history: [], waitingRuns: {}, globalLogs: [] })
  useStageStore.setState({ sheet: null, postProcessRequest: null })
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 640px; height: 800px; display: flex; flex-direction: column'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
  vi.restoreAllMocks()
})

const findButton = (label: string | RegExp) => [...host!.querySelectorAll('button')].find(btn => (
  typeof label === 'string'
    ? btn.textContent?.trim() === label || btn.getAttribute('aria-label') === label
    : label.test(btn.textContent ?? '')
))

describe('持久角色状态待修清单三处联动界面 (#1642)', () => {
  it('顶栏 RunCapsule 显示待修胶囊并在点击后打开运行侧页', async () => {
    await act(async () => root!.render(<RunCapsule />))
    await vi.waitFor(() => {
      const cap = host!.querySelector<HTMLButtonElement>('.stage-capsule[data-kind="character-repairs"]')
      expect(cap).not.toBeNull()
      expect(cap!.getAttribute('data-tone')).toBe('warn')
      expect(cap!.textContent).toBe('2 章角色待补修')
    })
    await act(async () => host!.querySelector<HTMLButtonElement>('.stage-capsule')!.click())
    expect(useStageStore.getState().sheet).toEqual({ kind: 'run', tab: 'active', runId: undefined })
  })

  it('RunSheet 展示持久待修卡：默认零黑话/零裸 JSON，支持临时换模型单章补修、InlineConfirm 标记已处理与折叠诊断复制', async () => {
    genMocks.runFinalizationGeneration.mockImplementation(async (options: { slot: { source: { finalizationId: string } }; modelId: () => string; refreshMode?: boolean; allowPartialCommit?: boolean }) => {
      expect(options.refreshMode).toBe(true)
      expect(options.allowPartialCommit).toBe(true)
      expect(options.modelId()).toBe('model-b')
      openRepairs = openRepairs.filter(item => item.finalizationId !== options.slot.source.finalizationId)
      return { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    })

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(host!.querySelector('article[data-state="character-repairs"]')).not.toBeNull())

    const card = host!.querySelector('article[data-state="character-repairs"]')!
    expect(card.textContent).toContain('角色状态待补修 · 2 章')
    const chapters = [...card.querySelectorAll('.run-repair-chapter')].map(el => el.textContent)
    expect(chapters).toEqual(['第 2 章 · 雾钟初响', '第 5 章 · 北塔暗潮'])
    expect(card.querySelectorAll('details[open]')).toHaveLength(0)

    const select = card.querySelector<HTMLSelectElement>('select')!
    await act(async () => {
      select.value = 'model-b'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const details = card.querySelector<HTMLDetailsElement>('details.run-repair-details')!
    await act(async () => details.querySelector('summary')!.click())
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
    expect(details.textContent).toContain('{"updates":[{"characterId":"char-zhou"}]}')
    await act(async () => findButton('复制诊断信息')!.click())
    expect(clipboardWrite).toHaveBeenCalledWith(expect.stringContaining('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE'))

    const repairOneButtons = [...card.querySelectorAll('button')].filter(btn => btn.textContent?.trim() === '补修此章')
    await act(async () => repairOneButtons[0]!.click())
    await vi.waitFor(() => expect(card.querySelectorAll('.run-repair-item')).toHaveLength(1))
    expect(genMocks.runFinalizationGeneration).toHaveBeenCalledTimes(1)

    const markBtn = [...card.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '标记已处理')!
    await act(async () => markBtn.click())
    const inlineConfirm = card.querySelector('.pi-inline-confirm')!
    expect(inlineConfirm).not.toBeNull()
    expect(getComputedStyle(inlineConfirm).borderTopWidth).toBe('0px')
    expect(getComputedStyle(inlineConfirm).backgroundColor).toBe('rgba(0, 0, 0, 0)')

    const confirmBtn = [...inlineConfirm.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '确认已处理')!
    await act(async () => confirmBtn.click())
    await vi.waitFor(() => expect(host!.querySelector('article[data-state="character-repairs"]')).toBeNull())
  })

  it('一键补修全部按章号升序串行执行、支持暂停并内置连续 3 章失败熔断', async () => {
    openRepairs = [4, 1, 3, 2].map(n => makeRepair({ chapterNumber: n, kind: 'chapter-failed' }))
    const repairedOrder: number[] = []
    genMocks.runFinalizationGeneration.mockImplementation(async (options: { slot: { source: { chapterNumber: number } } }) => {
      repairedOrder.push(options.slot.source.chapterNumber)
      throw new Error('FINALIZED_CHARACTER_EVIDENCE_MISSING')
    })

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())
    await act(async () => findButton('一键补修全部')!.click())

    await vi.waitFor(() => expect(repairedOrder).toEqual([1, 2, 3]))
    expect(genMocks.runFinalizationGeneration).toHaveBeenCalledTimes(3)
  })

  it('一键补修全部支持安全暂停：等当前章落库后停止，不再发起下一章调用', async () => {
    openRepairs = [1, 2].map(n => makeRepair({ chapterNumber: n, kind: 'chapter-failed' }))
    let resolveFirstGate!: () => void
    const firstGatePromise = new Promise<void>(resolve => { resolveFirstGate = resolve })
    const calledChapters: number[] = []
    genMocks.runFinalizationGeneration.mockImplementation(async (options: { slot: { source: { finalizationId: string; chapterNumber: number } } }) => {
      calledChapters.push(options.slot.source.chapterNumber)
      if (options.slot.source.chapterNumber === 1) await firstGatePromise
      openRepairs = openRepairs.filter(item => item.finalizationId !== options.slot.source.finalizationId)
      return { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    })

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())
    await act(async () => { findButton('一键补修全部')!.click() })
    await vi.waitFor(() => expect(findButton('暂停补修')).toBeTruthy())
    await act(async () => findButton('暂停补修')!.click())
    expect(findButton('本章完成后暂停…')?.disabled).toBe(true)

    await act(async () => resolveFirstGate())
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())
    expect(calledChapters).toEqual([1])
    expect(openRepairs.map(r => r.chapterNumber)).toEqual([2])
  })

  it('StageCharacters 顶部渲染无框无底色 warn Notice，点击「前往待修清单」打开 RunSheet', async () => {
    await act(async () => root!.render(<StageCharacters projectKey={SESSION.projectPath} />))
    await vi.waitFor(() => expect(host!.querySelector('.cast-repairs-notice .pi-notice[data-tone="warn"]')).not.toBeNull())
    const notice = host!.querySelector<HTMLElement>('.cast-repairs-notice .pi-notice')!
    const style = getComputedStyle(notice)
    expect(style.borderTopWidth).toBe('0px')
    expect(style.borderBottomWidth).toBe('0px')
    expect(style.backgroundColor).toBe('rgba(0, 0, 0, 0)')
    expect(notice.textContent).toContain('有 2 章定稿的角色状态尚待补修')

    await act(async () => findButton('前往待修清单')!.click())
    expect(useStageStore.getState().sheet).toEqual({ kind: 'run', tab: 'active', runId: undefined })
  })

  it('PostProcessSteps 对存在未闭环 partial 待修的章节不显假全绿，显警示态、补修按钮与折叠诊断；重算失败原因与待修诊断并存且补修后刷新叠加态', async () => {
    let cardsOverlay: { latestRefresh: { state: 'failed'; failureCode: string | null; view: { handle: { runId: string } } } } | null = {
      latestRefresh: { state: 'failed', failureCode: 'GENERATION_PROVIDER_AUTH_FAILED', view: { handle: { runId: 'r-fail' } } },
    }
    const baseInvoke = invokeSpy.getMockImplementation()!
    invokeSpy.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'finalization-generation:read') {
        const req = args[0] as { slot: { stepKey: string } }
        return req.slot.stepKey === 'character_cards' ? cardsOverlay : null
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => root!.render(
      <PostProcessSteps
        chapterNumber={2}
        draftId={102}
        publication="published"
        busy={false}
        onRetryStep={vi.fn()}
        onRetryFailed={vi.fn()}
        onRetryPublication={vi.fn()}
      />,
    ))
    await vi.waitFor(() => expect(host!.querySelector('.stage-ch-post-step[data-state="warn"][data-refresh="failed"]')).not.toBeNull())
    expect(host!.textContent).toContain('3 / 4 完成')
    expect(findButton('补修此章')).toBeTruthy()
    expect(host!.querySelectorAll('details.stage-ch-post-reason')).toHaveLength(2)
    expect(host!.textContent).toContain('查看原因')
    expect(host!.textContent).toContain('查看诊断信息')

    cardsOverlay = null
    await act(async () => {
      globalEventBus.emit('POST_PROCESS_UPDATED', { projectPath: SESSION.projectPath, projectSession: SESSION, scope: 'chapter_2_finalize' })
    })
    await vi.waitFor(() => expect(host!.querySelector('.stage-ch-post-step[data-refresh="failed"]')).toBeNull())
    expect(host!.textContent).toContain('部分完成 · 有待修项（1 项）')
    const details = host!.querySelector<HTMLDetailsElement>('details.stage-ch-post-reason')!
    await act(async () => details.querySelector('summary')!.click())
    expect(details.textContent).toContain('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
    expect(findButton('复制诊断信息')).toBeTruthy()
  })

  it('repairAll 遇非白名单错误立即 fail-closed 中止；8 码白名单失败则刷新 fcr: 诊断且透出失败章号', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => {})
    openRepairs = [
      makeRepair({ chapterNumber: 1, kind: 'circuit-broken', failedItems: [], rawExcerpt: undefined }),
      makeRepair({ chapterNumber: 2, kind: 'circuit-broken', failedItems: [], rawExcerpt: undefined }),
    ]
    genMocks.runFinalizationGeneration.mockRejectedValueOnce(new Error('NETWORK_ERROR'))

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())
    await act(async () => findButton('一键补修全部')!.click())
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled())
    expect(genMocks.runFinalizationGeneration).toHaveBeenCalledTimes(1)

    genMocks.runFinalizationGeneration.mockReset()
    genMocks.runFinalizationGeneration
      .mockRejectedValueOnce(new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED'))
      .mockImplementationOnce(async () => {
        openRepairs = openRepairs.filter(item => item.chapterNumber !== 2)
        return { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
      })
    await act(async () => findButton('一键补修全部')!.click())
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('第 1 章补修失败')))
    expect(openRepairs.find(item => item.chapterNumber === 1)?.kind).toBe('chapter-failed')
    expect(openRepairs.find(item => item.chapterNumber === 1)?.failureCode).toBe('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
  })

  it('存在运行中项目工作流时禁用补修入口并取消主按钮高亮；补修运行中 RunCapsule 展示实时进度', async () => {
    useWorkflowStore.setState({
      activeRuns: [{
        id: 'import-run-1', projectPath: SESSION.projectPath, projectSession: SESSION, status: 'running',
        title: '导入小说', currentStepIndex: 0, uiLocale: 'zh-CN', writingLanguage: 'zh-CN', type: 'novel_import',
        createdAt: '2027-01-01T00:00:00.000Z', steps: [],
      } as unknown as WorkflowRun],
    })
    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(host!.querySelector('article[data-state="character-repairs"]')).not.toBeNull())
    const repairAllBtn = findButton('一键补修全部') as HTMLButtonElement
    expect(repairAllBtn.disabled).toBe(true)
    expect(repairAllBtn.className).not.toContain('pi-btn--primary')
    expect((findButton('查看该章') as HTMLButtonElement).disabled).toBe(false)
    expect(host!.textContent).toContain('当前有正在进行的任务，完成后即可补修')

    useWorkflowStore.setState({ activeRuns: [] })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    genMocks.runFinalizationGeneration.mockImplementation(async () => {
      await gate
      openRepairs = []
      return { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    })
    await act(async () => root!.render(<>
      <RunCapsule />
      <RunSheet sheet={{ kind: 'run', tab: 'active' }} />
    </>))
    await vi.waitFor(() => expect((findButton('一键补修全部') as HTMLButtonElement).disabled).toBe(false))
    await act(async () => { findButton('一键补修全部')!.click() })
    await vi.waitFor(() => {
      const runningCap = host!.querySelector('.stage-capsule[data-kind="character-repairs-running"]')
      expect(runningCap).not.toBeNull()
      expect(runningCap!.textContent).toContain('正在补修角色状态')
      expect(runningCap!.textContent).toContain('1/2')
    })
    await act(async () => release())
    await vi.waitFor(() => expect(host!.querySelector('.stage-capsule[data-kind="character-repairs-running"]')).toBeNull())
  })

  it('fetchRepairs 失败保留缓存并提供重新加载；mark-step-ok 失败不误报成功；支持全部标记已处理', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => {})
    let failList = false
    let failStepSync = false
    const baseInvoke = invokeSpy.getMockImplementation()!
    invokeSpy.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'finalization:character-repairs-list' && failList) throw new Error('DB_BUSY')
      if (channel === 'db:post-process-get-steps') {
        return [
          { stepKey: 'kb_import', label: '导入知识库', critical: true, ok: true, attemptCount: 1 },
          { stepKey: 'chapter_notes', label: '章节剧情要点', critical: true, ok: true, attemptCount: 1 },
          { stepKey: 'character_cards', label: '角色状态更新', critical: false, ok: false, attemptCount: 1 },
        ]
      }
      if (channel === 'db:post-process-mark-step-ok' && failStepSync) return { success: false }
      return baseInvoke(channel, ...args)
    })

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(host!.querySelectorAll('.run-repair-item')).toHaveLength(2))

    failList = true
    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', { resources: ['characterCards'], projectPath: SESSION.projectPath, projectSession: SESSION })
    })
    await vi.waitFor(() => expect(findButton('重新加载')).toBeTruthy())
    expect(host!.querySelectorAll('.run-repair-item')).toHaveLength(2)

    failList = false
    await act(async () => findButton('重新加载')!.click())
    await vi.waitFor(() => expect(findButton('重新加载')).toBeUndefined())

    failStepSync = true
    const markHandledCallsBefore = invokeSpy.mock.calls.filter(([ch]) => ch === 'finalization:character-repairs-mark-handled').length
    const firstMark = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '标记已处理')!
    await act(async () => firstMark.click())
    await act(async () => findButton('确认已处理')!.click())
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('步骤状态同步失败')))
    expect(successSpy).not.toHaveBeenCalledWith(expect.stringContaining('标记为已处理'))
    expect(invokeSpy.mock.calls.filter(([ch]) => ch === 'finalization:character-repairs-mark-handled').length).toBe(markHandledCallsBefore)
    expect(openRepairs).toHaveLength(2)
    expect(host!.querySelectorAll('.run-repair-item')).toHaveLength(2)

    failStepSync = false
    await vi.waitFor(() => expect(findButton('全部标记已处理')).toBeTruthy())
    await act(async () => findButton('全部标记已处理')!.click())
    const confirmAll = findButton('确认全部已处理')!
    await act(async () => confirmAll.click())
    await vi.waitFor(() => expect(host!.querySelector('article[data-state="character-repairs"]')).toBeNull())
    expect(successSpy).toHaveBeenCalledWith('已将 2 章全部标记为已处理')
  })

  it('跨项目切换时旧项目的 repairAll finally 不会清空或解锁新项目正在执行的批次', async () => {
    let resolveProjectA!: () => void
    const gateA = new Promise<void>(resolve => { resolveProjectA = resolve })
    let resolveProjectB!: () => void
    const gateB = new Promise<void>(resolve => { resolveProjectB = resolve })
    const sessionB: ProjectSessionContext = { projectId: 'p-other', leaseId: 'lease-other', projectPath: 'C:/novels/p-other' }
    const repairsB = [makeRepair({ chapterNumber: 1, finalizationId: 'fin-b-1', draftId: 201 })]
    const baseInvoke = invokeSpy.getMockImplementation()!
    invokeSpy.mockImplementation(async (channel: string, ...args: unknown[]) => {
      const maybeSession = args.at(-1) as ProjectSessionContext | undefined
      if (maybeSession?.projectId === sessionB.projectId) {
        if (channel === 'finalization:character-repairs-list') return [...repairsB]
        if (channel === 'db:continuity-read-source') {
          return { status: 'valid', snapshot: { source: { draftId: 201, finalizationId: 'fin-b-1', chapterNumber: 1, contentHash: 'b'.repeat(64) }, chapterTitle: 'B1', content: '正文', projectionGeneration: 1 } }
        }
      }
      return baseInvoke(channel, ...args)
    })
    genMocks.runFinalizationGeneration.mockImplementation(async (options: { session: ProjectSessionContext }) => {
      if (options.session.projectId === SESSION.projectId) await gateA
      else await gateB
      return { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    })

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())
    await act(async () => { findButton('一键补修全部')!.click() })
    await vi.waitFor(() => expect(findButton('暂停补修')).toBeTruthy())

    await act(async () => {
      setActiveProjectSessionContext(sessionB)
      useProjectStore.setState({
        currentProject: { id: sessionB.projectId, path: sessionB.projectPath, sessionLease: sessionB.leaseId, name: '新书', novelConfig: {} } as unknown as ProjectData,
      })
    })
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())
    await act(async () => { findButton('一键补修全部')!.click() })
    await vi.waitFor(() => expect(findButton('暂停补修')).toBeTruthy())

    await act(async () => resolveProjectA())
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(findButton('暂停补修')).toBeTruthy()

    await act(async () => resolveProjectB())
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())
  })

  it('partial 章换模型补修再败时读取 latestRefresh 最新产物并保留 partial 与 appliedCharacterNames', async () => {
    openRepairs = [makeRepair({ chapterNumber: 2, kind: 'partial', appliedCharacterNames: ['林岚'] })]
    const baseInvoke = invokeSpy.getMockImplementation()!
    invokeSpy.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'finalization-generation:read') {
        return {
          effect: { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] },
          view: { candidates: [{ text: '{"updates":[{"model":"old-model-a"}]}' }], artifacts: [] },
          context: { identity: null },
          latestRefresh: {
            state: 'failed',
            failureCode: 'FINALIZED_CHARACTER_FIELD_INVALID',
            view: { candidates: [{ text: '{"updates":[{"model":"new-model-b-bad"}]}' }], artifacts: [] },
            context: { identity: null },
          },
        }
      }
      return baseInvoke(channel, ...args)
    })
    genMocks.runFinalizationGeneration.mockRejectedValueOnce(new Error('FINALIZED_CHARACTER_FIELD_INVALID'))

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(findButton('补修此章')).toBeTruthy())
    await act(async () => findButton('补修此章')!.click())

    await vi.waitFor(() => expect(openRepairs[0]?.rawExcerpt).toBe('{"updates":[{"model":"new-model-b-bad"}]}'))
    expect(openRepairs[0]?.kind).toBe('partial')
    expect(openRepairs[0]?.appliedCharacterNames).toEqual(['林岚'])
    expect(openRepairs[0]?.failureCode).toBe('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('repairAll 每章循环内复检并发工作流并维护双向互斥锁；首次加载失败（records 为空）仍显重载按钮并可恢复', async () => {
    let failInitial = true
    const baseInvoke = invokeSpy.getMockImplementation()!
    invokeSpy.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'finalization:character-repairs-list' && failInitial) throw new Error('DB_BUSY')
      return baseInvoke(channel, ...args)
    })

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(findButton('重新加载')).toBeTruthy())
    expect(host!.textContent).toContain('待修清单加载失败，请重新加载')

    failInitial = false
    await act(async () => findButton('重新加载')!.click())
    await vi.waitFor(() => expect(host!.querySelectorAll('.run-repair-item')).toHaveLength(2))

    const repairedChapters: number[] = []
    genMocks.runFinalizationGeneration.mockImplementation(async (options: { slot: { source: { chapterNumber: number } } }) => {
      expect(isCharacterRepairRunningForSession(SESSION)).toBe(true)
      repairedChapters.push(options.slot.source.chapterNumber)
      useWorkflowStore.setState({
        activeRuns: [{
          id: 'mid-run', projectPath: SESSION.projectPath, projectSession: SESSION, status: 'running',
          title: '定稿', currentStepIndex: 0, uiLocale: 'zh-CN', writingLanguage: 'zh-CN', type: 'chapter_creation',
          createdAt: '2027-01-01T00:00:00.000Z', steps: [],
        } as unknown as WorkflowRun],
      })
      return { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    })
    await act(async () => findButton('一键补修全部')!.click())
    await vi.waitFor(() => expect(isCharacterRepairRunningForSession(SESSION)).toBe(false))
    expect(repairedChapters).toEqual([2])
  })

  it('无基线章补修遇 8 码失败不重复渲染两套折叠区；遇非 8 码鉴权失败不误称「原结果已保留」', async () => {
    openRepairs = [makeRepair({ chapterNumber: 5, kind: 'chapter-failed', failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' })]
    await act(async () => root!.render(
      <PostProcessSteps
        chapterNumber={5}
        draftId={105}
        publication="published"
        busy={false}
        hasCardsBaseline={false}
        overlays={{ character_cards: { state: 'failed', failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' } }}
        onRetryStep={vi.fn()}
        onRetryFailed={vi.fn()}
        onRetryPublication={vi.fn()}
      />,
    ))
    await vi.waitFor(() => expect(host!.querySelector('.stage-ch-post-step[data-state="warn"]')).not.toBeNull())
    expect(host!.querySelectorAll('details.stage-ch-post-reason')).toHaveLength(1)
    expect(host!.textContent).not.toContain('原结果已保留')

    await act(async () => root!.render(
      <PostProcessSteps
        chapterNumber={5}
        draftId={105}
        publication="published"
        busy={false}
        hasCardsBaseline={false}
        overlays={{ character_cards: { state: 'failed', failureCode: 'GENERATION_PROVIDER_AUTH_FAILED' } }}
        onRetryStep={vi.fn()}
        onRetryFailed={vi.fn()}
        onRetryPublication={vi.fn()}
      />,
    ))
    expect(host!.textContent).toContain('未生成角色状态，请检查模型设置或重试')
    expect(host!.textContent).not.toContain('原结果已保留')
    expect(host!.querySelectorAll('details.stage-ch-post-reason')).toHaveLength(2)

    openRepairs = []
    const handledCircuitRecovery = {
      attemptCount: 1,
      view: {
        handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'r-root', runId: 'r-run' },
        status: 'failed' as const,
        operation: 'finalized-character-state',
        nonReplayable: true,
        artifacts: [],
      },
      modelId: 'model-b',
      sourceStatus: 'current' as const,
      context: {
        slot: {
          source: { draftId: 105, finalizationId: 'fin-5', chapterNumber: 5, contentHash: 'a'.repeat(64) },
          stepKey: 'character_cards' as const,
        },
        identity: {
          projectId: SESSION.projectId,
          epoch: SESSION.leaseId,
          source: { draftId: 105, finalizationId: 'fin-5', chapterNumber: 5, contentHash: 'a'.repeat(64) },
          content: '正文',
          projectionGeneration: 1,
          identityRevision: 1,
          identityStatus: 'bound' as const,
          sourceOrder: { continuityEpoch: 'p:0', chapterNumber: 5, authoritativeFinalizationRevision: 1 },
          characters: [{
            characterId: 'char-lan',
            displayNameSnapshot: '林岚',
            aliases: [],
            fields: [{
              projectId: SESSION.projectId,
              epoch: SESSION.leaseId,
              characterId: 'char-lan',
              field: 'location' as const,
              value: '旧港',
              valueHash: 'h',
              revision: 1,
              provenance: { kind: 'legacy' as const, revision: 1 },
            }],
          }],
        },
        chapterTitle: '第5章',
        chapterEntities: [],
        writingLanguage: 'zh-CN' as const,
        template: {} as never,
        notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'h' },
        refreshMode: true as const,
      },
    }
    await act(async () => root!.render(
      <PostProcessSteps
        chapterNumber={5}
        draftId={105}
        publication="published"
        busy={false}
        cardsRecovery={handledCircuitRecovery}
        overlays={{ character_cards: { state: 'failed', failureCode: 'GENERATION_PROVIDER_AUTH_FAILED' } }}
        onRetryStep={vi.fn()}
        onRetryFailed={vi.fn()}
        onRetryPublication={vi.fn()}
      />,
    ))
    await vi.waitFor(() => expect(host!.textContent).toContain('未生成角色状态，请检查模型设置或重试'))
    expect(host!.textContent).not.toContain('原结果已保留')
    expect(host!.textContent).toContain('3 / 4 完成')

    await act(async () => root!.render(
      <PostProcessSteps
        chapterNumber={5}
        draftId={105}
        publication="published"
        busy={false}
        cardsRecovery={handledCircuitRecovery}
        overlays={{ character_cards: { state: 'cancelled', retryRunId: 'r-run' } }}
        onRetryStep={vi.fn()}
        onRetryFailed={vi.fn()}
        onRetryPublication={vi.fn()}
      />,
    ))
    await vi.waitFor(() => expect(host!.textContent).toContain('已取消生成角色状态'))
    expect(host!.textContent).not.toContain('原结果已保留')
  })

  it('切出项目瞬间 markPostProcessCharacterStepOkIfFailed 处于在途态时返回 stale-session，阻止跨项目伪成功 Toast 与误计数', async () => {
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => {})
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => {})
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})
    const sessionB: ProjectSessionContext = { projectId: 'p-switch-b', leaseId: 'lease-switch-b', projectPath: 'C:/novels/p-switch-b' }

    let releaseLatestRun!: (value: unknown) => void
    let holdLatestRun = false
    const baseInvoke = invokeSpy.getMockImplementation()!
    invokeSpy.mockImplementation(async (channel: string, ...args: unknown[]) => {
      const maybeSession = args.at(-1) as ProjectSessionContext | undefined
      if (maybeSession?.projectId === sessionB.projectId) {
        if (channel === 'finalization:character-repairs-list') return []
        return baseInvoke(channel, ...args)
      }
      if (channel === 'db:post-process-get-latest-run' && holdLatestRun) {
        holdLatestRun = false
        return new Promise(resolve => { releaseLatestRun = resolve })
      }
      return baseInvoke(channel, ...args)
    })
    genMocks.runFinalizationGeneration.mockResolvedValue({
      success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [],
    })

    await act(async () => root!.render(<RunSheet sheet={{ kind: 'run', tab: 'active' }} />))
    await vi.waitFor(() => expect(host!.querySelectorAll('.run-repair-item')).toHaveLength(2))

    holdLatestRun = true
    const repairOneButtons = [...host!.querySelectorAll('button')].filter(btn => btn.textContent?.trim() === '补修此章')
    await act(async () => { repairOneButtons[0]!.click() })
    await vi.waitFor(() => expect(releaseLatestRun).toBeTypeOf('function'))

    await act(async () => {
      setActiveProjectSessionContext(sessionB)
      useProjectStore.setState({
        currentProject: { id: sessionB.projectId, path: sessionB.projectPath, sessionLease: sessionB.leaseId, name: '乙书', novelConfig: {} } as unknown as ProjectData,
      })
    })
    await act(async () => releaseLatestRun(undefined))
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(successSpy).not.toHaveBeenCalled()
    expect(infoSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()

    await act(async () => {
      setActiveProjectSessionContext(SESSION)
      useProjectStore.setState({
        currentProject: { id: SESSION.projectId, path: SESSION.projectPath, sessionLease: SESSION.leaseId, name: '灯塔测试', novelConfig: {} } as unknown as ProjectData,
      })
    })
    await vi.waitFor(() => expect(findButton('一键补修全部')).toBeTruthy())

    let releaseBatchStep!: (value: unknown) => void
    let holdBatchStep = true
    invokeSpy.mockImplementation(async (channel: string, ...args: unknown[]) => {
      const maybeSession = args.at(-1) as ProjectSessionContext | undefined
      if (maybeSession?.projectId === sessionB.projectId) {
        if (channel === 'finalization:character-repairs-list') return []
        return baseInvoke(channel, ...args)
      }
      if (channel === 'db:post-process-get-latest-run' && holdBatchStep) {
        holdBatchStep = false
        return new Promise(resolve => { releaseBatchStep = resolve })
      }
      return baseInvoke(channel, ...args)
    })

    const callsBeforeBatch = genMocks.runFinalizationGeneration.mock.calls.length
    await act(async () => { findButton('一键补修全部')!.click() })
    await vi.waitFor(() => expect(releaseBatchStep).toBeTypeOf('function'))

    await act(async () => {
      setActiveProjectSessionContext(sessionB)
      useProjectStore.setState({
        currentProject: { id: sessionB.projectId, path: sessionB.projectPath, sessionLease: sessionB.leaseId, name: '乙书', novelConfig: {} } as unknown as ProjectData,
      })
    })
    await act(async () => releaseBatchStep(undefined))
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(genMocks.runFinalizationGeneration.mock.calls.length).toBe(callsBeforeBatch + 1)
    expect(successSpy).not.toHaveBeenCalled()
    expect(infoSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })
})
