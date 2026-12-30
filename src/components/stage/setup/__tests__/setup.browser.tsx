/* eslint-disable react-refresh/only-export-components */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoreApi } from 'zustand'
import { act, useEffect } from 'react'
import { userEvent } from 'vitest/browser'
import { createRoot, type Root } from 'react-dom/client'

import type { NovelConfig, ProjectData } from '../../../../shared/ipc-channels'
import { createImportWorkflow } from '../../../../services/workflows/import-workflow'
import { IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION, type ImportRunSnapshot } from '../../../../shared/import-run'
import { globalEventBus } from '../../../../shared/event-bus'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useEditorStore } from '../../../../stores/editor-store'
import { useDraftStore } from '../../../../stores/draft-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useLayoutStore } from '../../../../stores/layout-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../../stores/locale-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { IS_MAC } from '../../shortcut-keys'
import { useStageShortcuts } from '../../use-stage-shortcuts'
import { useStageWorkRefresh, useStoryFactsReminder } from '../../use-stage-work'
import StageWorkspace from '../../StageWorkspace'
import { recordAiSources, type AiSources } from '../../../../shared/novel-config-ai-sources'
import StageSetup from '../StageSetup'

const COMMAND = IS_MAC ? { metaKey: true } : { ctrlKey: true }

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}
const restores = [snapshot(useLayoutStore), snapshot(useProjectStore), snapshot(useLLMStore), snapshot(useEditorStore), snapshot(useWorkflowStore), snapshot(useLocaleStore)]

const PATH = 'C:\\novels\\island'
const SESSION = { projectId: 'island', leaseId: 'lease-1', projectPath: PATH }
const BLANK: Partial<NovelConfig> = {
  coreOutline: '', genre: '', subGenre: '', targetAudience: '', totalChapters: 24, wordsPerChapter: 3000,
  worldSetting: '', goldenFinger: '', protagonistProfile: '', globalGuidance: '', writingStyle: '', referenceWorks: '',
  narrativePOV: 'third_limited', plotStructure: 'three_act', writingLanguage: 'zh-CN',
}

let root: Root | undefined
let host: HTMLDivElement | undefined

function project(config: Partial<NovelConfig>, aiSources?: AiSources) {
  setActiveProjectSessionContext(SESSION)
  useProjectStore.setState({ currentProject: { id: 'island', sessionLease: 'lease-1', name: '雾岛', path: PATH, novelConfig: { ...BLANK, ...config }, aiSources } as unknown as ProjectData })
}

function Shortcuts() {
  useStageShortcuts({ library: false, focus: false })
  return null
}

function WorkRefresh({ library = false, focus = false }: { library?: boolean; focus?: boolean }) {
  useStageWorkRefresh()
  return <StageWorkspace library={library} focus={focus} />
}

async function mount(withWork = false) {
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 1200px; height: 900px;'
  document.body.append(host)
  root = createRoot(host)
  if (withWork) host.style.cssText = 'position:fixed;inset:10px;display:flex;'
  await act(async () => root!.render(<><Shortcuts />{withWork ? <WorkRefresh /> : <StageSetup projectKey={PATH} />}</>))
  if (withWork) await vi.waitFor(() => expect(field(/^核心大纲/)).toBeTruthy())
}

const alertText = () => [...host!.querySelectorAll('[role="alert"]')].map(node => node.textContent).join(' | ')
const dirtyConfigTab = () => useEditorStore.setState({ tabs: [{ id: 'config', name: '设定', type: 'config', projectKey: PATH, dirty: true }] as never, activeTabId: 'config' })
const SAVE_FAILED = '没能保存。设定还在这一页，没有丢，可以再保存一次。'

const byName = (name: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>('button')]
  .find(button => {
    const label = button.getAttribute('aria-label') ?? button.textContent?.trim() ?? ''
    return typeof name === 'string' ? label === name : name.test(label)
  })
const next = () => byName(/^下一步：故事架构/)!
const hint = () => host!.querySelector('.stage-setup-foot [role="status"]')!.textContent
const field = (label: RegExp) => [...host!.querySelectorAll<HTMLSelectElement | HTMLTextAreaElement>('select, textarea')]
  .find(control => label.test(control.labels?.[0]?.textContent ?? ''))!
const requiredLabel = (name: string) => [...host!.querySelectorAll('.stage-setup-label')].find(label => label.textContent?.startsWith(name))!
const sheetRow = (name: string) => [...host!.querySelectorAll('.stage-setup-row')].find(row => row.querySelector('label')?.textContent === name)!
const sheetMarks = () => Object.fromEntries([...host!.querySelectorAll('.stage-setup-row')]
  .map(row => [row.querySelector('label')!.textContent, row.querySelector('[data-mark]')?.textContent ?? null]))
const sheetCount = () => host!.querySelector('.stage-setup-sheet-count')!.textContent

async function click(element: HTMLElement | undefined) {
  expect(element, '要点击的元素存在').toBeTruthy()
  await act(async () => element!.click())
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function write(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  useWorkflowStore.setState({ startWorkflow: vi.fn(async () => undefined), getResourceConflict: () => null } as never)
  useLLMStore.setState({ loaded: true, models: [{ id: 'model', purposes: ['generation'] }] as never, defaultModelId: 'model' })
  useEditorStore.setState({ tabs: [], activeTabId: null })
  useProjectStore.setState({ saveProject: vi.fn(async () => true) } as never)
})

afterEach(async () => {
  const toasts = document.querySelectorAll<HTMLButtonElement>('button[aria-label="关闭通知"]')
  for (const close of toasts) await act(async () => close.click())
  if (toasts.length) await vi.waitFor(() => expect(byName('关闭通知')).toBeUndefined())
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
  vi.restoreAllMocks()
})

