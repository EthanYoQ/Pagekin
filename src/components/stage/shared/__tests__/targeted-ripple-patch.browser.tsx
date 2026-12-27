import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { page, userEvent } from 'vitest/browser'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import '../../../../index.css'
import '../../../../styles/paper-ink/index.css'
import '../../stage.css'
import type { NovelConfig, ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { blueprintRippleHash, type BlueprintRippleApplyItem, type BlueprintRipplePatchResult } from '../../../../shared/blueprint-ripple-patch'
import type { ChapterBlueprint } from '../../../../services/workflows/directory-workflow'
import { PatchFieldCommand, type PatchFieldParams, type PatchFieldResult } from '../../../../services/workflows/commands/patch-field.command'
import { BlueprintRipplePatchCommand, type BlueprintRipplePatchCommandParams } from '../../../../services/workflows/commands/blueprint-ripple-patch.command'
import { EMPTY_CARD, useCharacterStore, type CharacterCard } from '../../../../stores/character-store'
import { useBlueprintRippleDraftStore } from '../../../../stores/blueprint-ripple-draft-store'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import StageSetup from '../../setup/StageSetup'
import StageCharacters from '../../characters/StageCharacters'
import StageBlueprint from '../../blueprint/StageBlueprint'
import BlueprintRippleDialog from '../../blueprint/BlueprintRippleDialog'
import { resizeViewport } from '../../../ui/__tests__/viewport'

vi.mock('../../../../services/workflows/commands/patch-field.command', () => ({ PatchFieldCommand: vi.fn() }))
vi.mock('../../../../services/workflows/commands/blueprint-ripple-patch.command', () => ({ BlueprintRipplePatchCommand: vi.fn() }))

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}

const restores = [
  useProjectStore, useLLMStore, useEditorStore, useWorkflowStore, useLocaleStore, useCharacterStore, useStageStore, useDraftStore, useBlueprintRippleDraftStore,
].map(store => snapshot(store as StoreApi<unknown>))

const PATH = 'C:\\novels\\b19-ripple'
const SESSION = { projectId: 'b19-ripple', leaseId: 'lease-ripple', projectPath: PATH }

const BASE_CONFIG: NovelConfig = {
  coreOutline: '灯塔守望者林舟追查十年前沉船真相。',
  genre: '悬疑',
  subGenre: '孤岛推理',
  targetAudience: '成年读者',
  totalChapters: 20,
  wordsPerChapter: 3000,
  worldSetting: '雾港终年大雾，海上信号时断时续。',
  goldenFinger: '',
  protagonistProfile: '林舟，三十岁，退役海图测绘员。',
  globalGuidance: '禁止全知剧透。',
  writingStyle: '克制冷峻。',
  referenceWorks: '',
  narrativePOV: 'third_limited',
  plotStructure: 'three_act',
  writingLanguage: 'zh-CN',
}

let root: Root | undefined
let host: HTMLDivElement | undefined
let invoke: ReturnType<typeof vi.fn>
let storedBlueprints: ChapterBlueprint[]
let appliedCalls: BlueprintRippleApplyItem[][]

function blueprint(chapterNumber: number): ChapterBlueprint {
  return {
    chapterNumber,
    title: `第${chapterNumber}章 旧标题`,
    role: '发展',
    purpose: `推进第${chapterNumber}章旧目标`,
    keyEvents: `第${chapterNumber}章发生旧冲突`,
    characters: ['林舟', '苏晚'],
    suspenseHook: `第${chapterNumber}章旧悬念`,
    startState: `第${chapterNumber}章旧起点`,
    endState: `第${chapterNumber}章旧终点`,
    mustAvoid: '',
    povCharacter: '林舟',
    userGuidance: '',
    notes: '',
    notesUpdatedAt: '',
  }
}

async function mount(node: React.ReactNode) {
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 100%; height: 100vh; display: flex; flex-direction: column; overflow: hidden;'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(node))
}

beforeEach(async () => {
  await resizeViewport(1280, 900)
  storedBlueprints = [10, 11, 12, 13, 14, 15, 16].map(blueprint)
  appliedCalls = []
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useLLMStore.setState({
    loaded: true,
    models: [{ id: 'model-plan', name: '规划模型', modelName: 'plan-1', purposes: ['generation'] }] as never,
    defaultModelId: 'model-plan',
    stageModelIds: { planning: 'model-plan' },
  })
  setActiveProjectSessionContext(SESSION)
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      sessionLease: SESSION.leaseId,
      name: '雾港',
      path: PATH,
      novelConfig: { ...BASE_CONFIG },
    } as unknown as ProjectData,
    saveProject: vi.fn(async () => true),
  })
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useWorkflowStore.setState({ activeRuns: [], history: [], waitingRuns: {}, globalLogs: [] })
  useStageStore.setState({
    work: {
      session: SESSION,
      architecture: {},
      blueprints: storedBlueprints.map(({ chapterNumber, title }) => ({ chapterNumber, title })),
    },
    spineFacts: SESSION,
  } as never)
  useDraftStore.setState({ draftsByChapter: {}, dataProjectSession: SESSION, loading: false } as never)
  useBlueprintRippleDraftStore.getState().clearDraft()

  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'writing-skill:list-active') return []
    if (channel === 'db:blueprint-get-all') return storedBlueprints
    if (channel === 'db:draft-authority-sequence') {
      return {
        status: 'continuous',
        lastChapterNumber: 10,
        nextChapterNumber: 11,
        gaps: [],
        duplicateChapterNumbers: [],
        authorityFingerprint: 'a'.repeat(64),
      }
    }
    if (channel === 'generation:find-blueprint-recovery') return null
    if (channel === 'graph-generation:latest-continuity') return null
    if (channel === 'graph-generation:state-findings') return []
    if (channel === 'db:consistency-exemption-list') return []
    if (channel === 'db:continuity-list-before') return []
    if (channel === 'db:blueprint-relationship-hints') return {}
    if (channel === 'db:character-continuity-preflight-nodes') return []
    if (channel === 'db:story-secrets-get') return []
    if (channel === 'db:narrative-thread-list') return []
    if (channel === 'db:draft-list-finalized-without-blueprint') return []
    if (channel === 'db:draft-trash-list') return []
    if (channel === 'db:character-get-all') return []
    if (channel === 'db:character-continuity-timeline') return { nodes: [], relations: [], unfinalizedChapters: [], stateUpdatedChapter: 0, chapterRange: { next: 1, last: 1 } }
    if (channel === 'finalized-character:list-relation-candidates') return []
    if (channel === 'character-proposal:list-pending-finalized') return []
    if (channel === 'character-proposal:list-pending-finalized-groups') return []
    if (channel === 'finalized-character:list-state-candidates') return []
    if (channel === 'character-avatar:read-batch') return { success: true, avatars: [] }
    if (channel === 'db:project-core-get') return null
    if (channel === 'db:blueprint-upsert') {
      const saved = args[0] as ChapterBlueprint
      storedBlueprints = storedBlueprints.map(item => (item.chapterNumber === saved.chapterNumber ? { ...item, ...saved } : item))
      return { success: true }
    }
    if (channel === 'db:blueprint-apply-ripple-patch') {
      const items = args[0] as BlueprintRippleApplyItem[]
      appliedCalls.push(items)
      storedBlueprints = storedBlueprints.map(item => {
        const matched = items.find(patchItem => patchItem.chapterNumber === item.chapterNumber)
        return matched ? { ...item, ...matched.patch } : item
      })
      return { success: true, result: { appliedChapters: items.map(item => item.chapterNumber), staleChapters: [] } }
    }
    return null
  })
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
  vi.restoreAllMocks()
})

