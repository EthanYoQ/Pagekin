import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoreApi } from 'zustand'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { ModelProfile, ProjectData } from '../../../../shared/ipc-channels'
import type { ProjectOverview } from '../../../../shared/project-overview'
import { defaultRouteBMotifSvg, type BookCoverView } from '../../../../shared/book-cover'
import { coverSvgToDataUrl } from '../../../../shared/safe-cover-svg'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLayoutStore } from '../../../../stores/layout-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import StageLibrary from '../StageLibrary'
import StageSetup from '../../setup/StageSetup'
import { clearBookCoverCache } from '../use-book-covers'
import { resizeViewport } from '../../../ui/__tests__/viewport'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Api = { invoke: (channel: string, ...args: unknown[]) => Promise<unknown>; on: () => () => void }
const win = window as unknown as { aiNovelAPI?: Api }

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}
const restores = [
  snapshot(useLayoutStore),
  snapshot(useProjectStore),
  snapshot(useLLMStore),
  snapshot(useStageStore),
  snapshot(useDraftStore),
  snapshot(useEditorStore),
  snapshot(useLocaleStore),
]

const BOOK_ONE = { name: '塞北残阳', path: 'C:\\novels\\saibei', updatedAt: '2026-12-27T10:00:00.000Z', previewCapabilityId: 'cap-saibei' }
const BOOK_TWO = { name: '雾钟旅馆', path: 'C:\\novels\\wuzhong', updatedAt: '2026-12-26T09:00:00.000Z', previewCapabilityId: 'cap-wuzhong' }
const BOOK_THREE = { name: '灰玻璃轨道', path: 'C:\\novels\\orbit', updatedAt: '2026-12-25T09:00:00.000Z', previewCapabilityId: 'cap-orbit' }

const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const ROUTE_A_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400" width="100%" height="100%"><rect width="300" height="400" fill="#101828"/><circle cx="150" cy="180" r="64" fill="#60a5fa"/></svg>'

const ROUTE_B_VIEW: BookCoverView = {
  config: {
    version: 1,
    kind: 'route-b',
    tone: 'umber',
    layout: 'thread-bound',
    sealText: '雁门卷',
    tagline: '孤骑立断崖',
    motifSvg: defaultRouteBMotifSvg('thread-bound'),
  },
}

const IMAGE_VIEW: BookCoverView = {
  config: {
    version: 1,
    kind: 'image',
    fileName: 'cover.png',
    sha256: 'a'.repeat(64),
    byteSize: 68,
    showTitleOverlay: true,
  },
  imageDataUrl: TINY_PNG_DATA_URL,
}

const ROUTE_A_VIEW: BookCoverView = {
  config: {
    version: 1,
    kind: 'route-a',
    svg: ROUTE_A_SVG,
    modelId: 'cloud-pro',
  },
  svgDataUrl: coverSvgToDataUrl(ROUTE_A_SVG),
}

const READY: ProjectOverview = {
  state: 'ready', projectId: 'saibei', revision: 'r1', name: '塞北残阳', totalWords: 8000, characters: 4, finalizedChapters: 2,
  setupReady: true, plannedChapters: 20,
  stages: [
    { id: 'configuration', status: 'completed', count: 9 },
    { id: 'architecture', status: 'completed', count: 4 },
    { id: 'blueprint', status: 'in-progress', count: 6 },
    { id: 'drafting', status: 'in-progress', count: 2 },
    { id: 'review', status: 'not-started', count: 0 },
    { id: 'finalization', status: 'in-progress', count: 2 },
  ],
}

const MODELS: ModelProfile[] = [
  { id: 'fast-model', name: '快捷模型', provider: 'openai', protocol: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: 'k', modelName: 'flash-1', maxTokens: 4096, temperature: 0.7, purposes: ['generation'] },
  { id: 'cloud-pro', name: '旗舰插画模型', provider: 'openai', protocol: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: 'k', modelName: 'pro-2', maxTokens: 8192, temperature: 0.7, purposes: ['generation'] },
]

let root: Root | undefined
let host: HTMLDivElement | undefined
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>

