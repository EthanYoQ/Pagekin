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
import { useWorkflowStore } from '../../../../stores/workflow-store'
import RunCapsule from '../../RunCapsule'
import RunSheet from '../RunSheet'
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

  it('PostProcessSteps 对存在未闭环 partial 待修的章节不显假全绿，显警示态、补修按钮与折叠诊断', async () => {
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
    await vi.waitFor(() => expect(host!.querySelector('.stage-ch-post-step[data-state="warn"]')).not.toBeNull())
    expect(host!.textContent).toContain('3 / 4 完成')
    expect(host!.textContent).toContain('部分完成 · 有待修项（1 项）')
    expect(findButton('补修此章')).toBeTruthy()
    const details = host!.querySelector<HTMLDetailsElement>('.stage-ch-post-reason')!
    expect(details).not.toBeNull()
    expect(details.open).toBe(false)
    await act(async () => details.querySelector('summary')!.click())
    expect(details.textContent).toContain('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
    expect(findButton('复制诊断信息')).toBeTruthy()
  })
})