describe('单栏一句话 AI 微调 / 补全与多章蓝图区间联动微调', () => {
  it('StageSetup：非空设定栏支持 AI 微调红绿 diff 预览、防中途改稿覆盖，采用后仅更新草稿与 aiSources', async () => {
    vi.mocked(PatchFieldCommand).mockImplementation(function (params: PatchFieldParams) {
      return {
        execute: async (): Promise<PatchFieldResult> => ({
          patchedText: `${params.target.currentValue}港务局封锁灯塔通道。`,
          summary: '补充港务局封锁细节',
        }),
      }
    } as never)

    await mount(<StageSetup projectKey={PATH} />)

    const worldRow = [...host!.querySelectorAll('.stage-setup-row')].find(row => row.querySelector('label')?.textContent === '世界观')!
    const goldenRow = [...host!.querySelectorAll('.stage-setup-row')].find(row => row.querySelector('label')?.textContent === '金手指')!
    expect(worldRow.textContent).toContain('AI 微调…')
    expect(worldRow.querySelectorAll('.stage-setup-row-act button')).toHaveLength(1)
    expect(goldenRow.textContent).not.toContain('AI 微调…')
    expect(goldenRow.textContent).toContain('AI 生成')
    expect(goldenRow.querySelectorAll('.stage-setup-row-act button')).toHaveLength(1)

    await userEvent.click(worldRow.querySelector('button[aria-label*="AI 微调"]')!)
    const popover = page.getByRole('dialog', { name: /AI 微调「世界观」/ })
    await expect.element(popover).toBeVisible()
    await expect.element(popover.getByRole('button', { name: '整段重写' })).toBeVisible()
    expect(document.querySelector<HTMLElement>('.stage-field-patch-pop')!.getBoundingClientRect().width).toBeLessThanOrEqual(360.5)
    await userEvent.fill(popover.getByRole('textbox'), '加入港务局封锁灯塔的设定')
    await userEvent.click(popover.getByRole('button', { name: '生成预览' }))

    await expect.element(popover.getByText('改后')).toBeVisible()
    await expect.element(popover.getByText('港务局封锁灯塔通道。')).toBeVisible()
    expect(document.querySelector('.stage-field-patch-pop ins')?.textContent).toBe('港务局封锁灯塔通道。')

    const worldTextarea = worldRow.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(worldTextarea, '作者中途手动改写世界观。')
      worldTextarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.element(popover.getByRole('alert')).toBeVisible()
    await expect.element(popover.getByRole('button', { name: '采用修改' })).toBeDisabled()

    await userEvent.click(popover.getByRole('button', { name: '重新生成预览' }))
    await expect.element(popover.getByRole('button', { name: '采用修改' })).toBeEnabled()
    await userEvent.click(popover.getByRole('button', { name: '采用修改' }))

    expect(useProjectStore.getState().currentProject?.novelConfig.worldSetting).toBe('作者中途手动改写世界观。港务局封锁灯塔通道。')
    expect(useProjectStore.getState().currentProject?.aiSources?.worldSetting?.kind).toBe('expanded')
    expect(useProjectStore.getState().saveProject).not.toHaveBeenCalled()
  })

  it('CharacterProfile：空静态栏显示 AI 补全（C09），非空栏显示 AI 微调，预览采用后仅标脏不自动落盘', async () => {
    const saveAll = vi.fn(async () => undefined)
    const linzhou: CharacterCard = {
      ...EMPTY_CARD,
      characterId: 'c-lin',
      name: '林舟',
      role: 'protagonist',
      appearance: '',
      personality: '冷静克制',
    }
    useCharacterStore.setState({
      characters: [linzhou],
      selectedId: 'c-lin',
      dataProjectKey: PATH,
      dataProjectSession: SESSION,
      loadingProjectKey: null,
      lastError: null,
      saving: false,
      identityBusy: false,
      saveAll,
    })

    vi.mocked(PatchFieldCommand).mockImplementation(function (params: PatchFieldParams) {
      return {
        execute: async (): Promise<PatchFieldResult> => ({
          patchedText: params.target.currentValue
            ? '表面冷静克制，面对失踪案却容易偏执。'
            : '左眉留有旧疤，常穿褪色深蓝风衣。',
          summary: params.target.currentValue ? '增加反差性格' : '补全外貌',
        }),
      }
    } as never)

    await mount(<StageCharacters projectKey={PATH} />)

    const expandBtn = page.getByRole('button', { name: 'AI 补全「外貌」' })
    const patchBtn = page.getByRole('button', { name: 'AI 微调「性格」' })
    await expect.element(expandBtn).toBeVisible()
    await expect.element(patchBtn).toBeVisible()

    await userEvent.click(expandBtn)
    const expandPop = page.getByRole('dialog', { name: /AI 补全「外貌」/ })
    await userEvent.click(expandPop.getByRole('button', { name: '生成预览' }))
    await expect.element(expandPop.getByText('左眉留有旧疤，常穿褪色深蓝风衣。')).toBeVisible()
    expect(document.querySelector('.stage-field-patch-pop ins')?.textContent).toBe('左眉留有旧疤，常穿褪色深蓝风衣。')
    await userEvent.click(expandPop.getByRole('button', { name: '采用修改' }))

    expect(useCharacterStore.getState().characters[0]?.appearance).toBe('左眉留有旧疤，常穿褪色深蓝风衣。')
    expect(saveAll).not.toHaveBeenCalled()

    await userEvent.click(patchBtn)
    const patchPop = page.getByRole('dialog', { name: /AI 微调「性格」/ })
    await userEvent.fill(patchPop.getByRole('textbox'), '加入偏执反差')
    await userEvent.click(patchPop.getByRole('button', { name: '生成预览' }))
    await expect.element(patchPop.getByText('改后')).toBeVisible()
    expect(document.querySelector('.stage-field-patch-pop ins')).toBeTruthy()
    await userEvent.click(patchPop.getByRole('button', { name: '采用修改' }))

    expect(useCharacterStore.getState().characters[0]?.personality).toBe('表面冷静克制，面对失踪案却容易偏执。')
    expect(saveAll).not.toHaveBeenCalled()
  })

  it('StageBlueprint：支持第 11–15 章区间联动微调、草稿提醒、越界提醒、接受落库，以及已定稿与未保存草稿拦截', async () => {
    useStageStore.setState({
      work: {
        session: SESSION,
        architecture: {},
        blueprints: storedBlueprints.map(({ chapterNumber, title }) => ({ chapterNumber, title })),
      },
      spineFacts: SESSION,
    } as never)
    useDraftStore.setState({
      dataProjectSession: SESSION,
      loading: false,
      draftsByChapter: {
        10: [{ id: 100, chapterNumber: 10, version: 1, status: 'finalized', updatedAt: '2026-12-01' }],
        12: [{ id: 120, chapterNumber: 12, version: 1, status: 'draft', updatedAt: '2026-12-02' }],
      },
    } as never)

    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function () {
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => ({
          proposals: [
            {
              chapterNumber: 11,
              baseBlueprintHash: blueprintRippleHash(storedBlueprints.find(item => item.chapterNumber === 11)!),
              reason: '延后身份暴露',
              before: { keyEvents: '第11章发生旧冲突' },
              after: { keyEvents: '第11章隐瞒身份潜入灯塔' },
            },
            {
              chapterNumber: 12,
              baseBlueprintHash: blueprintRippleHash(storedBlueprints.find(item => item.chapterNumber === 12)!),
              reason: '补齐中段铺垫',
              before: { characters: ['林舟', '苏晚'] },
              after: { characters: ['林舟', '苏晚', '老周'] },
            },
          ],
          droppedChapters: 0,
          invalidFieldsDropped: 0,
          downstreamImpactWarning: '第 15 章提前触发封锁，请检查第 16 章衔接。',
        }),
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await expect.element(page.getByRole('button', { name: '按指令局部微调…' })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '按指令微调本章…' })).toBeVisible()

    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await expect.element(dialog).toBeVisible()
    await expect.element(dialog.getByText('只读接缝锚点：第 10 章、第 16 章')).toBeVisible()

    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '把第11章暴露身份推迟到第15章')
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))

    await expect.element(dialog.getByText('第 12 章已有草稿，蓝图改了正文不会跟着变。')).toBeVisible()
    await expect.element(dialog.getByText('第 15 章提前触发封锁，请检查第 16 章衔接。')).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: '顺延微调下一批' })).toBeVisible()
    expect(document.querySelector('.stage-ripple ins')).toBeTruthy()

    const fetchesBeforeApply = invoke.mock.calls.filter(([channel]) => channel === 'db:blueprint-get-all').length
    await userEvent.click(dialog.getByRole('button', { name: /接受已勾选/ }))
    expect(appliedCalls).toHaveLength(1)
    expect(appliedCalls[0]?.map(item => item.chapterNumber)).toEqual([11, 12])
    await expect.element(dialog.getByText('已接受，蓝图已更新。').first()).toBeVisible()
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'db:blueprint-get-all').length).toBe(fetchesBeforeApply + 1))

    await userEvent.click(dialog.getByRole('button', { name: '关闭' }))

    await userEvent.click(host!.querySelectorAll<HTMLButtonElement>('.stage-bp-plan-item')[0]!)
    expect(host!.textContent).not.toContain('按指令微调本章…')

    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const finalizedDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(finalizedDialog.getByLabelText('起始章'), '10')
    await userEvent.selectOptions(finalizedDialog.getByLabelText('结束章'), '10')
    await expect.element(finalizedDialog.getByText('所选区间全部已定稿')).toBeVisible()
    await expect.element(finalizedDialog.getByText('已定稿章蓝图只读，请调整区间避开已定稿章。')).toBeVisible()
    await expect.element(finalizedDialog.getByRole('button', { name: '生成微调预览' })).toBeDisabled()
    await userEvent.click(finalizedDialog.getByRole('button', { name: '取消' }))

    await userEvent.click(host!.querySelectorAll<HTMLButtonElement>('.stage-bp-plan-item')[1]!)
    await userEvent.fill(page.getByLabelText('章节标题'), '未保存的新标题')
    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const blockedDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await expect.element(blockedDialog.getByText('区间内有未保存蓝图草稿')).toBeVisible()
    await expect.element(blockedDialog.getByRole('button', { name: '生成微调预览' })).toBeDisabled()
  })

  it('CharacterProfile：切换角色隔离弹层预览与在途请求，且键盘打开后焦点进入弹层按 Tab 不误关', async () => {
    let resolveFirst!: (value: PatchFieldResult) => void
    let callCount = 0
    vi.mocked(PatchFieldCommand).mockImplementation(function () {
      callCount += 1
      if (callCount === 1) {
        return {
          execute: () => new Promise<PatchFieldResult>(resolve => { resolveFirst = resolve }),
        }
      }
      return {
        execute: async (): Promise<PatchFieldResult> => ({
          patchedText: '角色B的全新外貌',
          summary: '补全角色B',
        }),
      }
    } as never)

    const charA: CharacterCard = { ...EMPTY_CARD, characterId: 'c-a', name: '林舟', role: 'protagonist', appearance: '' }
    const charB: CharacterCard = { ...EMPTY_CARD, characterId: 'c-b', name: '苏晚', role: 'supporting', appearance: '' }
    useCharacterStore.setState({
      characters: [charA, charB],
      selectedId: 'c-a',
      dataProjectKey: PATH,
      dataProjectSession: SESSION,
      loadingProjectKey: null,
      lastError: null,
      saving: false,
      identityBusy: false,
      saveAll: vi.fn(async () => undefined),
    })

    await mount(<StageCharacters projectKey={PATH} />)

    const expandBtnA = page.getByRole('button', { name: 'AI 补全「外貌」' })
    await userEvent.click(expandBtnA)
    const popA = page.getByRole('dialog', { name: /AI 补全「外貌」/ })
    await expect.element(popA).toBeVisible()

    const dialogEl = document.querySelector('.stage-field-patch-pop')!
    expect(dialogEl.contains(document.activeElement)).toBe(true)
    await userEvent.tab()
    expect(document.querySelector('.stage-field-patch-pop')).toBeTruthy()
    expect(dialogEl.contains(document.activeElement)).toBe(true)

    await userEvent.click(popA.getByRole('button', { name: '生成预览' }))
    await userEvent.click(page.getByRole('button', { name: /苏晚/ }))
    await act(async () => {
      resolveFirst({ patchedText: '角色A的迟到外貌', summary: '来自A' })
      await Promise.resolve()
    })

    await userEvent.click(page.getByRole('button', { name: 'AI 补全「外貌」' }))
    const popB = page.getByRole('dialog', { name: /AI 补全「外貌」/ })
    await expect.element(popB).toBeVisible()
    expect(popB.element().textContent).not.toContain('角色A的迟到外貌')
    expect(useCharacterStore.getState().characters[1]?.appearance).toBe('')
  })

  it('BlueprintRippleDialog：stale CAS 拒绝先刷新本地蓝图再开放重试、部分过滤仍提示警告、锁死单章/全字段有守卫', async () => {
    let returnAllStale = true
    let holdNextParentReload = false
    let resolveParentReload: (() => void) | null = null
    const baseInvoke = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-get-all' && holdNextParentReload) {
        holdNextParentReload = false
        await new Promise<void>(resolve => { resolveParentReload = resolve })
        return storedBlueprints
      }
      if (channel === 'db:blueprint-apply-ripple-patch' && returnAllStale) {
        const items = args[0] as BlueprintRippleApplyItem[]
        storedBlueprints = storedBlueprints.map(item =>
          item.chapterNumber === 11 ? { ...item, keyEvents: '数据库已更新的最新冲突' } : item,
        )
        holdNextParentReload = true
        return { success: true, result: { appliedChapters: [], staleChapters: items.map(item => item.chapterNumber) } }
      }
      return baseInvoke(channel, ...args)
    })

    let mode: 'normal' | 'invalid' | 'partial' = 'normal'
    const capturedParams: BlueprintRipplePatchCommandParams[] = []
    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      capturedParams.push(params)
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          if (mode === 'invalid') {
            return { proposals: [], droppedChapters: 0, invalidFieldsDropped: 1, downstreamImpactWarning: null }
          }
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          return {
            proposals: [
              {
                chapterNumber: 11,
                baseBlueprintHash: blueprintRippleHash(ch11),
                reason: '微调第11章',
                before: { keyEvents: ch11.keyEvents },
                after: { keyEvents: '第11章新冲突' },
              },
            ],
            droppedChapters: mode === 'partial' ? 1 : 0,
            invalidFieldsDropped: mode === 'partial' ? 1 : 0,
            downstreamImpactWarning: '请顺延检查后续章节。',
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await expect.element(page.getByRole('button', { name: '按指令局部微调…' })).toBeVisible()

    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '微调冲突')

    await userEvent.click(dialog.getByRole('checkbox', { name: '第 11 章' }).element().closest('label')!)
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '12')
    await userEvent.click(dialog.getByRole('checkbox', { name: '第 12 章' }).element().closest('label')!)
    await expect.element(dialog.getByText('区间内可编辑章已全部锁定')).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: '生成微调预览' })).toBeDisabled()

    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '11')
    await expect.element(dialog.getByRole('button', { name: '生成微调预览' })).toBeEnabled()

    const fieldLabels = dialog.element().querySelectorAll<HTMLLabelElement>('.stage-ripple-locks label.pi-check')
    for (const label of fieldLabels) {
      await userEvent.click(label)
    }
    await expect.element(dialog.getByText('所有可微调字段已全部锁定')).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: '生成微调预览' })).toBeDisabled()
    await userEvent.click(fieldLabels[0]!)
    await expect.element(dialog.getByRole('button', { name: '生成微调预览' })).toBeEnabled()

    mode = 'invalid'
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    await expect.element(dialog.getByText('AI 返回了无效或受保护的改动，已全部忽略')).toBeVisible()

    mode = 'partial'
    await userEvent.click(dialog.getByRole('button', { name: '返回调整' }))
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    await expect.element(dialog.getByText('已自动忽略部分无效或受保护的改动')).toBeVisible()
    await expect.element(dialog.getByText('微调第11章')).toBeVisible()

    mode = 'normal'
    await userEvent.click(dialog.getByRole('button', { name: '返回调整' }))
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    const oldCh11Hash = blueprintRippleHash(capturedParams.at(-1)!.allBlueprints.find(item => item.chapterNumber === 11)!)

    await userEvent.click(dialog.getByRole('button', { name: '接受本章' }))
    await expect.element(dialog.getByText('蓝图已变动，未写入。请重新生成。')).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: '返回调整' })).toBeEnabled()

    await userEvent.click(dialog.getByRole('button', { name: '返回调整' }))
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    const refreshedCh11 = capturedParams.at(-1)!.allBlueprints.find(item => item.chapterNumber === 11)!
    expect(refreshedCh11.keyEvents).toBe('数据库已更新的最新冲突')
    expect(blueprintRippleHash(refreshedCh11)).not.toBe(oldCh11Hash)
    expect(blueprintRippleHash(refreshedCh11)).toBe(blueprintRippleHash(storedBlueprints.find(item => item.chapterNumber === 11)!))

    await act(async () => {
      resolveParentReload?.()
      await Promise.resolve()
    })

    returnAllStale = false
    await userEvent.click(dialog.getByRole('button', { name: '顺延微调下一批' }))
    await expect.element(dialog.getByLabelText('起始章')).toHaveValue('12')
  })

  it('BlueprintRippleDialog：stale CAS 后本地刷新失败且父级尚未刷新时，返回重生成必须重试拉库、失败则阻断绝不复用旧哈希', async () => {
    let phase: 'idle' | 'hold-parent' | 'reject-apply-refresh' | 'reject-retry-refresh' | 'recover' = 'idle'
    let resolveParentReload: (() => void) | null = null
    const baseInvoke = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-get-all') {
        if (phase === 'hold-parent') {
          phase = 'reject-apply-refresh'
          await new Promise<void>(resolve => { resolveParentReload = resolve })
          return storedBlueprints
        }
        if (phase === 'reject-apply-refresh') {
          phase = 'reject-retry-refresh'
          throw new Error('DB_TEMP_BUSY')
        }
        if (phase === 'reject-retry-refresh') {
          phase = 'recover'
          throw new Error('DB_STILL_BUSY')
        }
        if (phase === 'recover') {
          phase = 'idle'
          return storedBlueprints
        }
      }
      if (channel === 'db:blueprint-apply-ripple-patch') {
        const items = args[0] as BlueprintRippleApplyItem[]
        storedBlueprints = storedBlueprints.map(item =>
          item.chapterNumber === 11 ? { ...item, keyEvents: '失败恢复后拉取到的最新冲突' } : item,
        )
        phase = 'hold-parent'
        return { success: true, result: { appliedChapters: [], staleChapters: items.map(item => item.chapterNumber) } }
      }
      return baseInvoke(channel, ...args)
    })

    const capturedParams: BlueprintRipplePatchCommandParams[] = []
    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      capturedParams.push(params)
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          return {
            proposals: [
              {
                chapterNumber: 11,
                baseBlueprintHash: blueprintRippleHash(ch11),
                reason: '微调第11章',
                before: { keyEvents: ch11.keyEvents },
                after: { keyEvents: '第11章新冲突' },
              },
            ],
            droppedChapters: 0,
            invalidFieldsDropped: 0,
            downstreamImpactWarning: null,
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '11')
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '微调冲突')
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))

    const oldCh11Hash = blueprintRippleHash(capturedParams.at(-1)!.allBlueprints.find(item => item.chapterNumber === 11)!)
    await userEvent.click(dialog.getByRole('button', { name: '接受本章' }))
    await expect.element(dialog.getByRole('alert')).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: '返回调整' })).toBeEnabled()

    await userEvent.click(dialog.getByRole('button', { name: '返回调整' }))
    const callsBeforeBlockedRetry = capturedParams.length
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    await expect.element(dialog.getByRole('alert')).toBeVisible()
    expect(capturedParams).toHaveLength(callsBeforeBlockedRetry)

    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    await expect.element(dialog.getByText('微调第11章')).toBeVisible()
    expect(capturedParams).toHaveLength(callsBeforeBlockedRetry + 1)
    const recoveredCh11 = capturedParams.at(-1)!.allBlueprints.find(item => item.chapterNumber === 11)!
    expect(recoveredCh11.keyEvents).toBe('失败恢复后拉取到的最新冲突')
    expect(blueprintRippleHash(recoveredCh11)).not.toBe(oldCh11Hash)
    expect(blueprintRippleHash(recoveredCh11)).toBe(blueprintRippleHash(storedBlueprints.find(item => item.chapterNumber === 11)!))

    await act(async () => {
      resolveParentReload?.()
      await Promise.resolve()
    })
  })

  it('BlueprintRippleDialog：父级蓝图尚未刷新时连续两次接受同一章微调，累计修改持续生效且后续生成沿用最新哈希', async () => {
    let initialLoaded = false
    const pendingReloads: Array<{ snapshot: ChapterBlueprint[]; resolve: (items: ChapterBlueprint[]) => void }> = []
    const baseInvoke = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-get-all') {
        if (!initialLoaded) {
          initialLoaded = true
          return storedBlueprints
        }
        const snapshotAtRequest = storedBlueprints.map(item => ({ ...item, characters: [...item.characters] }))
        return new Promise<ChapterBlueprint[]>(resolve => {
          pendingReloads.push({ snapshot: snapshotAtRequest, resolve })
        })
      }
      if (channel === 'db:blueprint-apply-ripple-patch') {
        const items = args[0] as BlueprintRippleApplyItem[]
        appliedCalls.push(items)
        const appliedChapters: number[] = []
        const staleChapters: number[] = []
        storedBlueprints = storedBlueprints.map(item => {
          const matched = items.find(patchItem => patchItem.chapterNumber === item.chapterNumber)
          if (!matched) return item
          if (blueprintRippleHash(item) !== matched.baseBlueprintHash) {
            staleChapters.push(item.chapterNumber)
            return item
          }
          appliedChapters.push(item.chapterNumber)
          return { ...item, ...matched.patch }
        })
        return { success: true, result: { appliedChapters, staleChapters } }
      }
      return baseInvoke(channel, ...args)
    })

    const capturedParams: BlueprintRipplePatchCommandParams[] = []
    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      const round = capturedParams.length + 1
      capturedParams.push(params)
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          if (round === 1) {
            return {
              proposals: [{
                chapterNumber: 11,
                baseBlueprintHash: blueprintRippleHash(ch11),
                reason: '第一次微调冲突',
                before: { keyEvents: ch11.keyEvents },
                after: { keyEvents: '第11章第一次微调冲突' },
              }],
              droppedChapters: 0,
              invalidFieldsDropped: 0,
              downstreamImpactWarning: null,
            }
          }
          if (round === 2) {
            return {
              proposals: [{
                chapterNumber: 11,
                baseBlueprintHash: blueprintRippleHash(ch11),
                reason: '第二次微调标题',
                before: { title: ch11.title },
                after: { title: '第11章 两次微调后标题' },
              }],
              droppedChapters: 0,
              invalidFieldsDropped: 0,
              downstreamImpactWarning: null,
            }
          }
          return {
            proposals: [{
              chapterNumber: 11,
              baseBlueprintHash: blueprintRippleHash(ch11),
              reason: '第三次微调目标',
              before: { purpose: ch11.purpose },
              after: { purpose: '第11章第三次微调目标' },
            }],
            droppedChapters: 0,
            invalidFieldsDropped: 0,
            downstreamImpactWarning: null,
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '11')
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '连续局部微调')

    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    await userEvent.click(dialog.getByRole('button', { name: '接受本章' }))
    await expect.element(dialog.getByText('已接受，蓝图已更新。')).toBeVisible()
    expect(appliedCalls).toHaveLength(1)

    await userEvent.click(dialog.getByRole('button', { name: '返回调整' }))
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    const round2Ch11 = capturedParams[1]!.allBlueprints.find(item => item.chapterNumber === 11)!
    expect(round2Ch11.keyEvents).toBe('第11章第一次微调冲突')
    expect(round2Ch11.title).toBe('第11章 旧标题')

    await userEvent.click(dialog.getByRole('button', { name: '接受本章' }))
    await expect.element(dialog.getByText('已接受，蓝图已更新。')).toBeVisible()
    expect(appliedCalls).toHaveLength(2)

    await userEvent.click(dialog.getByRole('button', { name: '返回调整' }))
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    const round3Ch11 = capturedParams[2]!.allBlueprints.find(item => item.chapterNumber === 11)!
    expect(round3Ch11.keyEvents).toBe('第11章第一次微调冲突')
    expect(round3Ch11.title).toBe('第11章 两次微调后标题')
    expect(blueprintRippleHash(round3Ch11)).toBe(blueprintRippleHash(storedBlueprints.find(item => item.chapterNumber === 11)!))

    await act(async () => {
      const firstReload = pendingReloads.shift()
      firstReload?.resolve(firstReload.snapshot)
      await Promise.resolve()
    })

    await userEvent.click(dialog.getByRole('button', { name: '返回调整' }))
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    const round4Ch11 = capturedParams[3]!.allBlueprints.find(item => item.chapterNumber === 11)!
    expect(round4Ch11.keyEvents).toBe('第11章第一次微调冲突')
    expect(round4Ch11.title).toBe('第11章 两次微调后标题')
    expect(blueprintRippleHash(round4Ch11)).toBe(blueprintRippleHash(storedBlueprints.find(item => item.chapterNumber === 11)!))

    await act(async () => {
      while (pendingReloads.length > 0) {
        const nextReload = pendingReloads.shift()!
        nextReload.resolve(nextReload.snapshot)
      }
      await Promise.resolve()
    })
  })

  it('BlueprintRipplePreview：无越界警告且存在后续章节时展示顺延微调下一批并推进区间，有警告时不重复渲染', async () => {
    let warning: string | null = null
    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          return {
            proposals: [{
              chapterNumber: 11,
              baseBlueprintHash: blueprintRippleHash(ch11),
              reason: '仅微调第11章，无越界影响',
              before: { keyEvents: ch11.keyEvents },
              after: { keyEvents: '第11章微调后事件' },
            }],
            droppedChapters: 0,
            invalidFieldsDropped: 0,
            downstreamImpactWarning: warning,
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '11')
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '平滑调整第11章')

    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    expect(dialog.element().querySelector('.stage-ripple-next-bar')).toBeTruthy()
    expect(dialog.getByRole('button', { name: '顺延微调下一批' }).elements()).toHaveLength(1)

    await userEvent.click(dialog.getByRole('button', { name: '顺延微调下一批' }))
    await expect.element(dialog.getByLabelText('起始章')).toHaveValue('12')

    warning = '第 11 章调整可能影响第 12 章衔接。'
    await userEvent.selectOptions(dialog.getByLabelText('起始章'), '11')
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '11')
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    await expect.element(dialog.getByText('越界衔接提醒')).toBeVisible()
    expect(dialog.element().querySelector('.stage-ripple-next-bar')).toBeNull()
    expect(dialog.getByRole('button', { name: '顺延微调下一批' }).elements()).toHaveLength(1)
  })

  it('BlueprintCard 单栏原位微调与弹窗目标字段限定：只改目标栏且防中途手改覆盖', async () => {
    const capturedParams: BlueprintRipplePatchCommandParams[] = []
    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      capturedParams.push(params)
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          if (params.targetField === 'title') {
            return {
              proposals: [{
                chapterNumber: 11,
                baseBlueprintHash: blueprintRippleHash(ch11),
                reason: '只改标题',
                before: { title: ch11.title },
                after: { title: '第11章 暗潮潜行' },
              }],
              droppedChapters: 0,
              invalidFieldsDropped: 0,
              downstreamImpactWarning: null,
            }
          }
          return {
            proposals: [{
              chapterNumber: 11,
              baseBlueprintHash: blueprintRippleHash(ch11),
              reason: '仅收紧冲突',
              before: { keyEvents: ch11.keyEvents },
              after: { keyEvents: '林舟改用暗语试探守塔人' },
            }],
            droppedChapters: 0,
            invalidFieldsDropped: 0,
            downstreamImpactWarning: null,
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    const conflictBtn = page.getByRole('button', { name: 'AI 微调「冲突与转折」' })
    await expect.element(conflictBtn).toBeVisible()
    await userEvent.click(conflictBtn)

    const popover = page.getByRole('dialog', { name: /AI 微调「冲突与转折」/ })
    await expect.element(popover).toBeVisible()
    await userEvent.fill(popover.getByRole('textbox'), '改成暗中试探')
    await userEvent.click(popover.getByRole('button', { name: '生成预览' }))
    await expect.element(popover.getByText('林舟改用暗语试探守塔人')).toBeVisible()
    expect(capturedParams[0]?.targetField).toBe('keyEvents')
    expect(capturedParams[0]?.lockedFields.has('title')).toBe(true)
    expect(capturedParams[0]?.lockedFields.has('keyEvents')).toBe(false)

    await userEvent.click(popover.getByRole('button', { name: '采用修改' }))
    expect((page.getByLabelText('冲突与转折').element() as HTMLTextAreaElement).value).toBe('林舟改用暗语试探守塔人')
    expect((page.getByLabelText('章节标题').element() as HTMLInputElement).value).toBe('第11章 旧标题')
    expect(appliedCalls).toHaveLength(0)

    await userEvent.click(page.getByRole('button', { name: '保存此章' }))
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'db:blueprint-upsert',
      expect.objectContaining({ chapterNumber: 11, keyEvents: '林舟改用暗语试探守塔人', title: '第11章 旧标题' }),
      PATH,
      SESSION,
    ))
    storedBlueprints = storedBlueprints.map(item =>
      item.chapterNumber === 11 ? { ...item, keyEvents: '林舟改用暗语试探守塔人' } : item,
    )

    await userEvent.click(page.getByRole('button', { name: '按指令微调本章…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(dialog.getByLabelText('目标字段'), 'title')
    await expect.element(dialog.getByText('仅微调「标题」，其余字段保持原样')).toBeVisible()
    expect(dialog.element().textContent).not.toContain('锁定不改的字段')
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '起一个更冷峻的标题')
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))
    expect(capturedParams.at(-1)?.targetField).toBe('title')
    await expect.element(dialog.getByText('只改标题')).toBeVisible()
    expect(dialog.element().querySelector('ins')?.textContent).toContain('暗潮潜行')
  })

  it('BlueprintRippleDialog 逐字段勾选接受：章级 indeterminate 联动，仅写入已勾字段并保留未勾字段', async () => {
    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          const ch12 = params.allBlueprints.find(item => item.chapterNumber === 12)!
          return {
            proposals: [
              {
                chapterNumber: 11,
                baseBlueprintHash: blueprintRippleHash(ch11),
                reason: '多栏微调第11章',
                before: { title: ch11.title, keyEvents: ch11.keyEvents, suspenseHook: ch11.suspenseHook },
                after: {
                  title: '第11章 新标题（不采纳）',
                  keyEvents: '第11章 仅采纳的新冲突',
                  suspenseHook: '第11章 仅采纳的新悬念',
                },
              },
              {
                chapterNumber: 12,
                baseBlueprintHash: blueprintRippleHash(ch12),
                reason: '微调第12章',
                before: { purpose: ch12.purpose },
                after: { purpose: '第12章 新目标' },
              },
            ],
            droppedChapters: 0,
            invalidFieldsDropped: 0,
            downstreamImpactWarning: null,
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '12')
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '逐栏检查后微调')
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))

    await expect.element(dialog.getByText('已选 3 / 3 项')).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: '接受已勾选（2 章 · 4 项）' })).toBeVisible()

    const ch11Checkbox = dialog.getByRole('checkbox', { name: '第 11 章' }).element() as HTMLInputElement
    const titleCheckbox = dialog.getByRole('checkbox', { name: '标题' }).element() as HTMLInputElement
    expect(ch11Checkbox.checked).toBe(true)
    expect(ch11Checkbox.indeterminate).toBe(false)

    await userEvent.click(titleCheckbox.closest('label')!)
    expect(titleCheckbox.checked).toBe(false)
    expect(ch11Checkbox.checked).toBe(false)
    expect(ch11Checkbox.indeterminate).toBe(true)
    await expect.element(dialog.getByText('已选 2 / 3 项')).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: '接受已勾选（2 章 · 3 项）' })).toBeVisible()

    await userEvent.click(dialog.getByRole('button', { name: '接受已勾选（2 章 · 3 项）' }))
    expect(appliedCalls).toHaveLength(1)
    expect(appliedCalls[0]).toEqual([
      {
        chapterNumber: 11,
        baseBlueprintHash: expect.any(String),
        patch: {
          keyEvents: '第11章 仅采纳的新冲突',
          suspenseHook: '第11章 仅采纳的新悬念',
        },
      },
      {
        chapterNumber: 12,
        baseBlueprintHash: expect.any(String),
        patch: {
          purpose: '第12章 新目标',
        },
      },
    ])
    const saved11 = storedBlueprints.find(item => item.chapterNumber === 11)!
    expect(saved11.title).toBe('第11章 旧标题')
    expect(saved11.keyEvents).toBe('第11章 仅采纳的新冲突')
    expect(saved11.suspenseHook).toBe('第11章 仅采纳的新悬念')
    await expect.element(dialog.getByText('已接受 2 / 3 项改动，蓝图已更新。')).toBeVisible()
  })

  it('跨页切回保留未接受蓝图提案与逐字段勾选、编辑后诚实触发并发保护、支持 InlineConfirm 放弃且跨书隔离', async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-apply-ripple-patch') {
        const items = args[0] as BlueprintRippleApplyItem[]
        appliedCalls.push(items)
        const appliedChapters: number[] = []
        const staleChapters: number[] = []
        storedBlueprints = storedBlueprints.map(item => {
          const matched = items.find(patchItem => patchItem.chapterNumber === item.chapterNumber)
          if (!matched) return item
          if (blueprintRippleHash(item) !== matched.baseBlueprintHash) {
            staleChapters.push(item.chapterNumber)
            return item
          }
          appliedChapters.push(item.chapterNumber)
          return { ...item, ...matched.patch }
        })
        return { success: true, result: { appliedChapters, staleChapters } }
      }
      return baseInvoke(channel, ...args)
    })

    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          const ch12 = params.allBlueprints.find(item => item.chapterNumber === 12)!
          return {
            proposals: [
              {
                chapterNumber: 11,
                baseBlueprintHash: blueprintRippleHash(ch11),
                reason: '第11章延后揭示',
                before: { title: ch11.title, keyEvents: ch11.keyEvents },
                after: { title: '第11章 暂存新标题', keyEvents: '第11章 暂存新冲突' },
              },
              {
                chapterNumber: 12,
                baseBlueprintHash: blueprintRippleHash(ch12),
                reason: '第12章补铺垫',
                before: { purpose: ch12.purpose },
                after: { purpose: '第12章 暂存新目标' },
              },
            ],
            droppedChapters: 0,
            invalidFieldsDropped: 0,
            downstreamImpactWarning: null,
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '12')
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '跨页核对后再决定')
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))

    const titleCheckbox = dialog.getByRole('checkbox', { name: '标题' }).element() as HTMLInputElement
    await userEvent.click(titleCheckbox.closest('label')!)
    expect(titleCheckbox.checked).toBe(false)
    await userEvent.click(dialog.getByRole('button', { name: '关闭' }))

    await act(async () => root?.unmount())
    host?.remove()
    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)

    await expect.element(page.getByText(/有一份待确认的蓝图微调提案/)).toBeVisible()
    await userEvent.click(page.getByRole('button', { name: '继续查看提案' }))
    const resumed = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await expect.element(resumed).toBeVisible()
    expect((resumed.getByRole('checkbox', { name: '标题' }).element() as HTMLInputElement).checked).toBe(false)
    expect((resumed.getByRole('checkbox', { name: '冲突与转折' }).element() as HTMLInputElement).checked).toBe(true)
    await expect.element(resumed.getByText('已选 1 / 2 项')).toBeVisible()
    await userEvent.click(resumed.getByRole('button', { name: '关闭' }))

    storedBlueprints = storedBlueprints.map(item =>
      item.chapterNumber === 11 ? { ...item, keyEvents: '作者在切页后手动改写第11章' } : item,
    )
    await act(async () => root?.unmount())
    host?.remove()
    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await userEvent.click(page.getByRole('button', { name: '继续查看提案' }))

    const afterExternalEdit = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await expect.element(afterExternalEdit.getByText('第 11 章蓝图在生成预览后已有变动，应用时将跳过以避免覆盖。')).toBeVisible()
    await userEvent.click(afterExternalEdit.getByRole('button', { name: '接受本章' }).first())
    await expect.element(afterExternalEdit.getByText('蓝图已变动，未写入。请重新生成。')).toBeVisible()
    expect(storedBlueprints.find(item => item.chapterNumber === 11)?.keyEvents).toBe('作者在切页后手动改写第11章')

    await userEvent.click(afterExternalEdit.getByRole('button', { name: '关闭' }))
    await expect.element(page.getByText(/有一份待确认的蓝图微调提案/)).toBeVisible()
    await userEvent.click(page.getByRole('button', { name: '放弃提案…' }))
    await expect.element(page.getByText('放弃后这份未应用的蓝图微调提案将清空。')).toBeVisible()
    await userEvent.click(page.getByRole('button', { name: '放弃提案', exact: true }))
    expect(host!.textContent).not.toContain('有一份待确认的蓝图微调提案')
    expect(useBlueprintRippleDraftStore.getState().draft).toBeNull()

    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const freshDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.fill(freshDialog.getByRole('textbox', { name: '微调指令' }), '另一轮提案')
    await userEvent.click(freshDialog.getByRole('button', { name: '生成微调预览' }))
    await userEvent.click(freshDialog.getByRole('button', { name: '关闭' }))
    expect(useBlueprintRippleDraftStore.getState().draft).not.toBeNull()

    const otherSession = { projectId: 'other-book', leaseId: 'lease-other', projectPath: 'C:\\novels\\other-book' }
    await act(async () => {
      setActiveProjectSessionContext(otherSession)
      useProjectStore.setState({
        currentProject: {
          id: otherSession.projectId,
          sessionLease: otherSession.leaseId,
          name: '另一本书',
          path: otherSession.projectPath,
          novelConfig: { ...BASE_CONFIG },
        } as unknown as ProjectData,
      })
    })
    expect(useBlueprintRippleDraftStore.getState().draft).toBeNull()
  })

  it('无渲染期 setState 报错；顺延下一批取消、切到其他章且返回 0 改动均不丢失原有待确认提案', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error')
    let returnEmpty = false
    vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function (params: BlueprintRipplePatchCommandParams) {
      return {
        execute: async (): Promise<BlueprintRipplePatchResult> => {
          if (returnEmpty) {
            return { proposals: [], droppedChapters: 0, invalidFieldsDropped: 0, downstreamImpactWarning: null }
          }
          const ch11 = params.allBlueprints.find(item => item.chapterNumber === 11)!
          return {
            proposals: [{
              chapterNumber: 11,
              baseBlueprintHash: blueprintRippleHash(ch11),
              reason: '保留第11章原提案',
              before: { title: ch11.title, keyEvents: ch11.keyEvents },
              after: { title: '第11章 原提案标题', keyEvents: '第11章 原提案冲突' },
            }],
            droppedChapters: 0,
            invalidFieldsDropped: 0,
            downstreamImpactWarning: null,
          }
        },
      }
    } as never)

    await mount(<StageBlueprint projectKey={PATH} initialChapterNumber={11} />)
    await userEvent.click(page.getByRole('button', { name: '按指令局部微调…' }))
    const dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await userEvent.selectOptions(dialog.getByLabelText('结束章'), '11')
    await userEvent.fill(dialog.getByRole('textbox', { name: '微调指令' }), '微调第11章')
    await userEvent.click(dialog.getByRole('button', { name: '生成微调预览' }))

    const titleCheckbox = dialog.getByRole('checkbox', { name: '标题' }).element() as HTMLInputElement
    await userEvent.click(titleCheckbox.closest('label')!)
    expect(titleCheckbox.checked).toBe(false)

    await userEvent.click(dialog.getByRole('button', { name: '顺延微调下一批' }))
    await expect.element(dialog.getByLabelText('起始章')).toHaveValue('12')
    await expect.element(dialog.getByText('已有待确认的微调提案（第 11 章）')).toBeVisible()
    await userEvent.click(dialog.getByRole('button', { name: '取消' }))

    await expect.element(page.getByText('有一份待确认的蓝图微调提案（第 11 章）')).toBeVisible()

    await userEvent.click(host!.querySelectorAll<HTMLButtonElement>('.stage-bp-plan-item')[2]!)
    await userEvent.click(page.getByRole('button', { name: '按指令微调本章…' }))
    const ch12Dialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await expect.element(ch12Dialog.getByText('已有待确认的微调提案（第 11 章）')).toBeVisible()
    await expect.element(ch12Dialog.getByRole('button', { name: '查看原提案' })).toBeVisible()

    returnEmpty = true
    await userEvent.fill(ch12Dialog.getByRole('textbox', { name: '微调指令' }), '检查第12章是否需要改')
    await userEvent.click(ch12Dialog.getByRole('button', { name: '生成微调预览' }))
    await expect.element(ch12Dialog.getByText('本区间无需改动')).toBeVisible()
    await userEvent.click(ch12Dialog.getByRole('button', { name: '关闭' }))

    await expect.element(page.getByText('有一份待确认的蓝图微调提案（第 11 章）')).toBeVisible()
    await userEvent.click(page.getByRole('button', { name: '继续查看提案' }))
    const resumed = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    await expect.element(resumed.getByText('保留第11章原提案')).toBeVisible()
    expect((resumed.getByRole('checkbox', { name: '标题' }).element() as HTMLInputElement).checked).toBe(false)
    expect((resumed.getByRole('checkbox', { name: '冲突与转折' }).element() as HTMLInputElement).checked).toBe(true)

    const renderUpdateErrors = consoleErrorSpy.mock.calls.filter(args =>
      args.some(arg => typeof arg === 'string' && arg.includes('Cannot update a component')),
    )
    expect(renderUpdateErrors).toEqual([])

    await userEvent.click(resumed.getByRole('button', { name: '关闭' }))
    await act(async () => root?.unmount())
    host?.remove()

    await mount(
      <BlueprintRippleDialog
        open
        onClose={() => undefined}
        projectKey="C:\\novels\\mismatched-book"
        blueprints={storedBlueprints}
        initialStart={11}
        initialEnd={11}
        restoreSavedDraft
        finalizedChapters={new Set()}
        draftedChapters={new Set()}
        unsavedChapterNumbers={new Set()}
      />,
    )
    const mismatchedDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
    expect(mismatchedDialog.element().textContent).not.toContain('保留第11章原提案')
    expect(useBlueprintRippleDraftStore.getState().getDraft(SESSION)?.result.proposals[0]?.reason).toBe('保留第11章原提案')
  })
})