function openCurrentBook() {
  const project = {
    id: 'saibei',
    sessionLease: 'lease-1',
    name: BOOK_ONE.name,
    path: BOOK_ONE.path,
    novelConfig: {
      genre: '武侠',
      subGenre: '传统武侠',
      targetAudience: '成年读者',
      totalChapters: 20,
      wordsPerChapter: 3000,
      plotStructure: 'three_act',
      narrativePOV: 'third_limited',
      coreOutline: '孤骑立于雁门关外。',
      worldSetting: '',
      goldenFinger: '',
      protagonistProfile: '',
      globalGuidance: '',
    },
  } as unknown as ProjectData
  setActiveProjectSessionContext({ projectId: 'saibei', leaseId: 'lease-1', projectPath: BOOK_ONE.path })
  useProjectStore.setState({ currentProject: project })
}

async function mountLibrary() {
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 1440px; height: 900px;'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<div className="stage-library"><StageLibrary /></div>))
}

async function mountSetup() {
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 1440px; height: 900px;'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<StageSetup projectKey={BOOK_ONE.path} />))
}

const findButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')]
  .find(candidate => (candidate.getAttribute('aria-label') ?? candidate.textContent?.trim()) === label)

async function click(element: HTMLElement | undefined) {
  expect(element, '目标按钮应存在').toBeTruthy()
  await act(async () => element!.click())
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(async () => {
  clearBookCoverCache()
  await resizeViewport(1440, 900)
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'project:overview-current') return READY
    if (channel === 'project:peek-overview') return READY
    if (channel === 'update:get-state') return { status: 'disabled', currentVersion: '1.5.6', isReminderDeferred: false }
    if (channel === 'book-cover:read-current') return { success: true, cover: ROUTE_B_VIEW }
    if (channel === 'book-cover:read-preview') {
      if (args[0] === 'cap-wuzhong') return { success: true, cover: IMAGE_VIEW }
      if (args[0] === 'cap-orbit') return { success: true, cover: ROUTE_A_VIEW }
      return { success: true, cover: { config: { version: 1, kind: 'default' } } }
    }
    if (channel === 'book-cover:save') {
      const input = args[0] as Record<string, unknown>
      if (input.kind === 'route-b') {
        return { success: true, cover: { config: { version: 1, ...input } } }
      }
      return { success: true, cover: ROUTE_B_VIEW }
    }
    if (channel === 'book-cover:reset') {
      return { success: true, cover: { config: { version: 1, kind: 'default' } } }
    }
    if (channel === 'book-cover:generate-ai') {
      const req = args[0] as { route: string; modelId?: string }
      if (req.route === 'route-a') {
        return { success: false, failure: { code: 'BOOK_COVER_AI_SVG_INVALID' } }
      }
      return {
        success: true,
        route: 'route-b',
        draft: {
          version: 1,
          kind: 'route-b',
          tone: 'sage',
          layout: 'modern-obi',
          sealText: '关山志',
          tagline: '风起雁门关外',
          motifSvg: defaultRouteBMotifSvg('modern-obi'),
        },
        modelId: 'fast-model',
      }
    }
    return undefined
  })
  win.aiNovelAPI = { invoke, on: () => () => undefined }
  useLayoutStore.setState({ sidebarView: 'home' })
  useStageStore.setState({ work: null, spineFacts: null })
  useLLMStore.setState({ loaded: true, models: MODELS, defaultModelId: 'fast-model', stageModelIds: {} })
  useProjectStore.setState({
    currentProject: null,
    recentProjects: [BOOK_ONE, BOOK_TWO, BOOK_THREE],
    recentProjectsLoaded: true,
    legacyImportBusy: false,
    legacyImportNotice: '',
    openProject: vi.fn(async () => true),
    removeRecentProject: vi.fn(async () => true),
    deleteProject: vi.fn(async () => true),
  } as never)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  delete win.aiNovelAPI
  setActiveProjectSessionContext(null)
  clearBookCoverCache()
  for (const restore of restores) restore()
})