describe('设定页', () => {
  it('日文界面显示日文的基本设定、设定细则和类型选项', async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    project({ genre: '悬疑' })
    await mount()

    const genre = field(/^ジャンル$/) as HTMLSelectElement
    expect(genre.selectedOptions[0].textContent).toBe('ミステリー')
    expect(sheetRow('主人公の設定').querySelector('textarea')).not.toBeNull()
    expect(host!.textContent).not.toContain('Genre')
    expect(host!.textContent).not.toContain('Protagonist')
    expect(host!.textContent).not.toContain('Mystery')
  })

  it('必填未齐时下一步不可用，提示写明还缺哪几项；补齐后才能往下走', async () => {
    project({})
    await mount()
    expect(next().disabled).toBe(true)
    expect(hint()).toBe('还差 3 项：核心大纲、类型、目标读者')
    expect(next().getAttribute('aria-describedby')).toBe(host!.querySelector('.stage-setup-foot [role="status"]')!.id)

    await write(field(/^核心大纲/) as HTMLTextAreaElement, '一个收到匿名信的年轻人登上末班车。')
    await choose(field(/^类型/) as HTMLSelectElement, '悬疑')
    expect(hint()).toBe('选好目标读者就能继续')
    expect(next().disabled).toBe(true)
    expect(host!.querySelector('[data-missing]')?.textContent).toBe('目标读者 · 必填')

    await choose(field(/^目标读者/) as HTMLSelectElement, '全龄')
    expect(hint()).toBe('设定已齐，可以往下走')
    expect(next().disabled).toBe(false)
    expect([...host!.querySelectorAll('.pi-btn--primary')]).toHaveLength(1)
  })

  it('下一步先保存设定再去架构', async () => {
    project({ coreOutline: '雾钟提前一刻响起。', genre: '悬疑', targetAudience: '全龄' })
    useEditorStore.setState({ tabs: [{ id: 'config', name: '设定', type: 'config', projectKey: PATH, dirty: true }] as never, activeTabId: 'config' })
    await mount()
    await click(next())
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(1)
    expect(useEditorStore.getState().tabs.map(tab => tab.type)).toContain('world-building')
  })

  describe('下一步的保存还没返回时作者已经离开，保存完成后不把作者拉去架构', () => {
    let finishSave: (saved: boolean) => void = () => {}
    async function clickNextWithSlowSave() {
      project({ coreOutline: '雾钟提前一刻响起。', genre: '悬疑', targetAudience: '全龄' })
      dirtyConfigTab()
      useProjectStore.setState({ saveProject: vi.fn(() => new Promise<boolean>(resolve => { finishSave = resolve })) } as never)
      await mount()
      await click(next())
    }

    it('回到了书房', async () => {
      await clickNextWithSlowSave()
      await act(async () => useLayoutStore.getState().setSidebarView('home'))
      await act(async () => finishSave(true))
      expect(useLayoutStore.getState().sidebarView).toBe('home')
      expect(useEditorStore.getState().tabs.map(tab => tab.type)).toEqual(['config'])
    })

    it('打开了设置页', async () => {
      await clickNextWithSlowSave()
      await act(async () => useLayoutStore.setState({ settingsOpen: true, settingsSection: 'llm' }))
      await act(async () => finishSave(true))
      expect(useLayoutStore.getState().settingsOpen).toBe(true)
      expect(useEditorStore.getState().tabs.map(tab => tab.type)).toEqual(['config'])
    })

    it('换到了这部作品的另一个标签', async () => {
      await clickNextWithSlowSave()
      await act(async () => useEditorStore.setState(state => ({
        tabs: [...state.tabs, { id: 'kb', name: '知识库', type: 'knowledge-base', projectKey: PATH, dirty: false } as never],
        activeTabId: 'kb',
      })))
      await act(async () => finishSave(true))
      expect(useEditorStore.getState().activeTabId).toBe('kb')
      expect(useEditorStore.getState().tabs.map(tab => tab.type)).toEqual(['config', 'knowledge-base'])
    })

    it('打开了另一部作品', async () => {
      await clickNextWithSlowSave()
      const other = { projectId: 'harbor', leaseId: 'lease-2', projectPath: 'C:\\novels\\harbor' }
      setActiveProjectSessionContext(other)
      await act(async () => useProjectStore.setState({ currentProject: { id: 'harbor', sessionLease: 'lease-2', name: '港口', path: other.projectPath, novelConfig: { ...BLANK } } as unknown as ProjectData }))
      await act(async () => finishSave(true))
      expect(useEditorStore.getState().tabs.filter(tab => tab.projectKey === other.projectPath)).toEqual([])
    })
  })

  it('Ctrl S 的保存还没返回时下一步不可点，返回后可点并去架构', async () => {
    let finishSave: (saved: boolean) => void = () => {}
    project({ coreOutline: '雾钟提前一刻响起。', genre: '悬疑', targetAudience: '全龄' })
    dirtyConfigTab()
    useProjectStore.setState({ saveProject: vi.fn(() => new Promise<boolean>(resolve => { finishSave = resolve })) } as never)
    await mount()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ...COMMAND, bubbles: true, cancelable: true })) })
    expect(next().disabled).toBe(true)
    await act(async () => {
      useEditorStore.setState(state => ({ tabs: state.tabs.map(tab => ({ ...tab, dirty: false })) }))
      finishSave(true)
    })
    expect(next().disabled).toBe(false)
    await click(next())
    expect(useEditorStore.getState().tabs.map(tab => tab.type)).toContain('world-building')
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(1)
  })

  it('新作品三项必填先用中性的「必填」；离开空着的一项或只差最后一项时才标红', async () => {
    project({})
    await mount()
    const labels = () => ['核心大纲', '类型', '篇幅', '目标读者'].map(name => [requiredLabel(name).textContent, requiredLabel(name).hasAttribute('data-missing')])
    expect(labels()).toEqual([['核心大纲 · 必填', false], ['类型 · 必填', false], ['篇幅', false], ['目标读者 · 必填', false]])

    const outline = field(/^核心大纲/) as HTMLTextAreaElement
    await act(async () => { outline.focus(); outline.blur() })
    expect(labels()[0]).toEqual(['核心大纲 · 必填', true])
    expect(labels()[1]).toEqual(['类型 · 必填', false])
  })

  it('篇幅没填全时，焦点离开篇幅也标红，与其他必填项同一时机', async () => {
    project({ wordsPerChapter: 0 })
    await mount()
    const length = () => requiredLabel('篇幅')
    expect([length().textContent, length().hasAttribute('data-missing')]).toEqual(['篇幅 · 必填', false])

    const chapters = host!.querySelector<HTMLInputElement>('input[aria-label="总章数"]')!
    await act(async () => { chapters.focus(); chapters.blur() })
    expect([length().textContent, length().hasAttribute('data-missing')]).toEqual(['篇幅 · 必填', true])
  })

  it('篇幅超出安全整数时仍算没填全，与预览卡（主进程按安全整数判断）一致', async () => {
    project({ totalChapters: 2 ** 53 })
    await mount()
    expect(requiredLabel('篇幅').textContent).toBe('篇幅 · 必填')
  })

  it('新书：基本设定、设定细则与故事秘密卡都排在核心大纲之上，页头无作品封面入口，六项细则都标「未填」', async () => {
    project({})
    await mount()
    const order = ['.stage-setup-basics', '.stage-setup-sheet', '.stage-setup-secrets-card', '.stage-setup-outline'].map(selector => host!.querySelector(selector)!)
    expect(order[0].compareDocumentPosition(order[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(order[1].compareDocumentPosition(order[2]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(order[2].compareDocumentPosition(order[3]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(byName(/作品封面/)).toBeUndefined()
    expect(sheetCount()).toBe('6 项 · 6 项未填')
    expect(Object.values(sheetMarks())).toEqual(['未填', '未填', '未填', '未填', '未填', '未填'])
    expect(hint()).toBe('还差 3 项：核心大纲、类型、目标读者')
    const styleRow = sheetRow('文风')
    expect(styleRow.querySelectorAll('.stage-setup-row-act button')).toHaveLength(1)
    const extractTrigger = styleRow.querySelector('[data-testid="setup-extract-style-trigger"]')
    expect(extractTrigger).not.toBeNull()
    expect(extractTrigger!.closest('.stage-setup-row-desc')).toBeTruthy()
  })

  it('AI 按钮不可用时读屏能听到原因', async () => {
    useLLMStore.setState({ loaded: true, defaultModelId: null })
    project({ coreOutline: '雾钟提前一刻响起。' })
    await mount()
    const reason = (button: HTMLButtonElement | undefined) => document.getElementById(button!.getAttribute('aria-describedby') ?? '')?.textContent
    expect(reason(byName('AI 补全其余设定'))).toBe('先到「设置 → AI 模型」配置')
    expect(reason(byName('AI 微调「核心大纲」'))).toBe('先到「设置 → AI 模型」配置')
    await act(async () => root!.unmount())
    host!.remove()

    useLLMStore.setState({ loaded: true, models: [{ id: 'model', purposes: ['generation'] }] as never, defaultModelId: 'model' })
    project({})
    await mount()
    expect(reason(byName('AI 补全其余设定'))).toBe('先写核心大纲，AI 按它补全其余设定')
    expect(byName('AI 生成「核心大纲」')?.hasAttribute('aria-describedby')).toBe(false)
  })

  it('AI 按钮按规划环节实际能用的模型判断，和点下去时的门槛一致', async () => {
    const reason = (button: HTMLButtonElement | undefined) => document.getElementById(button!.getAttribute('aria-describedby') ?? '')?.textContent
    useLLMStore.setState({ loaded: true, models: [{ id: 'model', purposes: ['refinement'] }] as never, defaultModelId: 'model', stageModelIds: {} })
    project({ coreOutline: '雾钟提前一刻响起。' })
    await mount()
    expect(reason(byName('AI 微调「核心大纲」'))).toBe('先到「设置 → AI 模型」配置')
    await act(async () => root!.unmount())
    host!.remove()

    useLLMStore.setState({ loaded: true, models: [{ id: 'planner', purposes: ['generation'] }] as never, defaultModelId: null, stageModelIds: { planning: 'planner' } })
    project({ coreOutline: '雾钟提前一刻响起。' })
    await mount()
    expect(byName('AI 微调「核心大纲」')?.hasAttribute('aria-describedby')).toBe(false)
  })

  it('保存失败时页面写明设定还在、可以再保存；点保存、Ctrl S 都一样', async () => {
    project({ coreOutline: '雾钟提前一刻响起。', genre: '悬疑', targetAudience: '全龄' })
    dirtyConfigTab()
    useProjectStore.setState({ saveProject: vi.fn(async () => false) } as never)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await mount()
    expect(alertText()).toBe('')

    await click(byName(/^保存/))
    await expect.poll(alertText).toBe(SAVE_FAILED)
    expect(byName(/^保存/)?.disabled).toBe(false)

    await write(field(/^核心大纲/) as HTMLTextAreaElement, '雾钟提前两刻响起。')
    expect(alertText()).toBe('')
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ...COMMAND, bubbles: true, cancelable: true })) })
    await expect.poll(alertText).toBe(SAVE_FAILED)
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(2)
  })

  it('下一步保存失败时留在设定页并写明原因', async () => {
    project({ coreOutline: '雾钟提前一刻响起。', genre: '悬疑', targetAudience: '全龄' })
    dirtyConfigTab()
    useProjectStore.setState({ saveProject: vi.fn(async () => { throw new Error('磁盘已满') }) } as never)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await mount()
    await click(next())
    await expect.poll(alertText).toBe(SAVE_FAILED)
    expect(useEditorStore.getState().tabs.map(tab => tab.type)).toEqual(['config'])
  })

  it('单项 AI 生成失败时在那一项下面写明原因（已填项经微调弹层整段重写触发）', async () => {
    project({ coreOutline: '雾钟提前一刻响起。' })
    await mount()
    await click(byName('AI 微调「核心大纲」'))
    await click(byName('整段重写'))
    await expect.poll(alertText).toBe('「核心大纲」没有生成：出了意外问题，暂时说不清原因。请再试一次。原来的内容没有改动。')
    expect(host!.querySelector('.stage-setup-outline [role="alert"]')).not.toBeNull()
    expect((field(/^核心大纲/) as HTMLTextAreaElement).value).toBe('雾钟提前一刻响起。')

    await choose(field(/^类型/) as HTMLSelectElement, '悬疑')
    expect(alertText()).not.toBe('')
    await write(field(/^核心大纲/) as HTMLTextAreaElement, '雾钟提前两刻响起。')
    expect(alertText()).toBe('')
  })

  it('已填项通过微调弹层选定「只用于这一次」模型并点「整段重写」时，透传该模型且替换原内容', async () => {
    const generateFieldModule = await import('../../../../services/workflows/commands/generate-field.command')
    const executeSpy = vi.spyOn(generateFieldModule.GenerateFieldCommand.prototype, 'execute').mockImplementation(async function (this: unknown, params) {
      const replaceExisting = (this as { options?: { replaceExisting?: boolean } }).options?.replaceExisting
      expect(replaceExisting).toBe(true)
      expect(params.context.generationModelId).toBe('alt-model')
      useProjectStore.getState().updateNovelConfig({ worldSetting: '重写后的全新世界观。' }, params.context.projectSession)
      return '重写后的全新世界观。'
    })
    const prevApi = (window as unknown as { aiNovelAPI?: unknown }).aiNovelAPI
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'skills:list-user' || channel === 'skills:list-project') return []
          if (channel === 'fs:check-exists') return false
          return []
        }),
        on: () => () => undefined,
      },
    })
    try {
      useLLMStore.setState({
        loaded: true,
        models: [
          { id: 'model', name: '默认模型', modelName: 'm1', purposes: ['generation'] },
          { id: 'alt-model', name: '备用重写模型', modelName: 'm2', purposes: ['generation'] },
        ] as never,
        defaultModelId: 'model',
      })
      project({ worldSetting: '旧的作者世界观。' })
      await mount()

      await click(byName('AI 微调「世界观」'))
      const pop = document.querySelector<HTMLElement>('.stage-field-patch-pop')!
      const modelSelect = pop.querySelector<HTMLSelectElement>('select')!
      await choose(modelSelect, 'alt-model')
      await click(byName('整段重写'))

      await expect.poll(() => executeSpy.mock.calls.length).toBe(1)
      expect(useProjectStore.getState().currentProject?.novelConfig.worldSetting).toBe('重写后的全新世界观。')
    } finally {
      if (prevApi === undefined) Reflect.deleteProperty(window, 'aiNovelAPI')
      else Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: prevApi })
    }
  })

  it('AI 补全以核心大纲为脑洞启动；已有作者内容时先确认扩写', async () => {
    project({ coreOutline: '雾钟提前一刻响起。', worldSetting: '旧港以潮汐计时。' })
    await mount()
    await click(byName('AI 补全其余设定'))
    const startWorkflow = useWorkflowStore.getState().startWorkflow
    expect(startWorkflow).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('h2')?.textContent).toBe('扩写已有的设定？')
    expect([...dialog.querySelectorAll('li')].map(item => item.textContent)).toEqual(['核心大纲', '世界观设定'])

    await click(byName('继续扩写'))
    expect(startWorkflow).toHaveBeenCalledWith(expect.objectContaining({ type: 'config_generation', projectPath: PATH, projectSession: SESSION }))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('某项设定读出的不是文本时 AI 补全照常走到扩写确认；文风、参考作品有作者内容也列进确认', async () => {
    project({ coreOutline: '雾钟提前一刻响起。', worldSetting: 42 as never, writingStyle: '短句为主。', referenceWorks: '《白鲸》' })
    await mount()
    await click(byName('AI 补全其余设定'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect([...dialog.querySelectorAll('li')].map(item => item.textContent)).toEqual(['核心大纲', '文风', '参考作品'])
  })

  it('设定细则的计数是读屏会播报的状态', async () => {
    project({ coreOutline: '雾钟提前一刻响起。', writingStyle: '短句为主。', referenceWorks: '《白鲸》' })
    await mount()
    expect([...document.querySelectorAll('[role="status"]')].map(node => node.textContent)).toContain('6 项 · 4 项未填')
  })

  it('另一个任务占着设定时 AI 补全不启动，扩写确认留着', async () => {
    project({ coreOutline: '雾钟提前一刻响起。', worldSetting: '旧港以潮汐计时。' })
    useWorkflowStore.setState({ getResourceConflict: () => ({ title: '生成架构' }) } as never)
    await mount()
    await click(byName('AI 补全其余设定'))
    await click(byName('继续扩写'))
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('扩写已有的设定？')
  })

  it('没有核心大纲时 AI 补全不可用；没有模型时所有 AI 按钮不可用并给出添加模型的入口', async () => {
    project({})
    await mount()
    expect(byName('AI 补全其余设定')?.disabled).toBe(true)
    await act(async () => root!.unmount())
    host!.remove()

    useLLMStore.setState({ loaded: true, models: [], defaultModelId: null })
    project({ coreOutline: '雾钟提前一刻响起。' })
    await mount()
    expect(byName('AI 补全其余设定')?.disabled).toBe(true)
    expect(byName('AI 微调「核心大纲」')?.disabled).toBe(true)
    expect(host!.textContent).toContain('还没有配置 AI 模型')
    await click(byName('添加模型'))
    expect(useLayoutStore.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'llm', addModelRequested: true })
  })

  it('有模型但没选默认时，提示去选默认，「去设置」不打开添加表单', async () => {
    const models = useLLMStore.getState().models
    expect(models.length).toBeGreaterThan(0)
    useLLMStore.setState({ loaded: true, models, defaultModelId: null })
    project({ coreOutline: '雾钟提前一刻响起。' })
    await mount()
    expect(host!.textContent).toContain('还没有选默认的 AI 模型')
    expect(host!.textContent).not.toContain('还没有配置 AI 模型')
    await click(byName('去设置'))
    expect(useLayoutStore.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'llm', addModelRequested: false })
  })

  it('基本设定八项不用点开就能改；叙事视角、故事结构恒有值，不标「未填」', async () => {
    project({ subGenre: '海港悬疑', narrativePOV: 'first_person' })
    await mount()
    const basics = host!.querySelector('.stage-setup-basics')!
    expect([...basics.querySelectorAll('.stage-setup-field > .stage-setup-label')].map(label => label.textContent))
      .toEqual(['类型 · 必填', '篇幅', '目标读者 · 必填', '叙事视角', '故事结构', '细分类型', '写作语言', '伏笔沉寂提醒'])
    expect(basics.querySelector('[data-mark]')).toBeNull()
    expect((field(/^叙事视角$/) as HTMLSelectElement).value).toBe('first_person')
    await choose(field(/^故事结构$/) as HTMLSelectElement, 'kishotenketsu')
    expect(useProjectStore.getState().currentProject?.novelConfig.plotStructure).toBe('kishotenketsu')
    await choose(field(/^写作语言$/) as HTMLSelectElement, 'en-US')
    expect(useProjectStore.getState().currentProject?.novelConfig.writingLanguage).toBe('en-US')
    expect(host!.querySelector<HTMLInputElement>('input[placeholder^="如：修仙"]')?.value).toBe('海港悬疑')
  })

  it('设定细则的行内标记与表头计数一致：AI 整项写的标「AI 填写」，在作者原文后补写的标「AI 扩写」，作者一改就消失', async () => {
    const before: Partial<NovelConfig> = { worldSetting: '旧港以潮汐计时。' }
    const written = { protagonistProfile: '林岚，测绘师。', worldSetting: '旧港以潮汐计时。\n\n灯塔归港务局。', goldenFinger: '读潮位刻痕。' }
    project({ ...before, ...written, writingStyle: '短句。' }, recordAiSources(before, {}, written))
    await mount()
    expect(sheetMarks()).toEqual({ 主角人设: 'AI 填写', 世界观: 'AI 扩写', 金手指: 'AI 填写', 文风: null, 全局写作要求: '未填', 参考作品: '未填' })
    expect(sheetCount()).toBe('6 项 · 2 项未填 · 2 项 AI 填写 · 1 项 AI 扩写')

    await write(sheetRow('金手指').querySelector('textarea')!, '读潮位刻痕，误差一个朔望月。')
    expect(sheetMarks().金手指).toBeNull()
    expect(sheetCount()).toBe('6 项 · 2 项未填 · 1 项 AI 填写 · 1 项 AI 扩写')
  })

  it('长内容的设定细则与核心大纲都随内容长高，不在框里滚动', async () => {
    const long = Array.from({ length: 14 }, (_, line) => `第 ${line + 1} 行：旧港的雾钟每晚报时，一天比一天早一刻。`).join('\n')
    project({ coreOutline: long, protagonistProfile: long, worldSetting: long, goldenFinger: long, writingStyle: long, globalGuidance: long, referenceWorks: long })
    await mount()
    const textareas = [...host!.querySelectorAll<HTMLTextAreaElement>('.stage-setup textarea')]
    expect(textareas).toHaveLength(7)
    expect(textareas.filter(node => node.scrollHeight > node.clientHeight + 1).map(node => node.labels?.[0]?.textContent)).toEqual([])
  })

  it('窄窗口（1024 宽、缩放 150% 时主区约 420px）：设定细则的输入框仍占满一行，名字与状态移到上面', async () => {
    project({ worldSetting: '旧港以潮汐计时。' })
    await mount()
    host!.style.width = '420px'
    const sheet = host!.querySelector<HTMLElement>('.stage-setup-sheet')!
    const widths = [...sheet.querySelectorAll<HTMLTextAreaElement>('.stage-setup-row-input')].map(node => node.getBoundingClientRect().width)
    expect(widths).toHaveLength(6)
    expect(widths.filter(width => width < sheet.clientWidth * 0.6)).toEqual([])
  })

  it('某项设定读出的不是文本时，这一行显示为空、可以照常填写，整页不崩；视角不在选项里时留着原值', async () => {
    project({ worldSetting: 42 as never, genre: 7 as never, narrativePOV: 'second_person' as never, coreOutline: null as never })
    await mount()
    expect(sheetMarks().世界观).toBe('未填')
    expect((field(/^叙事视角$/) as HTMLSelectElement).value).toBe('second_person')
    expect(requiredLabel('类型').textContent).toBe('类型 · 必填')
    await write(sheetRow('世界观').querySelector('textarea')!, '旧港以潮汐计时。')
    expect(useProjectStore.getState().currentProject?.novelConfig.worldSetting).toBe('旧港以潮汐计时。')
    expect(sheetMarks().世界观).toBeNull()
  })

  it('伏笔沉寂提醒清空后重新输入：退格删掉 5 再输 7 得 7，不是 17；空着离开回到默认的 3 章', async () => {
    project({ narrativeThreadDormantChapterThreshold: 5 })
    await mount()
    const input = host!.querySelector<HTMLInputElement>('input[aria-label="伏笔沉寂提醒（章）"]')!
    await act(async () => input.focus())
    await userEvent.keyboard('{End}{Backspace}')
    await userEvent.keyboard('7')
    expect(input.value).toBe('7')
    await userEvent.keyboard('{Backspace}')
    await act(async () => input.blur())
    expect(input.value).toBe('3')
  })

  it('桌面宽度下篇幅分隔文字「章 · 每章」不被截断', async () => {
    project({ totalChapters: 100, wordsPerChapter: 3000 })
    await mount()
    const separator = [...host!.querySelectorAll<HTMLElement>('.stage-setup-length > span')]
      .find(node => node.textContent === '章 · 每章')
    expect(separator).toBeTruthy()
    expect(separator!.scrollWidth).toBeLessThanOrEqual(separator!.clientWidth)
  })
})