describe('作品封面与三模式弹窗', () => {
  it('分别显示相邻目录的封面，只标记已打开的作品', async () => {
    openCurrentBook()
    const other = { ...BOOK_TWO, path: BOOK_ONE.path + '\u3000' }
    useProjectStore.setState({ recentProjects: [other, BOOK_ONE] })
    await mountLibrary()

    await vi.waitFor(() => {
      const [closed, current] = host!.querySelectorAll('.stage-book')
      expect(closed.querySelector('.stage-book-name')?.textContent).toBe(other.name)
      expect(closed.querySelector('.stage-book-cover--image img')).toBeTruthy()
      expect(closed.querySelector('.stage-book-meta')?.textContent).not.toContain('当前作品')
      expect(current.querySelector('.stage-book-name')?.textContent).toBe(BOOK_ONE.name)
      expect(current.querySelector('.stage-book-cover--route-b')).toBeTruthy()
      expect(current.querySelector('.stage-book-meta')?.textContent).toContain('当前作品')
    })
  })

  it('书架同时渲染当前作品纸墨简封与已关闭作品的图片/插画封面，并支持从概览打开编辑弹窗保存', async () => {
    openCurrentBook()
    await mountLibrary()

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-book-cover--route-b')).toBeTruthy()
      expect(host!.querySelector('.stage-book-cover--image img')).toBeTruthy()
      expect(host!.querySelector('.stage-book-cover--route-a img')).toBeTruthy()
    })

    const routeBMotif = host!.querySelector('.stage-book-cover--route-b .stage-rb-motif')
    expect(routeBMotif?.tagName).toBe('SPAN')
    expect(host!.querySelector('.stage-book-cover--route-b div')).toBeNull()

    expect(host!.querySelector('.stage-book-image-title')?.textContent).toBe('雾钟旅馆')
    await click(findButton('设置封面…'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
    expect(dialog?.textContent).toContain('设置《塞北残阳》封面')

    await click([...dialog!.querySelectorAll<HTMLLabelElement>('.stage-cover-layout-card')].find(el => el.textContent?.includes('现代腰封')))
    const sealInput = dialog!.querySelector<HTMLInputElement>('input[maxlength="6"]')!
    await setInputValue(sealInput, '边塞卷')
    expect(dialog!.querySelector('.stage-rb-seal-inline')?.textContent).toBe('边塞卷')

    await click(findButton('保存封面'))
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'book-cover:save',
        expect.objectContaining({ kind: 'route-b', layout: 'modern-obi', sealText: '边塞卷' }),
        expect.objectContaining({ projectId: 'saibei' }),
      )
    })
  })

  it('AI 插画页展示标准模型选择器，失败时提供一键改用纸墨，并支持下划线页签切换，设定页不再重复提供封面入口', async () => {
    openCurrentBook()
    await mountSetup()
    expect(findButton('作品封面…')).toBeUndefined()
    await act(async () => root?.unmount())
    host?.remove()
    root = undefined
    host = undefined

    await mountLibrary()
    await vi.waitFor(() => expect(findButton('设置封面…')).toBeTruthy())
    await click(findButton('设置封面…'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).toBeTruthy()

    await click(findButton('AI 插画'))
    const aiTab = findButton('AI 插画')!
    const aiPanel = dialog.querySelector<HTMLElement>('[role="tabpanel"]')!
    expect(aiTab.id).toBeTruthy()
    expect(aiTab.getAttribute('aria-controls')).toBe(aiPanel.id)
    expect(aiPanel.getAttribute('aria-labelledby')).toBe(aiTab.id)
    const modelSelect = dialog.querySelector<HTMLSelectElement>('select')!
    expect(modelSelect.classList.contains('pi-input')).toBe(true)
    expect([...modelSelect.options].map(option => option.value)).toEqual(['fast-model', 'cloud-pro'])

    await act(async () => {
      modelSelect.value = 'cloud-pro'
      modelSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await click(findButton('AI 生成插画封面'))

    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="alert"] .pi-notice[data-tone="danger"]')?.textContent).toContain('插画封面未生成成功')
    })

    const fallbackBtn = [...dialog.querySelectorAll<HTMLButtonElement>('[role="alert"] button')][0]
    await click(fallbackBtn)
    expect(dialog.querySelector('.stage-cover-tones')).toBeTruthy()
  })

  it('AI 生成期间禁用冲突控件并允许取消关闭，且多本书的内联纹章 ID 彼此隔离', async () => {
    const motifWithClip = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none"><defs><clipPath id="sharedClip"><circle cx="60" cy="60" r="40"/></clipPath></defs><g clip-path="url(#sharedClip)"><circle cx="60" cy="60" r="30" stroke="currentColor" stroke-width="2"/></g></svg>'
    const routeBWithClip: BookCoverView = {
      config: {
        version: 1,
        kind: 'route-b',
        tone: 'navy',
        layout: 'framed-emblem',
        sealText: '一卷',
        tagline: '山海长明',
        motifSvg: motifWithClip,
      },
    }
    let resolveGenerate!: (value: unknown) => void
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'project:overview-current' || channel === 'project:peek-overview') return READY
      if (channel === 'update:get-state') return { status: 'disabled', currentVersion: '1.5.6', isReminderDeferred: false }
      if (channel === 'book-cover:read-current') return { success: true, cover: routeBWithClip }
      if (channel === 'book-cover:read-preview') {
        if (args[0] === 'cap-wuzhong') return { success: true, cover: routeBWithClip }
        return { success: false, failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' } }
      }
      if (channel === 'book-cover:generate-ai') {
        return new Promise(resolve => { resolveGenerate = resolve })
      }
      return undefined
    })

    openCurrentBook()
    await mountLibrary()

    await vi.waitFor(() => {
      expect(host!.querySelectorAll('.stage-rb-motif clipPath').length).toBe(2)
    })
    const clipIds = [...host!.querySelectorAll('.stage-rb-motif clipPath')].map(node => node.id)
    expect(clipIds[0]).not.toBe('sharedClip')
    expect(clipIds[0]).not.toBe(clipIds[1])

    await click(findButton('设置封面…'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const generateBtn = findButton('AI 生成装帧方案')!
    await click(generateBtn)

    const sealInput = dialog.querySelector<HTMLInputElement>('input[maxlength="6"]')!
    expect(sealInput.disabled).toBe(true)
    expect(generateBtn.getAttribute('aria-busy')).toBe('true')
    const cancelBtn = findButton('取消')!
    expect(cancelBtn.disabled).toBe(false)

    await click(cancelBtn)
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => {
      resolveGenerate({
        success: true,
        route: 'route-b',
        draft: { version: 1, kind: 'route-b', tone: 'sage', layout: 'modern-obi', sealText: '晚到', tagline: '', motifSvg: defaultRouteBMotifSvg('modern-obi') },
        modelId: 'fast-model',
      })
    })
  })

  it('打开弹窗时初始封面仍在加载，全部编辑控件与保存均保持禁用，加载完成后自动回填草稿', async () => {
    let resolveRead!: (value: unknown) => void
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'project:overview-current' || channel === 'project:peek-overview') return READY
      if (channel === 'update:get-state') return { status: 'disabled', currentVersion: '1.5.6', isReminderDeferred: false }
      if (channel === 'book-cover:read-preview') return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      if (channel === 'book-cover:read-current') {
        return new Promise(resolve => { resolveRead = resolve })
      }
      return undefined
    })

    openCurrentBook()
    await mountLibrary()
    await vi.waitFor(() => expect(findButton('设置封面…')).toBeTruthy())

    await click(findButton('设置封面…'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(findButton('保存封面')?.disabled).toBe(true)
    expect(findButton('纸墨')?.disabled).toBe(true)
    expect(findButton('上传图片')?.disabled).toBe(true)
    expect(findButton('AI 插画')?.disabled).toBe(true)
    expect(findButton('AI 生成装帧方案')?.disabled).toBe(true)
    const toneRadios = [...dialog.querySelectorAll<HTMLButtonElement>('.stage-cover-tone-btn')]
    const layoutRadios = [...dialog.querySelectorAll<HTMLInputElement>('.stage-cover-layout-card input[type="radio"]')]
    const sealInput = dialog.querySelector<HTMLInputElement>('input[maxlength="6"]')!
    const taglineInput = dialog.querySelector<HTMLInputElement>('input[maxlength="12"]')!
    expect(toneRadios.every(button => button.disabled)).toBe(true)
    expect(layoutRadios.every(input => input.disabled)).toBe(true)
    expect(sealInput.disabled).toBe(true)
    expect(taglineInput.disabled).toBe(true)

    await act(async () => {
      toneRadios[0]?.click()
      layoutRadios[1]?.click()
    })

    await act(async () => {
      resolveRead({ success: true, cover: ROUTE_A_VIEW })
    })

    await vi.waitFor(() => {
      expect(findButton('保存封面')?.disabled).toBe(false)
      expect(findButton('AI 插画')?.disabled).toBe(false)
      expect(dialog.querySelector('.stage-cover-preview-surface.stage-book-cover--route-a img')).toBeTruthy()
      const modelSelect = dialog.querySelector<HTMLSelectElement>('select')
      expect(modelSelect?.value).toBe('cloud-pro')
    })
  })

  it('封面读取失败时不复用旧会话缓存，禁用编辑与保存，并支持重试读取恢复原封面', async () => {
    let readCall = 0
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'project:overview-current' || channel === 'project:peek-overview') return READY
      if (channel === 'update:get-state') return { status: 'disabled', currentVersion: '1.5.6', isReminderDeferred: false }
      if (channel === 'book-cover:read-preview') return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      if (channel === 'book-cover:read-current') {
        readCall += 1
        if (readCall === 1) return { success: true, cover: ROUTE_A_VIEW }
        if (readCall === 2) return { success: false, failure: { code: 'BOOK_COVER_READ_FAILED' } }
        return { success: true, cover: ROUTE_B_VIEW }
      }
      if (channel === 'book-cover:reset') {
        return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      }
      return undefined
    })

    openCurrentBook()
    await mountLibrary()
    await vi.waitFor(() => expect(readCall).toBe(1))

    await act(async () => {
      const previous = useProjectStore.getState().currentProject!
      setActiveProjectSessionContext({ projectId: 'saibei', leaseId: 'lease-2', projectPath: BOOK_ONE.path })
      useProjectStore.setState({
        currentProject: {
          ...previous,
          sessionLease: 'lease-2',
        } as unknown as ProjectData,
      })
    })
    await vi.waitFor(() => expect(readCall).toBe(2))
    await vi.waitFor(() => expect(findButton('设置封面…')).toBeTruthy())

    await click(findButton('设置封面…'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.querySelector('.stage-cover-preview-surface.stage-book-cover--route-a')).toBeNull()
    expect(dialog.querySelector('[role="alert"] .pi-notice[data-tone="danger"]')?.textContent).toContain('无法读取已保存的封面')
    expect(findButton('保存封面')?.disabled).toBe(true)
    expect(findButton('AI 生成装帧方案')?.disabled).toBe(true)
    expect(dialog.querySelector<HTMLInputElement>('input[maxlength="6"]')?.disabled).toBe(true)
    expect(findButton('恢复默认书封')?.disabled).toBe(false)

    await click(findButton('重试读取'))
    await vi.waitFor(() => {
      expect(readCall).toBe(3)
      expect(findButton('保存封面')?.disabled).toBe(false)
      expect(dialog.querySelector('[role="alert"] .pi-notice[data-tone="danger"]')).toBeNull()
      expect(dialog.querySelector<HTMLInputElement>('input[maxlength="6"]')?.value).toBe('雁门卷')
    })
  })

  it('预览封面读取尚未返回时卸载并重新挂载书架，重挂后仍能收到已保存封面', async () => {
    let resolveWuzhongPreview!: (value: unknown) => void
    let wuzhongPreviewCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'project:overview-current' || channel === 'project:peek-overview') return READY
      if (channel === 'update:get-state') return { status: 'disabled', currentVersion: '1.5.6', isReminderDeferred: false }
      if (channel === 'book-cover:read-current') return { success: true, cover: ROUTE_B_VIEW }
      if (channel === 'book-cover:read-preview') {
        if (args[0] === 'cap-wuzhong') {
          wuzhongPreviewCalls += 1
          return new Promise(resolve => { resolveWuzhongPreview = resolve })
        }
        if (args[0] === 'cap-orbit') return { success: true, cover: ROUTE_A_VIEW }
        return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      }
      return undefined
    })

    openCurrentBook()
    await mountLibrary()
    expect(wuzhongPreviewCalls).toBe(1)

    await act(async () => root?.unmount())
    host?.remove()
    root = undefined
    host = undefined

    await mountLibrary()
    expect(wuzhongPreviewCalls).toBe(1)
    expect(host!.querySelector('.stage-book-cover--image img')).toBeNull()

    await act(async () => {
      resolveWuzhongPreview({ success: true, cover: IMAGE_VIEW })
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-book-cover--image img')).toBeTruthy()
      expect(host!.querySelector('.stage-book-image-title')?.textContent).toBe('雾钟旅馆')
    })
  })

  it('从框景纹章切到只有书名再选非默认色板时切回线装默认纹章，但自定义纹章会被保留', async () => {
    const customMotif = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><polygon points="60,12 108,104 12,104" stroke="currentColor" stroke-width="2" fill="none"/></svg>'
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'project:overview-current' || channel === 'project:peek-overview') return READY
      if (channel === 'update:get-state') return { status: 'disabled', currentVersion: '1.5.6', isReminderDeferred: false }
      if (channel === 'book-cover:read-current') return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      if (channel === 'book-cover:read-preview') return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      if (channel === 'book-cover:save') return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      return undefined
    })

    openCurrentBook()
    await mountLibrary()
    await click(findButton('设置封面…'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const layoutCard = (label: string) => [...dialog.querySelectorAll<HTMLLabelElement>('.stage-cover-layout-card')].find(el => el.textContent?.includes(label))!
    const pickNonDefaultTone = () => [...dialog.querySelectorAll<HTMLButtonElement>('.stage-cover-tone-btn')].find(btn => btn.getAttribute('aria-checked') !== 'true')!

    await click(layoutCard('框景纹章'))
    await click(layoutCard('只有书名'))
    await click(pickNonDefaultTone())
    await click(findButton('保存封面'))

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'book-cover:save',
        expect.objectContaining({
          kind: 'route-b',
          layout: 'thread-bound',
          motifSvg: defaultRouteBMotifSvg('thread-bound'),
        }),
        expect.objectContaining({ projectId: 'saibei' }),
      )
    })

    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'project:overview-current' || channel === 'project:peek-overview') return READY
      if (channel === 'update:get-state') return { status: 'disabled', currentVersion: '1.5.6', isReminderDeferred: false }
      if (channel === 'book-cover:read-current') {
        return {
          success: true,
          cover: {
            config: {
              version: 1,
              kind: 'route-b',
              tone: 'navy',
              layout: 'framed-emblem',
              sealText: '定制',
              tagline: '',
              motifSvg: customMotif,
            },
          },
        }
      }
      if (channel === 'book-cover:read-preview') return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      if (channel === 'book-cover:save') return { success: true, cover: { config: { version: 1, kind: 'default' } } }
      return undefined
    })

    await act(async () => root?.unmount())
    host?.remove()
    root = undefined
    host = undefined
    clearBookCoverCache()
    await mountLibrary()
    await click(findButton('设置封面…'))
    const dialog2 = document.querySelector<HTMLElement>('[role="dialog"]')!
    const layoutCard2 = (label: string) => [...dialog2.querySelectorAll<HTMLLabelElement>('.stage-cover-layout-card')].find(el => el.textContent?.includes(label))!
    const nonDefaultTone2 = [...dialog2.querySelectorAll<HTMLButtonElement>('.stage-cover-tone-btn')].find(btn => btn.getAttribute('aria-checked') !== 'true')!

    await click(layoutCard2('只有书名'))
    await click(nonDefaultTone2)
    await click(findButton('保存封面'))

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'book-cover:save',
        expect.objectContaining({
          kind: 'route-b',
          layout: 'thread-bound',
          motifSvg: customMotif,
        }),
        expect.objectContaining({ projectId: 'saibei' }),
      )
    })
  })
})