describe('设定保存后核对已有内容', () => {
  const outline = '第四日涨潮。'
  const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'setup', runId: 'fill' }
  const notices = () => [...host!.querySelectorAll<HTMLElement>('[role="status"]')]
    .filter(item => item.checkVisibility() && item.textContent?.includes('已保存的设定有变'))
  const reminder = () => notices()[0]
  const reminders = () => notices().map(card => card.textContent)
  const revise = (value = '第六日涨潮。') => write(field(/^核心大纲/) as HTMLTextAreaElement, value)
  const restoreDrafts = snapshot(useDraftStore)
  const restoreWork = snapshot(useStageStore)
  const save = vi.fn<(data: ProjectData) => Promise<{ success: boolean }>>(async () => ({ success: true }))

  function delaySave() {
    let finish!: () => void
    const pending = new Promise<{ success: boolean }>(resolve => { finish = () => resolve({ success: true }) })
    save.mockReturnValueOnce(pending)
    return finish
  }

  function reopen() {
    useProjectStore.setState(state => ({ currentProject: { ...state.currentProject!, sessionLease: 'reopened' } }))
  }

  type Core = { premise?: string; synopsis?: string }

  async function openBook(architecture: boolean | Core = true, blueprint = true, checkpoint?: Promise<void>) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const core = vi.fn<() => Promise<Core>>()
      .mockResolvedValue(typeof architecture === 'object' ? architecture : { premise: architecture ? '岛上靠潮汐计时。'.repeat(9) : '' })
    const count = vi.fn<(query: string | null | { runId: string; throughOperationId?: string | null }) => Promise<number>>()
    const cursor = vi.fn<() => Promise<string | null>>().mockResolvedValue('first')
    const source = { core, blueprint, count, cursor }
    count.mockImplementation(async query => {
      if (!source.blueprint) return 0
      if (!query) return 1
      if (typeof query === 'string') return 0
      if (query.throughOperationId === undefined) throw new Error('unknown boundary')
      return query.throughOperationId === 'first' ? 1 : 0
    })
    project({ coreOutline: outline, genre: '悬疑', targetAudience: '全龄' })
    useProjectStore.setState({ saveProject: useProjectStore.getInitialState().saveProject })
    dirtyConfigTab()
    vi.stubGlobal('aiNovelAPI', {
      on: () => vi.fn(),
      invoke: async (channel: string, _id: string, data: ProjectData) => {
        switch (channel) {
          case 'db:project-core-get': return source.core()
          case 'db:character-roster-read': return { status: 'empty', entries: [] }
          case 'db:blueprint-count': return count(_id)
          case 'db:blueprint-latest-operation': return cursor()
          case 'db:blueprint-get-all': return source.blueprint ? [{ chapterNumber: 1, title: '第四日涨潮' }] : []
          case 'generation:list':
          case 'db:draft-list-all':
          case 'db:story-secrets-get': return []
          case 'fs:read-json': await checkpoint; return { success: false }
          case 'project:save': return save(data)
          case 'db:project-core-commit-generated': return { success: true }
          default: throw new Error(channel)
        }
      },
    })
    await mount(true)
    if (!checkpoint) expect(useStageStore.getState().work?.session).toEqual(SESSION)
    return source
  }

  afterEach(async () => {
    await act(async () => { await vi.runAllTimersAsync() })
    vi.useRealTimers()
    vi.unstubAllGlobals()
    restoreWork()
    restoreDrafts()
    save.mockReset()
  })

  it('点保存后只提醒一次，旧架构与蓝图不动，重开同书后通知消失', async () => {
    await openBook()
    await revise()
    expect(reminders()).toEqual([])
    await click(byName(/^保存/))
    expect(save.mock.calls[0][0].novelConfig.coreOutline).toBe('第六日涨潮。')
    expect(useStageStore.getState().work).toMatchObject({ architecture: { premise: true }, blueprints: [{ title: '第四日涨潮' }] })
    expect(reminders()).toEqual([expect.stringContaining('已有架构和蓝图不会自动更新')])
    await act(async () => reopen())
    expect(reminders()).toEqual([])
  })

  function resumeImport(hadArchitecture = false) {
    return act(async () => useProjectStore.getState().publishSavedNovelConfig(
      { worldSetting: '岛上以潮汐计时。' }, SESSION, 'none', { runId: 'resume', hadArchitecture },
    ))
  }

  const pendingCount = { runId: 'resume', throughOperationId: 'first' }

  it('第二次保存还在核对时确认旧提醒，新蓝图仍会提醒且续导保留本次核对', async () => {
    const source = await openBook(true, false)
    await revise()
    await click(byName(/^保存/))
    expect(reminders()).toEqual([expect.stringContaining('已有架构不会自动更新')])
    source.blueprint = true
    let resolve!: (value: number) => void
    source.count.mockReturnValueOnce(new Promise<number>(finish => { resolve = finish }))
    await revise('第七日涨潮。')
    await click(byName(/^保存/))
    expect(source.count).toHaveBeenCalledTimes(2)
    expect(reminders()).toEqual([expect.stringContaining('已有架构不会自动更新')])
    await act(async () => userEvent.click(byName('知道了')!))
    expect(reminders()).toEqual([])
    await act(async () => resolve(1))
    expect(reminders()).toEqual([expect.stringContaining('已有架构和蓝图不会自动更新')])
    await resumeImport(true)
    expect(reminders()).toEqual([expect.stringContaining('已有架构和蓝图不会自动更新')])
  })

  it('旧提醒的确认回调晚于新提醒执行时，不会清掉新提醒', async () => {
    const source = await openBook(true, false)
    const observe = vi.fn<(value: ReturnType<typeof useStoryFactsReminder>) => void>()
    function ObserveReminder() {
      const notice = useStoryFactsReminder(SESSION)
      useEffect(() => { observe(notice) }, [notice])
      return null
    }
    await act(async () => root!.render(<ObserveReminder />))
    const publish = (coreOutline: string) => act(async () => {
      useProjectStore.getState().publishSavedNovelConfig({ coreOutline }, SESSION, 'none')
    })
    await publish('第六日涨潮。')
    const previous = observe.mock.lastCall![0]!
    expect(previous.blueprints).toBe(false)
    source.blueprint = true
    await publish('第七日涨潮。')
    const latest = observe.mock.lastCall![0]!
    expect(latest.blueprints).toBe(true)
    await act(async () => previous.dismiss())
    expect(observe.mock.lastCall![0]).toBe(latest)
    await act(async () => latest.dismiss())
    expect(observe.mock.lastCall![0]).toBeNull()
  })

  it.each([true, false])('续导补空不吞掉手改后尚未确认的蓝图提醒，已有架构 %s', async architecture => {
    const source = await openBook(architecture)
    await revise()
    await click(byName(/^保存/))
    const prior = reminders()
    expect(prior).toEqual([expect.stringContaining('蓝图不会自动更新')])
    await resumeImport(architecture)
    expect(reminders()).toEqual(prior)
    expect(source.count.mock.calls).toEqual([[null], [pendingCount]])
  })

  it.each(['手改前已有', '删除后新建', '无蓝图', '游标失败'] as const)('首次计数失败后续导，按实际来源核对：%s', async state => {
    const source = await openBook(false)
    source.count.mockRejectedValueOnce(new Error('count failed'))
    if (state === '删除后新建') source.cursor.mockResolvedValueOnce(null)
    if (state === '游标失败') source.cursor.mockRejectedValueOnce(new Error('cursor failed'))
    await revise()
    await click(byName(/^保存/))
    expect(reminders()).toEqual([expect.stringContaining('未能核实是否已有蓝图')])
    if (state === '无蓝图') source.blueprint = false
    await resumeImport()
    const notice = state === '手改前已有' ? '已有蓝图不会自动更新' : state === '游标失败' ? '未能核实是否已有蓝图' : ''
    expect(reminders()).toEqual(notice ? [expect.stringContaining(notice)] : [])
    expect(source.cursor).toHaveBeenCalledTimes(1)
  })

  it('删除手改时唯一旧蓝图后，续导生成的三章不继承旧提醒', async () => {
    const source = await openBook(false)
    source.cursor.mockResolvedValueOnce(null)
    await revise()
    await click(byName(/^保存/))
    expect(reminders()).toEqual([expect.stringContaining('已有蓝图不会自动更新')])
    source.count.mockImplementation(async query => query ? 0 : 3)
    await resumeImport()
    expect(reminders()).toEqual([])
    expect(source.count.mock.calls).toEqual([[null], [{ runId: 'resume', throughOperationId: null }]])
  })

  it('手改计数尚未完成时续导仍以手改时的批次为界', async () => {
    const source = await openBook(false)
    let resolve!: (value: number) => void
    source.count.mockReturnValueOnce(new Promise<number>(finish => { resolve = finish }))
    await revise()
    await click(byName(/^保存/))
    await resumeImport()
    expect(reminders()).toEqual([expect.stringContaining('已有蓝图不会自动更新')])
    await act(async () => resolve(0))
    expect(reminders()).toEqual([expect.stringContaining('已有蓝图不会自动更新')])
  })

  it.each(['已确认', '已删除', '读取失败'] as const)('续导时按当前蓝图和确认情况核实提醒：%s', async state => {
    const source = await openBook(false)
    await revise()
    await click(byName(/^保存/))
    if (state === '已确认') await act(async () => userEvent.click(byName('知道了')!))
    if (state === '已删除') source.blueprint = false
    if (state === '读取失败') source.count.mockRejectedValueOnce(new Error('read failed'))
    await resumeImport()
    expect(reminders()).toEqual(state === '读取失败' ? [expect.stringContaining('未能核实是否已有蓝图')] : [])
    expect(source.count.mock.calls).toEqual([[null], [state === '已确认' ? 'resume' : pendingCount]])
  })

  it.each(['确认', '重开'] as const)('续导核实期间%s后，迟到的蓝图计数不恢复提醒', async action => {
    const source = await openBook(false)
    await revise()
    await click(byName(/^保存/))
    let resolve!: (value: number) => void
    const pending = new Promise<number>(done => { resolve = done })
    source.count.mockReturnValueOnce(pending)
    await resumeImport()
    expect(source.count.mock.calls).toEqual([[null], [pendingCount]])
    if (action === '确认') await act(async () => userEvent.click(byName('知道了')!))
    else await act(async () => reopen())
    await act(async () => resolve(1))
    expect(reminders()).toEqual([])
  })

  it.each(['末行', '上沿反向选区'] as const)('快捷保存长大纲后%s仍可点，关闭提醒保留作者后续滚动位置', async position => {
    await openBook()
    const input = field(/^核心大纲/) as HTMLTextAreaElement
    const scroll = host!.querySelector<HTMLElement>('.stage-setup-scroll')!
    const line = '大潮将至。\n'
    await revise(line.repeat(48) + '最后一行。')
    await document.fonts.ready
    input.focus()
    const height = parseFloat(getComputedStyle(input).lineHeight)
    const row = position === '末行' ? 48 : 20
    const y = (index: number) => input.getBoundingClientRect().top + height * (index + 0.5) - input.scrollTop
    const hit = () => document.elementFromPoint(input.getBoundingClientRect().left + 12, y(row))
    if (position === '末行') {
      input.setSelectionRange(input.value.length, input.value.length)
      scroll.scrollTop += y(row) + height - scroll.getBoundingClientRect().bottom
    } else {
      input.setSelectionRange(row * line.length, (row + 5) * line.length, 'backward')
      scroll.scrollTop += y(row) - height - scroll.getBoundingClientRect().top
    }
    expect(hit()).toBe(input)
    const before = y(row)
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ...COMMAND, bubbles: true, cancelable: true })) })
    expect(reminders()).toHaveLength(1)
    expect(document.activeElement).toBe(input)
    expect(hit()).toBe(input)
    if (position === '末行') expect(Math.abs(y(row) - before)).toBeLessThan(1)
    scroll.scrollTop += height * (position === '末行' ? -5 : 5)
    const scrolled = y(row)
    await act(async () => userEvent.click(byName('知道了')!))
    expect(reminders()).toEqual([])
    expect(Math.abs(y(row) - scrolled)).toBeLessThan(1)
  })

  it.each(['核心大纲', '主角人设'])('输入框顶部仍可见时保存%s，底部当前行和直接关闭后的位置不变', async label => {
    await openBook()
    const input = field(new RegExp('^' + label)) as HTMLTextAreaElement
    const scroll = host!.querySelector<HTMLElement>('.stage-setup-scroll')!
    const line = '大潮将至。\n'
    await write(input, line.repeat(48))
    await document.fonts.ready
    input.focus()
    const height = parseFloat(getComputedStyle(input).lineHeight)
    const clip = scroll.getBoundingClientRect()
    const row = Math.floor(clip.height / height) - 2
    input.setSelectionRange(row * line.length, row * line.length)
    const y = () => input.getBoundingClientRect().top + height * (row + 0.5) - input.scrollTop
    const hit = () => document.elementFromPoint(input.getBoundingClientRect().left + 12, y())
    scroll.scrollTop += y() - clip.bottom + height
    const before = y()
    expect(input.getBoundingClientRect().top).toBeGreaterThan(clip.top)
    expect(hit()).toBe(input)
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ...COMMAND, bubbles: true, cancelable: true })) })
    expect(reminders()).toHaveLength(1)
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(row * line.length)
    expect(hit()).toBe(input)
    expect(Math.abs(y() - before)).toBeLessThan(1)
    await act(async () => userEvent.click(byName('知道了')!))
    expect(hit()).toBe(input)
    expect(Math.abs(y() - before)).toBeLessThan(1)
  })

  it('提醒不遮住核心大纲和下一步按钮，光标仍可移动到文字中间', async () => {
    await openBook()
    const input = field(/^核心大纲/) as HTMLTextAreaElement
    await revise('大潮夜提前到第四日。'.repeat(8))
    input.focus()
    const scroll = host!.querySelector<HTMLElement>('.stage-setup-scroll')!
    scroll.scrollTop += input.getBoundingClientRect().top - scroll.getBoundingClientRect().bottom + 100
    const before = input.getBoundingClientRect()
    expect(document.elementFromPoint(before.right - 78, before.top + 50)).toBe(input)
    await click(byName(/^保存/))
    const card = reminder()!
    expect(card).toBeTruthy()
    expect(document.activeElement).toBe(input)
    const box = input.getBoundingClientRect()
    expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.top)
    expect(document.elementFromPoint(box.right - 78, box.top + 50)).toBe(input)
    await act(async () => userEvent.click(input, { position: { x: box.width - 78, y: 50 } }))
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBeLessThan(input.value.length)
    const button = next().getBoundingClientRect()
    expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(button.top)
    expect(document.elementFromPoint(button.left + button.width / 2, button.top + 5)?.closest('button')).toBe(next())
    await act(async () => userEvent.click(next(), { position: { x: button.width / 2, y: 5 } }))
    expect(useEditorStore.getState().tabs.map(tab => tab.type)).toContain('world-building')
    expect(reminders()).toHaveLength(1)
  })

  it('提醒不超时，作者关闭后焦点回到作品，下一次实际更改可再次提醒', async () => {
    await openBook()
    await revise()
    await click(byName(/^保存/))
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
    expect(reminders()).toHaveLength(1)
    await act(async () => userEvent.click(byName('知道了')!))
    expect(reminders()).toEqual([])
    expect(document.activeElement).toBe(host!.querySelector('.stage-content'))
    await revise('第七日涨潮。')
    await click(byName(/^保存/))
    expect(reminders()).toHaveLength(1)
  })

  it('切换语言时按当前语言显示未核实项，窄窗不横向溢出', async () => {
    const source = await openBook(true, true)
    host!.style.width = '420px'
    source.core.mockRejectedValueOnce(new Error('read failed'))
    await revise()
    await click(byName(/^保存/))
    const card = reminder()!
    expect(card.textContent).toContain('已有蓝图不会自动更新')
    expect(card.textContent).toContain('未能核实是否已有架构')
    for (const [locale, unknown] of [['en-US', 'Could not check'], ['ja-JP', '確認できませんでした']] as const) {
      await act(async () => useLocaleStore.setState({ interfaceLocale: locale, locale: 'en-US' }))
      expect(card.textContent).toContain(unknown)
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth)
      expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(host!.querySelector('.stage-body')!.getBoundingClientRect().top)
    }
  })

  it('无设定标签的作品也显示提醒，在设置和书架上隐藏，回到同一作品仍可关闭', async () => {
    await openBook()
    await act(async () => useEditorStore.setState({ tabs: [], activeTabId: null }))
    await act(async () => useProjectStore.getState().publishSavedNovelConfig({ coreOutline: '新大纲' }, SESSION, 'none'))
    expect(reminders()).toHaveLength(1)
    await act(async () => useLayoutStore.setState({ settingsOpen: true }))
    expect(reminders()).toEqual([])
    await act(async () => useLayoutStore.setState({ settingsOpen: false }))
    await act(async () => root!.render(<><Shortcuts /><WorkRefresh library /></>))
    expect(reminders()).toEqual([])
    await act(async () => root!.render(<><Shortcuts /><WorkRefresh focus /></>))
    expect(reminders()).toHaveLength(1)
    await act(async () => userEvent.click(byName('知道了')!))
    expect(reminders()).toEqual([])
  })

  it('初次读取架构检查点未完成时保存，不漏掉已落库的架构', async () => {
    let ready!: () => void
    await openBook(true, false, new Promise<void>(resolve => { ready = resolve }))
    expect(useStageStore.getState().work).toBeNull()
    await revise()
    await click(byName(/^保存/))
    expect(useEditorStore.getState().tabs[0].dirty).toBe(false)
    await act(async () => ready())
    expect(reminders()).toEqual([expect.stringContaining('已有架构不会自动更新')])
  })

  it('首章蓝图已写入而流程进度还没刷新，快捷键保存设定仍会提醒', async () => {
    const source = await openBook(false, false)
    await revise()
    source.blueprint = true
    globalEventBus.emit('REFRESH_RESOURCE', { resources: ['blueprints'], projectSession: SESSION, projectPath: PATH })
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ...COMMAND, bubbles: true, cancelable: true })) })
    expect(useStageStore.getState().work?.blueprints).toHaveLength(0)
    expect(reminders()).toEqual([expect.stringContaining('已有蓝图不会自动更新')])
  })

  it.each([{ premise: '岛上以潮汐计时。' }, { synopsis: '第1章：岛上第一次涨潮。' }])('已有短前提或部分情节大纲 %o，未确认也提醒', async core => {
    await openBook(core, false)
    expect(Object.values(useStageStore.getState().work!.architecture).some(Boolean)).toBe(false)
    await revise()
    await click(byName(/^保存/))
    expect(reminders()).toEqual([expect.stringContaining('已有架构不会自动更新')])
  })

  it.each([
    { premise: '', oldChapter: 0, expected: '' },
    { premise: '旧前提', oldChapter: 0, expected: '架构' },
    { premise: '', oldChapter: 1, expected: '蓝图' },
    { premise: '', oldChapter: 7, expected: '蓝图' },
    { premise: '旧前提', oldChapter: 7, expected: '架构和蓝图' },
    { premise: '旧前提', oldChapter: 7, expected: '架构', failure: '收据' },
    { premise: '旧前提', oldChapter: 7, expected: '蓝图', failure: '架构' },
    { premise: '', oldChapter: 7, expected: '', failure: '收据' },
    { premise: '', oldChapter: 7, expected: '', failure: '两项' },
    { premise: '旧前提', oldChapter: 7, expected: '', failure: '提交' },
    { premise: '旧前提', oldChapter: 7, expected: '', failure: '重开' },
  ])('续导原稿补齐设定时只核对本次导入前的材料 %o', async ({ premise, oldChapter, expected, failure }) => {
    await openBook(false, false)
    await act(async () => project({}))
    const checkpoint = '1-1-cccccccc'
    const run: ImportRunSnapshot = {
      id: 'resume', rootRunId: 'resume', effectNamespace: 'import:author-manuscript:resume',
      purpose: 'author-manuscript', authorInference: true, blueprintsBeforeGlobal: true, locale: 'zh-CN',
      stage: 'global', status: 'running', completedBatches: { blueprints: [checkpoint] },
      sourceDisplay: [], resumable: true, cancelRequested: false, totalChapters: 1, completedChapters: 1,
      totalContentSize: 20, manifestChapterCount: 1, manifestContentSize: 20, manifestWordCount: 20,
      createdAt: '2026-01-01', updatedAt: '2026-01-01',
    }
    const execution = { owner: 'author', epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    const prepared = {
      runId: run.id, effectNamespace: run.effectNamespace, schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      effectKey: 'global-facts', stage: 'global', batchId: 'done', kind: 'project-global-facts', state: 'prepared',
    }
    const blueprintReads: unknown[][] = []
    const before = { ...BLANK, narrativePov: BLANK.narrativePOV, premise }
    const after = { ...before, coreOutline: outline, premise: premise || '新前提' }
    const committed = { ...prepared, state: 'committed', effectReceipt: { mode: 'fill-empty', core: after, suggestions: [] } }
    let saved = false
    let finishRead!: () => void
    vi.stubGlobal('aiNovelAPI', {
      invoke: async (channel: string, id: string, stage: string) => {
        switch (channel) {
          case 'db:import-run-get': return run
          case 'db:import-run-start-resume': return { success: true, start: { run, execution } }
          case 'db:import-run-renew-execution': return { success: true, execution }
          case 'db:story-secrets-get':
          case 'db:import-run-list-chapters': return []
          case 'db:blueprint-count':
            blueprintReads.push([channel, id, stage])
            if (failure === '收据' || failure === '两项') throw new Error('读收据失败')
            return oldChapter ? 1 : 0
          case 'db:blueprint-get-all':
            blueprintReads.push([channel])
            return [{ chapterNumber: 1 }]
          case 'db:import-run-list-effect-receipts':
            blueprintReads.push([channel])
            return []
          case 'db:import-run-effect-receipt-get':
            return saved ? committed : prepared
          case 'db:import-run-effect-receipt-commit':
            if (failure === '提交') throw new Error('提交失败')
            saved = true
            return { success: true, result: { receipt: committed, run, cancelApplied: false } }
          case 'db:import-run-advance-stage': return { success: true, run: { ...run, stage: 'refresh' } }
          case 'db:project-core-get':
            if (saved) return after
            if (failure === '架构' || failure === '两项') throw new Error('读架构失败')
            if (failure === '重开') return new Promise(resolve => { finishRead = () => resolve(before) })
            return before
          default: throw new Error(channel)
        }
      },
    })
    const workflow = createImportWorkflow({ run, projectPath: PATH, projectSession: SESSION, executionOwner: execution.owner, authorChapterNumbers: [1] })
    const step = workflow.steps.find(item => item.name.key === 'import.global')!
    await act(async () => {
      const result = step.executor({ id: run.id, name: step.name, status: 'running', logs: [] }, {
        runId: run.id, projectPath: PATH, projectSession: SESSION, writingLanguage: 'zh-CN', uiLocale: 'zh-CN',
        interfaceLocale: currentInterfaceLocale(), data: {}, cancelled: false,
      }, { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })
      if (failure === '提交') await expect(result).rejects.toThrow('提交失败')
      else await result
    })
    expect(useProjectStore.getState().currentProject?.novelConfig.coreOutline).toBe(failure === '提交' ? '' : outline)
    expect(blueprintReads).toEqual(saved ? [['db:blueprint-count', run.id, PATH]] : [])
    if (failure === '重开') {
      await act(async () => reopen())
      await act(async () => finishRead())
    }
    const unknown = failure === '架构' ? '架构' : failure === '收据' ? '蓝图' : failure === '两项' ? '架构和蓝图' : ''
    if (unknown) {
      expect(reminders()).toEqual([expect.stringContaining(`未能核实是否已有${unknown}`)])
      expect(reminder()!.textContent).not.toMatch(/没有|不存在/)
      if (!expected) expect(reminder()!.textContent).not.toContain('不会自动更新')
    }
    if (!unknown || expected) expect(reminders()).toEqual(expected ? [expect.stringContaining(`已有${expected}不会自动更新`)] : [])
  })

  it.each(['none', 'current', 'unsaved-edits'] as const)('采纳或复制时只提醒实际写入的核心设定，保留策略 %s', async keep => {
    await openBook(false, true)
    await revise()
    const publish = (fields: Partial<NovelConfig>) => act(async () => useProjectStore.getState().publishSavedNovelConfig(fields, SESSION, keep))
    await publish({ writingStyle: '白描' })
    expect(reminders()).toEqual([])
    await publish({ coreOutline: '第三日涨潮。' })
    expect(useProjectStore.getState().currentProject?.novelConfig.coreOutline).toBe(keep === 'none' ? '第三日涨潮。' : '第六日涨潮。')
    expect(reminders()).toEqual([expect.stringContaining('已有蓝图不会自动更新')])
  })

  it('检查读取失败不影响本次保存和下次提醒，较早保存的迟到读取不覆盖最新结果', async () => {
    const source = await openBook(true, false)
    source.core.mockRejectedValueOnce(new Error('read failed'))
    await revise()
    await click(byName(/^保存/))
    expect(useEditorStore.getState().tabs[0].dirty).toBe(false)
    expect(reminders()).toEqual([expect.stringContaining('未能核实是否已有架构')])
    expect(reminder()!.textContent).not.toMatch(/没有|不存在|不会自动更新/)
    let finish!: () => void
    source.core.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ premise: '大潮。' }) }))
    await revise('第七日涨潮。')
    await click(byName(/^保存/))
    expect(useEditorStore.getState().tabs[0].dirty).toBe(false)
    source.core.mockResolvedValue({})
    source.blueprint = true
    await revise('第八日涨潮。')
    await click(byName(/^保存/))
    await act(async () => finish())
    expect(reminders()).toEqual([expect.stringContaining('已有蓝图不会自动更新')])
  })

  it.each(['重开同书', '切到另一部作品'])('保存已返回后%s，迟到的材料检查不会提示', async change => {
    const source = await openBook(true, false)
    let finish!: () => void
    source.core.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ premise: '大潮。' }) }))
    await revise()
    await click(byName(/^保存/))
    await act(async () => {
      if (change === '重开同书') return reopen()
      const other = { projectId: 'harbor', leaseId: 'lease-2', projectPath: 'C:\\novels\\harbor' }
      setActiveProjectSessionContext(other)
      useProjectStore.setState(state => ({
        currentProject: { ...state.currentProject!, id: other.projectId, path: other.projectPath, sessionLease: other.leaseId },
      }))
    })
    await act(async () => finish())
    expect(reminders()).toEqual([])
  })

  it('下一步保存世界观后，转到架构仍能看到提醒，无蓝图不提蓝图', async () => {
    await openBook(true, false)
    await write(sheetRow('世界观').querySelector('textarea')!, '岛上以月相计时。')
    await click(next())
    expect(useEditorStore.getState().tabs.map(tab => tab.type)).toContain('world-building')
    await act(async () => root!.render(<><Shortcuts /><WorkRefresh /></>))
    expect(reminders()).toEqual([expect.stringContaining('已有架构不会自动更新')])
  })

  it('Ctrl S 在途改回原文，仍提示核对已保存的那次更改，并保留新输入', async () => {
    await openBook(false, true)
    const finish = delaySave()
    await revise()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ...COMMAND, bubbles: true, cancelable: true })) })
    await revise(outline)
    expect(reminders()).toEqual([])
    await act(async () => finish())
    expect(useEditorStore.getState().tabs[0].dirty).toBe(true)
    expect(useProjectStore.getState().currentProject?.novelConfig.coreOutline).toBe(outline)
    expect(reminders()).toEqual([expect.stringContaining('已有蓝图不会自动更新')])
  })

  it('改回大纲只存文风、保存失败均不提醒，重试成功才提醒', async () => {
    await openBook()
    await revise()
    await revise(outline)
    await write(sheetRow('文风').querySelector('textarea')!, '白描')
    await click(byName(/^保存/))
    expect(reminders()).toEqual([])
    await revise()
    save.mockResolvedValueOnce({ success: false })
    await click(byName(/^保存/))
    expect(alertText()).toContain(SAVE_FAILED)
    expect(reminders()).toEqual([])
    await click(byName(/^保存/))
    expect(reminders()).toHaveLength(1)
  })

  it('保存期间重开同书，旧会话的回执不提示', async () => {
    await openBook()
    const finish = delaySave()
    await revise()
    await click(next())
    await act(async () => {
      reopen()
      finish()
    })
    expect(reminders()).toEqual([])
    expect(useEditorStore.getState().tabs.map(tab => tab.type)).toEqual(['config'])
  })

  it('还没有架构或蓝图时不提醒', async () => {
    await openBook(false, false)
    await revise()
    await click(byName(/^保存/))
    expect(useEditorStore.getState().tabs[0].dirty).toBe(false)
    expect(reminders()).toEqual([])
  })

  it('AI 直接写入时只看落库字段，未保存的大纲继续标脏', async () => {
    await openBook()
    await revise()
    const generate = (fields: Partial<NovelConfig>) => act(async () => {
      const state = useProjectStore.getState()
      await state.commitGeneratedNovelConfig(fields, state.currentProject!.novelConfig, SESSION, handle)
    })
    await generate({ writingStyle: '白描' })
    expect(reminders()).toEqual([])
    await generate({ protagonistProfile: '洪水中长大的船夫。', goldenFinger: '能令潮汐逆转。' })
    expect(useEditorStore.getState().tabs[0].dirty).toBe(true)
    expect(reminders()).toHaveLength(1)
  })

  it('AI 提交期间作者改回原文，AI 实际写回的也是原文，不误报', async () => {
    await openBook()
    await revise()
    const state = useProjectStore.getState()
    await act(async () => {
      const saving = state.commitGeneratedNovelConfig({ coreOutline: outline }, state.currentProject!.novelConfig, SESSION, handle)
      state.updateNovelConfig({ coreOutline: outline }, SESSION)
      await expect(saving).rejects.toThrow('GENERATION_SAVED_WITH_NEWER_AUTHOR_DRAFT')
    })
    expect(reminders()).toEqual([])
  })

  it('AI 只写文风时作者改回大纲，保存后没有未保存标记，再改文风不提醒核对', async () => {
    await openBook()
    await revise()
    const state = useProjectStore.getState()
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const saving = state.commitGeneratedNovelConfig({ writingStyle: '白描' }, state.currentProject!.novelConfig, SESSION, handle, () => pending)
    await revise(outline)
    expect(useEditorStore.getState().tabs[0].dirty).toBe(false)
    await act(async () => {
      finish()
      await expect(saving).rejects.toThrow('GENERATION_SAVED_WITH_NEWER_AUTHOR_DRAFT')
    })
    expect(useProjectStore.getState().currentProject?.novelConfig).toMatchObject({ coreOutline: outline, writingStyle: '白描' })
    expect.soft(useEditorStore.getState().tabs[0].dirty).toBe(false)
    expect(reminders()).toEqual([])
    await write(sheetRow('文风').querySelector('textarea')!, '简练')
    await click(byName(/^保存/))
    expect(save.mock.calls[0][0].novelConfig).toMatchObject({ coreOutline: outline, writingStyle: '简练' })
    expect(reminders()).toEqual([])
  })
})

describe('设定页的保存跨切标签', () => {
  it('Ctrl S 的保存还没返回时切到别的标签再切回：下一步仍不可点，再按 Ctrl S 也不重发，保存只发 1 次', async () => {
    let finishSave: (saved: boolean) => void = () => {}
    project({ coreOutline: '雾钟提前一刻响起。', genre: '悬疑', targetAudience: '全龄' })
    dirtyConfigTab()
    useProjectStore.setState({ saveProject: vi.fn(() => new Promise<boolean>(resolve => { finishSave = resolve })) } as never)
    await mount()
    const ctrlS = () => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ...COMMAND, bubbles: true, cancelable: true })) })
    await ctrlS()
    await act(async () => root!.render(<Shortcuts />))
    await act(async () => root!.render(<><Shortcuts /><StageSetup projectKey={PATH} /></>))
    expect(next().disabled).toBe(true)
    await click(next())
    await ctrlS()
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(1)
    await act(async () => {
      useEditorStore.setState(state => ({ tabs: state.tabs.map(tab => ({ ...tab, dirty: false })) }))
      finishSave(true)
    })
    expect(next().disabled).toBe(false)
  })
})
