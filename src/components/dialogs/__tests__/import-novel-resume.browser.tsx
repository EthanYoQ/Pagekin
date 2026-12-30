import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import '../../../index.css'
import ImportNovelDialog from '../ImportNovelDialog'
import RunSheet from '../../stage/run/RunSheet'
import { useLocaleStore } from '../../../stores/locale-store'
import { useLayoutStore } from '../../../stores/layout-store'
import { useEditorStore } from '../../../stores/editor-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type WorkflowDefinition, type WorkflowRun } from '../../../stores/workflow-store'
import { useDraftStore } from '../../../stores/draft-store'
import { useThemeStore } from '../../../stores/theme-store'
import { composite, contrast } from '../../ui/__tests__/color-contrast'
import type { ImportRunPreparationResult, ImportRunSnapshot } from '../../../shared/import-run'
import type { AuthorImportAction, AuthorManuscriptImportPreview } from '../../../shared/author-manuscript-import'
import { estimateStyleAnalysisTokens } from '../../../shared/style-sample-selection'

const formatKTokens = (tokens: number) => `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
let invoke: ReturnType<typeof vi.fn>
let startWorkflow: ReturnType<typeof vi.fn>
let preparation: ImportRunPreparationResult
let authorPreview: AuthorManuscriptImportPreview
let prepareErrorCode = ''
let durableAuthorChapters: Record<string, number[]>

function durableAuthorChapterPage(args: unknown[]) {
  const runId = String(args[0])
  const afterChapterNumber = Number(args[1])
  const limit = Number(args[2])
  return (durableAuthorChapters[runId] ?? [])
    .filter(number => number > afterChapterNumber)
    .slice(0, limit)
    .map(number => ({
      number,
      title: `Chapter ${number}`,
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: 1,
      content: 'x',
    }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(resolvePromise => { resolve = resolvePromise })
  return { promise, resolve }
}

const project = {
  id: 'current-project', sessionLease: 'lease-current', name: 'Current Project', path: 'C:\\novels\\current',
  novelConfig: {
    genre: '', subGenre: '', targetAudience: '', totalChapters: 10, wordsPerChapter: 3000,
    plotStructure: 'three_act', narrativePOV: 'third_limited', coreOutline: '', worldSetting: '',
    goldenFinger: '', protagonistProfile: '', globalGuidance: '',
  },
  characterStates: '', createdAt: '', updatedAt: '',
}

function importRun(overrides: Partial<ImportRunSnapshot> = {}): ImportRunSnapshot {
  return {
    id: 'persisted-import', purpose: 'reference', rootRunId: 'persisted-import',
    effectNamespace: 'import:reference:persisted-import',
    sourceDisplay: [{ displayName: 'reference.txt', mediaType: 'text/plain', size: 20 }],
    locale: 'zh-CN', stage: 'knowledge', status: 'ready', completedBatches: {},
    resumable: true, cancelRequested: false, totalChapters: 1, totalContentSize: 20,
    manifestChapterCount: 1, manifestContentSize: 20, manifestWordCount: 16,
    completedChapters: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01',
    ...overrides,
  }
}

function activeRun(definition: WorkflowDefinition): WorkflowRun {
  return {
    id: definition.runId!, projectPath: definition.projectPath, projectSession: definition.projectSession,
    writingLanguage: 'zh-CN', uiLocale: definition.uiLocale ?? 'zh-CN', type: definition.type,
    title: definition.title, status: 'running', currentStepIndex: 0, createdAt: '2026-01-01',
    steps: definition.steps.map((step, index) => ({
      id: `${definition.runId}-${index}`, name: step.name,
      status: index === 0 ? 'running' : 'pending', progress: index === 0 ? 10 : 0,
      logs: index === 0 ? ['参照章节 1 正在写入知识库'] : [],
    })),
  }
}

async function enterStep2(intentTestId?: 'import-intent-style-only' | 'import-purpose-reference' | 'import-purpose-author') {
  const backButton = document.querySelector<HTMLButtonElement>('[data-testid="import-step-back"]')
  if (backButton) {
    if (!intentTestId) return
    await act(async () => backButton.click())
  }
  if (intentTestId) {
    await act(async () => page.getByTestId(intentTestId).click())
  }
  const nextButton = document.querySelector<HTMLButtonElement>('[data-testid="import-step-next"]')
  if (nextButton) {
    await act(async () => nextButton.click())
  }
}

async function chooseCurrentSource() {
  await enterStep2()
  await act(async () => page.getByTestId('import-target-current').click())
  await act(async () => page.getByTestId('import-source-choose').click())
  await expect.element(page.getByText(/共 1 章/)).toBeVisible()
}

beforeEach(async () => {
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useEditorStore.getState().clearTabs()
  useProjectStore.setState({
    currentProject: project as never,
  })
  useDraftStore.setState({ draftsByChapter: {}, loadAllDrafts: vi.fn().mockResolvedValue(undefined) })
  useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
  preparation = {
    classification: 'new', run: importRun(), newChapterNumbers: [1],
    conflictChapterNumbers: [], duplicateChapterNumbers: [],
  }
  prepareErrorCode = ''
  durableAuthorChapters = { 'persisted-import': [1] }
  authorPreview = {
    classification: 'ready', authorityFingerprint: 'c'.repeat(64), manifestFingerprint: 'd'.repeat(64),
    chapterCount: 1, targetStatus: 'finalized', nextChapterNumber: 2,
    chapters: [{ number: 1, title: 'Start', wordCount: 16, disposition: 'new' }],
    newChapterNumbers: [1], duplicateChapterNumbers: [], conflictChapterNumbers: [], authorityInvalid: false,
  }
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'db:import-run-list-resumable') return []
    if (channel === 'dialog:select-novel-files') {
      const request = args[0] as { purpose?: string } | string | undefined
      const selectedPurpose = typeof request === 'string' ? request : request?.purpose
      if (selectedPurpose === 'author-manuscript') return {
        success: true,
        inspection: {
          inspectionId: 'inspection-1', purpose: 'author-manuscript',
          sourceCount: 1, sourceDisplayNames: ['manuscript.txt'],
          chapterCount: 1, totalWords: 16, totalBytes: 16,
          previewRemaining: 0,
          preview: [{ number: 1, title: 'Start', wordCount: 16 }],
        },
      }
      return { success: true, preparation }
    }
    if (channel === 'db:import-run-prepare-inspection') return prepareErrorCode
      ? { success: false, failure: { code: prepareErrorCode } }
      : { success: true, preparation }
    if (channel === 'db:import-run-author-preview') return authorPreview
    if (channel === 'db:import-run-list-chapters') return durableAuthorChapterPage(args)
    if (channel === 'db:project-core-get') return null
    if (channel === 'db:blueprint-get-all') return []
    if (channel === 'db:draft-list') return []
    if (channel === 'generation:list-recovery') return { planning: [], editors: [], reviews: [], batches: [], drafts: [], partial: false }
    if (['db:recovery-candidate-list', 'generation:list', 'skills:list-user', 'skills:list-project'].includes(channel)) return []
    if (channel === 'fs:check-exists') return false
    return { success: true }
  })
  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: {
      invoke, on: vi.fn(() => () => {}), once: vi.fn(), send: vi.fn(),
      setZoomLevel: vi.fn(), setZoomFactor: vi.fn(), getZoomLevel: vi.fn(() => 0),
    },
  })
  startWorkflow = vi.fn(async (definition: WorkflowDefinition) => {
    useWorkflowStore.setState({
      activeRuns: [activeRun(definition)],
      globalLogs: [{ time: '00:00', level: 'info', message: '参照导入任务已启动' }],
    })
    return definition.runId!
  })
  useWorkflowStore.setState({ startWorkflow: startWorkflow as never })

  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(
    <div>
      <ImportNovelDialog open onClose={vi.fn()} />
    </div>,
  ))
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  useEditorStore.getState().clearTabs()
  useProjectStore.setState({ currentProject: null })
  useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [] })
  Reflect.deleteProperty(window, 'aiNovelAPI')
})

describe('current-project reference import', () => {
  it('requires a fresh folder grant each time the import dialog opens', async () => {
    await act(async () => root.render(<ImportNovelDialog open onClose={vi.fn()} />))
    await enterStep2()
    invoke.mockResolvedValueOnce({ grantId: 'old-folder-grant', displayName: 'Previously selected folder' })
    await act(async () => document.querySelector<HTMLInputElement>('input[placeholder="选择作品保存目录"]')!.parentElement!.querySelector('button')!.click())
    const location = page.getByPlaceholder('选择作品保存目录')
    await expect.element(location).toHaveValue('Previously selected folder')
    await act(async () => root.render(<ImportNovelDialog open={false} onClose={vi.fn()} />))
    await act(async () => root.render(<ImportNovelDialog open onClose={vi.fn()} />))
    await enterStep2()
    await expect.element(location).toHaveValue('')
    expect(invoke.mock.calls.some(([channel]) => channel === 'project:create')).toBe(false)
  })

  it('advertises EPUB reference import in both UI languages', async () => {
    await enterStep2()
    await expect.element(page.getByText('支持 .txt / .md / .epub 文件（单个或多个）', { exact: true }))
      .toBeVisible()

    await act(async () => useLocaleStore.setState({ locale: 'en-US' }))
    await expect.element(page.getByText('Supports one or more .txt / .md / .epub files', { exact: true }))
      .toBeVisible()
  })

  it('starts a fresh source run for each ordinary file selection', async () => {
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByText(/共 1 章/)).toBeVisible()
    await act(async () => page.getByTestId('import-source-choose').click())

    const selectionCalls = invoke.mock.calls.filter(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCalls).toHaveLength(2)
    expect(selectionCalls[0][1]).toMatchObject({ runId: expect.any(String) })
    expect(selectionCalls[1][1]).toMatchObject({ runId: expect.any(String) })
    expect((selectionCalls[1][1] as { runId: string }).runId)
      .not.toBe((selectionCalls[0][1] as { runId: string }).runId)
  })

  it('新建项目后取消选文件再选，不会再建一个项目', async () => {
    const created = { ...project, id: 'created-project', sessionLease: 'lease-created', path: 'C:\\novels\\created' }
    const createProject = vi.fn(async () => {
      useProjectStore.setState({ currentProject: created as never })
      return true
    })
    useProjectStore.setState({ createProject: createProject as never })
    const answer = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    let pickerOpened = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'dialog:select-folder') return { grantId: 'folder-grant', displayName: '书稿文件夹' }
      if (channel === 'dialog:select-novel-files' && pickerOpened++ === 0) return null
      return answer(channel, ...args)
    })
    await enterStep2()
    await act(async () => page.getByPlaceholder('拆解后创建的新作品名称').fill('新书'))
    await act(async () => document.querySelector<HTMLInputElement>('input[placeholder="选择作品保存目录"]')!.parentElement!.querySelector('button')!.click())
    await expect.element(page.getByPlaceholder('选择作品保存目录')).toHaveValue('书稿文件夹')

    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByTestId('import-target-current')).toHaveAttribute('aria-pressed', 'true')
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByText(/共 1 章/)).toBeVisible()

    expect(createProject).toHaveBeenCalledTimes(1)
    const selectionCalls = invoke.mock.calls.filter(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCalls.map(call => (call[1] as { expectedProjectPath: string }).expectedProjectPath)).toEqual([created.path, created.path])
  })

  it('shows the title-only error and keeps the persisted run id while retrying the corrected source', async () => {
    const parsing = importRun({
      id: 'title-only-source-run', stage: 'parsing', status: 'failed',
      sourceDisplay: [{ displayName: 'title-only.txt', mediaType: 'text/plain', size: 20 }],
      unfinishedSourceDisplay: [{ displayName: 'title-only.txt', mediaType: 'text/plain', size: 20 }],
      totalChapters: 0, manifestChapterCount: 0,
      completedChapters: 0, progressCompleted: 0, progressTotal: 1,
    })
    let selectionCount = 0
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [parsing]
      if (channel === 'dialog:select-novel-files') {
        selectionCount += 1
        if (selectionCount === 1) return {
          success: false,
          failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: { key: 'error.importSelectionTitleOnly' } },
        }
        return {
          success: true,
          preparation: {
            classification: 'new',
            run: importRun({ id: parsing.id, rootRunId: parsing.id, stage: 'prepared' }),
            newChapterNumbers: [1], conflictChapterNumbers: [], duplicateChapterNumbers: [],
          },
        }
      }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await expect.element(page.getByTestId('import-unfinished-sources'))
      .toHaveTextContent('需要重新选择：title-only.txt')
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())
    await expect.element(page.getByText(
      '有文件只有标题，没有正文。请补上再重新选择。',
    )).toBeVisible()
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())
    await expect.element(page.getByText(/共 1 章/)).toBeVisible()

    const selectionCalls = invoke.mock.calls.filter(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCalls).toHaveLength(2)
    expect(selectionCalls[0][1]).toMatchObject({ runId: 'title-only-source-run' })
    expect(selectionCalls[1][1]).toMatchObject({ runId: 'title-only-source-run' })
  })

  it('lists only unfinished source names and resumes with the run-frozen locale after a UI locale switch', async () => {
    const parsing = importRun({
      id: 'partial-locale-run',
      locale: 'en-US',
      stage: 'parsing',
      status: 'failed',
      sourceDisplay: [
        { displayName: 'a-completed.txt', mediaType: 'text/plain', size: 20 },
        { displayName: 'b-needs-retry.txt', mediaType: 'text/plain', size: 30 },
      ],
      unfinishedSourceDisplay: [
        { displayName: 'b-needs-retry.txt', mediaType: 'text/plain', size: 30 },
      ],
      completedSources: 1,
      totalSources: 2,
      progressCompleted: 1,
      progressTotal: 2,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [parsing]
      if (channel === 'dialog:select-novel-files') return { success: false, failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: { key: 'error.importSelectionEmpty' } }, locale: 'en-US' }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => {
      useLocaleStore.setState({ locale: 'zh-CN' })
      useProjectStore.setState({ currentProject: { ...project } as never })
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await expect.element(page.getByTestId('import-unfinished-sources'))
      .toHaveTextContent('需要重新选择：b-needs-retry.txt')
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    const selectionCall = invoke.mock.calls.find(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCall?.[1]).toMatchObject({
      runId: parsing.id,
      purpose: 'reference',
      locale: 'en-US',
      expectedProjectPath: project.path,
    })
    await expect.element(page.getByText('A file is empty. Add the text, then choose it again.')).toBeVisible()
  })

  it('never shows the stored parsing reason after reopen, only the generic text and the files to choose again', async () => {
    const privateDiagnostic = "ENOENT: open 'C:\\Users\\Private\\secret-novel.txt'"
    const safeFailure = 'Could not read the selected files. Please choose them again.'
    const parsing = importRun({
      id: 'safe-error-run',
      locale: 'en-US',
      stage: 'parsing',
      status: 'failed',
      lastFailure: safeFailure as never,
      unfinishedSourceDisplay: [{ displayName: 'secret-novel.txt', mediaType: 'text/plain', size: 20 }],
      completedSources: 0,
      totalSources: 1,
      progressCompleted: 0,
      progressTotal: 1,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [parsing]
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('出了意外问题，暂时说不清原因。请再试一次。')
    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('secret-novel.txt')
    expect(container.textContent).not.toContain(safeFailure)
    expect(container.textContent).not.toContain(privateDiagnostic)
    expect(container.textContent).not.toContain('C:\\Users\\Private')
  })

  describe('续导入面板里的上次失败', () => {
    const OLD_RECORD = "ENOENT: open 'C:\\Users\\Private\\secret-novel.txt' PRIVATE_DIAGNOSTIC_123"
    const NEW_RECORD = 'author-safe:v1:zh-CN:PRIVATE_DIAGNOSTIC_123'

    async function openWith(run: ImportRunSnapshot) {
      invoke.mockImplementation(async (channel: string) => {
        if (channel === 'db:import-run-list-resumable') return [run]
        if (channel === 'db:project-core-get') return null
        if (channel === 'db:blueprint-get-all') return []
        return { success: true }
      })
      await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
      await enterStep2()
      await act(async () => page.getByTestId('import-target-current').click())
      await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('进度：0/1')
      return page.getByTestId('import-resumable-run').element().textContent ?? ''
    }

    it.each([['旧', OLD_RECORD], ['新', NEW_RECORD]])('取消的%s记录不写上次失败', async (_kind, lastError) => {
      const shown = await openWith(importRun({ stage: 'global', status: 'cancelled', lastFailure: lastError as never }))
      expect(shown).not.toContain('上次失败')
    })

    it.each([['旧', OLD_RECORD], ['新', NEW_RECORD]])('失败的%s记录只显示通用说明，不带存下的内容', async (_kind, lastError) => {
      const shown = await openWith(importRun({ stage: 'global', status: 'failed', lastFailure: lastError as never }))
      expect(shown).toContain('上次失败：出了意外问题，暂时说不清原因。请再试一次。')
      expect(shown).not.toContain('PRIVATE_DIAGNOSTIC_123')
    })

    it('失败记录存了码时显示这次失败的具体原因（#942）', async () => {
      const shown = await openWith(importRun({ stage: 'global', status: 'failed', lastFailure: { code: 'IMPORT_INSPECTION_LIMIT' } as never }))
      expect(shown).toContain('上次失败：等待确认的导入太多。请先完成或取消已打开的导入，再选择文件。')
      expect(shown).not.toContain('IMPORT_INSPECTION_LIMIT')
    })

    it('失败记录存了目录键和参数时按参数显示（#942）', async () => {
      const lastFailure = { code: 'IMPORT_SOURCE_SELECTION_FAILED', note: { key: 'error.authorManuscriptDuplicateChapter', params: { number: 3 } } } as never
      const shown = await openWith(importRun({ stage: 'global', status: 'failed', lastFailure }))
      expect(shown).toContain('上次失败：作者原稿包含重复的第 3 章；请修正章节号后重新选择。')
    })

    it('切换界面语言后，上次失败的原因跟着换语言（#942）', async () => {
      await openWith(importRun({ stage: 'global', status: 'failed', lastFailure: { code: 'IMPORT_INSPECTION_LIMIT' } as never }))
      await act(async () => useLocaleStore.setState({ locale: 'en-US' }))
      const panel = page.getByTestId('import-resumable-run')
      await expect.element(panel).toHaveTextContent('Too many imports are waiting to be confirmed. Finish or cancel the open imports, then choose files again.')
      expect(panel.element().textContent).not.toContain('等待确认的导入太多')
    })

    it('存的码没登记时显示通用说明，不露码（#942）', async () => {
      const shown = await openWith(importRun({ stage: 'global', status: 'failed', lastFailure: { code: 'PRIVATE_DIAGNOSTIC_123' } as never }))
      expect(shown).toContain('上次失败：没有完成，出了意外问题。请再试，还不行请反馈给我们。')
      expect(shown).not.toContain('PRIVATE_DIAGNOSTIC_123')
    })
  })

  it.each([
    ['zh-CN', '选择…', '等待确认的导入太多。请先完成或取消已打开的导入，再选择文件。'],
    ['en-US', 'Choose…', 'Too many imports are waiting to be confirmed. Finish or cancel the open imports, then choose files again.'],
  ] as const)('explains a registered code thrown by file selection in %s instead of the raw IPC error (#484)', async (locale, choose, expected) => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'dialog:select-novel-files') {
        throw new Error("Error invoking remote method 'dialog:select-novel-files': Error: IMPORT_INSPECTION_LIMIT")
      }
      return { success: true }
    })
    await act(async () => useLocaleStore.setState({ locale }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByRole('button', { name: choose, exact: true }).first().click())

    await expect.element(page.getByText(expected, { exact: true })).toBeVisible()
    expect(container.textContent).not.toContain('IMPORT_INSPECTION_LIMIT')
  })

  it.each([
    ['zh-CN', 'IMPORT_RUN_EXECUTION_STALE', '上次失败：出了意外问题，暂时说不清原因。请再试一次。'],
    ['en-US', '导入已取消，停在了已保存的进度处。', 'Stage: Infer settings, architecture, and characters; progress: 0/1'],
  ] as const)('shows the generic failure of a resumable run in the %s UI language, never its stored reason (#484)', async (locale, lastError, expected) => {
    const failed = importRun({ id: 'failed-run', stage: 'global', status: 'failed', lastFailure: lastError as never })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [failed]
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useLocaleStore.setState({ locale }))
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    const resumable = page.getByTestId('import-resumable-run')
    await expect.element(resumable).toHaveTextContent(expected)
    const shown = resumable.element().textContent ?? ''
    expect(shown).not.toContain('IMPORT_RUN_EXECUTION_STALE')
    if (locale === 'en-US') expect(shown).not.toMatch(/\p{Script=Han}/u)
  })

  it.each([
    ['zh-CN', 'parsing', '阶段：读取文件；'],
    ['en-US', 'parsing', 'Stage: Read files;'],
    ['ja-JP', 'parsing', '工程：ファイルの読み込み、'],
    ['zh-CN', 'prepared', '阶段：等待导入；'],
    ['en-US', 'prepared', 'Stage: Waiting to import;'],
    ['ja-JP', 'prepared', '工程：取り込み待ち、'],
    ['ja-JP', 'blueprints', '工程：ブループリントのない章を補完、'],
  ] as const)('%s 界面的可继续导入：停在 %s 时写界面上的叫法', async (interfaceLocale, stage, expected) => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [importRun({ stage, status: 'cancelled' })]
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useLocaleStore.setState({ interfaceLocale, locale: interfaceLocale === 'zh-CN' ? 'zh-CN' : 'en-US' }))
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent(expected)
  })

  it('does not reuse an ordinary selection run after the dialog closes and reopens', async () => {
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
    const firstSelection = invoke.mock.calls.find(([channel]) => channel === 'dialog:select-novel-files')

    await act(async () => root.render(
      <div>
          <ImportNovelDialog open={false} onClose={vi.fn()} />
      </div>,
    ))
    await act(async () => root.render(
      <div>
          <ImportNovelDialog open onClose={vi.fn()} />
      </div>,
    ))
    await enterStep2()
    await act(async () => page.getByTestId('import-source-choose').click())

    const selectionCalls = invoke.mock.calls.filter(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCalls).toHaveLength(2)
    expect((selectionCalls[1][1] as { runId: string }).runId)
      .not.toBe((firstSelection?.[1] as { runId: string }).runId)
  })

  it('does not commit a file selection response after the project session changes', async () => {
    const selection = deferred<{ success: boolean; preparation: ImportRunPreparationResult }>()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'dialog:select-novel-files') return selection.promise
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
    await vi.waitFor(() => expect(
      invoke.mock.calls.some(([channel]) => channel === 'dialog:select-novel-files'),
    ).toBe(true))

    await act(async () => useProjectStore.setState({
      currentProject: {
        ...project,
        id: 'replacement-project', sessionLease: 'lease-replacement', path: 'C:\\novels\\replacement',
      } as never,
    }))
    selection.resolve({ success: true, preparation })
    await act(async () => { await Promise.resolve() })

    expect(page.getByText(/共 1 章/).query()).toBeNull()
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('starts the persisted run from real clicks and shows it in the run sheet', async () => {
    await act(async () => root.render(
      <div>
        <div className="paper-ink" style={{ height: 360, display: 'flex' }}><RunSheet sheet={{ kind: 'run', tab: 'active' }} /></div>
        <ImportNovelDialog open onClose={vi.fn()} />
      </div>,
    ))
    await chooseCurrentSource()
    await act(async () => page.getByRole('button', { name: /提取文风（1 章）/ }).click())

    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: 'persisted-import', uiLocale: 'zh-CN' })
    expect(invoke.mock.calls.some(([channel]) => channel === 'project:create')).toBe(false)
    expect(invoke.mock.calls.some(([channel]) => channel === 'import:inspect-source')).toBe(false)
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-prepare-inspection')).toBe(false)
    const selectionCall = invoke.mock.calls.find(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCall?.[1]).toMatchObject({
      runId: expect.any(String), purpose: 'reference', locale: 'zh-CN', expectedProjectPath: project.path,
    })
    expect(selectionCall?.[2]).toMatchObject({
      projectId: project.id, leaseId: project.sessionLease, projectPath: project.path,
    })
    await expect.element(page.getByText('导入参照文本与构建知识库', { exact: true })).toBeVisible()
  })

  it('shows the merged new-import inspection in English without a renderer grant step', async () => {
    await act(async () => useLocaleStore.setState({ locale: 'en-US' }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByRole('button', { name: 'Choose…' }).first().click())

    const expectedTokens = formatKTokens(estimateStyleAnalysisTokens({ totalWords: 16, chapterCount: 1, writingLanguage: 'zh-CN' }))
    await expect.element(page.getByText('1 file selected', { exact: true })).toBeVisible()
    await expect.element(page.getByText(/1 chapter,/)).toBeVisible()
    await expect.element(page.getByTestId('reference-cost-estimate')).toHaveTextContent(`Est. 1 model call · ~${expectedTokens}`)
    expect(invoke.mock.calls.some(([channel]) => channel === 'import:inspect-source')).toBe(false)
  })

  it('renders bounded persisted preview metadata with target states and an explicit remainder', async () => {
    preparation = {
      classification: 'conflict',
      newChapterNumbers: [1],
      duplicateChapterNumbers: [2],
      conflictChapterNumbers: [3],
      inspection: {
        inspectionId: 'bounded-preview',
        purpose: 'reference',
        sourceCount: 2,
        sourceDisplayNames: ['a.txt', 'b.txt'],
        chapterCount: 5_000,
        totalWords: 80_000,
        totalBytes: 90_000,
        previewRemaining: 4_997,
        preview: [
          { number: 1, title: '新章节', wordCount: 10, targetStatus: 'new' },
          { number: 2, title: '重复章节', wordCount: 20, targetStatus: 'duplicate' },
          { number: 3, title: '冲突章节', wordCount: 30, targetStatus: 'conflict' },
        ],
      },
    }

    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())

    await expect.element(page.getByText('新章节', { exact: true })).toBeVisible()
    await expect.element(page.getByTestId('import-preview-status-1')).toHaveTextContent('新增')
    await expect.element(page.getByTestId('import-preview-status-2')).toHaveTextContent('重复')
    await expect.element(page.getByTestId('import-preview-status-3')).toHaveTextContent('冲突')
    await expect.element(page.getByTestId('import-preview-summary'))
      .toHaveTextContent('已显示 3/5000；剩余 4997 章')
  })

  it('reports an exact duplicate as a no-op with no task, KB, or model side effects', async () => {
    preparation = {
      classification: 'exact-duplicate', newChapterNumbers: [], conflictChapterNumbers: [],
      duplicateChapterNumbers: [1],
    }
    await chooseCurrentSource()
    await act(async () => page.getByRole('button', { name: /提取文风（1 章）/ }).click())

    await expect.element(page.getByTestId('import-classification-notice')).toHaveTextContent('未创建任务，也未调用模型')
    expect(startWorkflow).not.toHaveBeenCalled()
    expect(invoke.mock.calls.some(([channel]) => String(channel).startsWith('kb:'))).toBe(false)
    expect(invoke.mock.calls.some(([channel]) => String(channel).startsWith('llm:'))).toBe(false)
  })

  it('confirms a Chinese author manuscript only after showing finalized targets and never launches reference analysis', async () => {
    preparation = {
      classification: 'new',
      run: importRun({
        purpose: 'author-manuscript',
        effectNamespace: 'import:author-manuscript:persisted-import',
        authorityFingerprint: 'c'.repeat(64),
        manifestFingerprint: 'd'.repeat(64),
        stage: 'author-commit',
      }),
      newChapterNumbers: [1], conflictChapterNumbers: [], duplicateChapterNumbers: [],
    }

    await act(async () => page.getByTestId('import-purpose-author').click())
    await expect.element(page.getByTestId('import-purpose-explanation')).toHaveTextContent('按章导入为定稿')
    await enterStep2()
    await expect.element(page.getByTestId('import-target-current')).toHaveAttribute('aria-pressed', 'true')
    await act(async () => page.getByTestId('import-source-choose').click())
    expect(document.querySelector('[data-testid="author-preview-target-1"]')).toBeNull()
    await expect.element(page.getByTestId('author-import-confirmation-summary')).toHaveTextContent('确认后新增 1 章定稿，下一章是第 2 章')
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-prepare-inspection')).toBe(false)

    await act(async () => page.getByRole('button', { name: '导入 1 章' }).click())

    expect(startWorkflow).toHaveBeenCalledOnce()
    const workflow = startWorkflow.mock.calls[0][0] as WorkflowDefinition
    expect(workflow.steps.map(step => step.name.key)).toEqual([
      'import.author-commit', 'import.author-publish', 'import.author-postprocess', 'import.refresh',
    ])
    const prepareCall = invoke.mock.calls.find(([channel]) => channel === 'db:import-run-prepare-inspection')
    expect(prepareCall?.[1]).toMatchObject({
      purpose: 'author-manuscript',
      authorityFingerprint: 'c'.repeat(64),
      manifestFingerprint: 'd'.repeat(64),
    })
    expect(invoke.mock.calls.some(([channel]) => String(channel).startsWith('kb:'))).toBe(false)
  })

  it('新作品能逐章核对百章原稿，先选序章去向，再修正误分章并按最后一次预览导入', async () => {
    const created = { ...project, id: 'new-book', sessionLease: 'new-lease', path: 'C:\\novels\\new-book' }
    const createProject = vi.fn(async () => {
      useProjectStore.setState({ currentProject: created as never })
      return true
    })
    useProjectStore.setState({ createProject: createProject as never })
    const answer = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    const chapters = Array.from({ length: 100 }, (_, i) => ({
      ...authorPreview.chapters[0], number: i + 1, title: `渡口${i + 1}`,
    }))
    const zero = { id: 0, sourceIndex: 0, line: 1, endLine: 5, kind: 'zero', excerpt: '引子', actions: ['append', 'material'] }
    const heading = { id: 4, sourceIndex: 0, line: 25, endLine: 25, kind: 'heading', excerpt: '第10章 说过此事', actions: ['keep', 'split'] }
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'dialog:select-folder') return { grantId: 'folder-grant', displayName: '书稿文件夹' }
      if (channel !== 'db:import-run-author-preview') return answer(channel, ...args)
      const decisions = (args[2] ?? []) as { id: number; action: string }[]
      const choices = [zero, heading].map(choice => ({
        ...choice, selected: decisions.find(item => item.id === choice.id)?.action,
      }))
      return { ...authorPreview, chapters, chapterCount: 100, selectionToken: `preview-${decisions.length}`, requiresDecision: decisions.length < 2, choices }
    })
    await enterStep2('import-purpose-author')
    expect(document.querySelector('[data-testid="import-target-new"]')).toBeTruthy()
    await act(async () => page.getByTestId('import-target-new').click())
    await act(async () => page.getByLabelText('作品名称').fill('新书'))
    await act(async () => document.querySelector<HTMLInputElement>('input[placeholder="选择作品保存目录"]')!.parentElement!.querySelector('button')!.click())
    await act(async () => page.getByTestId('import-source-choose').click())
    expect(createProject).toHaveBeenCalledOnce()
    expect(document.querySelectorAll('.import-preview-row')).toHaveLength(100)
    expect(document.querySelector('.import-preview-row:last-child')?.textContent).toContain('渡口100')
    const submit = page.getByRole('button', { name: '导入 100 章' })
    await expect.element(submit).toBeDisabled()
    await act(async () => page.getByRole('radio', { name: '并入第 1 章开头' }).click())
    await expect.element(submit).toBeDisabled()
    await act(async () => page.getByRole('radio', { name: '改回正文' }).click())
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:import-run-author-preview').at(-1)?.slice(1, 4)).toEqual([
      'inspection-1', created.path, [{ id: 0, action: 'append' }, { id: 4, action: 'keep' }],
    ])
    await act(async () => submit.click())
    expect(invoke.mock.calls.find(([channel]) => channel === 'db:import-run-prepare-inspection')?.[1]).toMatchObject({
      selectionToken: 'preview-2', purpose: 'author-manuscript',
    })
  })

  it('空白原稿的提示只包含选中文件名和处理办法', async () => {
    const answer = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel !== 'dialog:select-novel-files') return answer(channel, ...args)
      return { success: false, displayName: '空白章.txt', failure: {
        code: 'IMPORT_SOURCE_SELECTION_FAILED', note: { key: 'error.authorManuscriptBlankFile' },
      } }
    })
    await enterStep2('import-purpose-author')
    await act(async () => page.getByTestId('import-source-choose').click())
    expect(document.body.textContent).toContain('空白章.txt')
    expect(document.body.textContent).toContain('重新选择')
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-author-preview')).toBe(false)
  })

  it('续导母稿时先点转存为创作资料仍可切回与第 1 章已有前文核对', async () => {
    const answer = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel !== 'db:import-run-author-preview') return answer(channel, ...args)
      const selected = (args[2] as { action: AuthorImportAction }[] | undefined)?.[0]?.action
      const matched = selected === 'append'
      return {
        ...authorPreview,
        selectionToken: matched ? 'matched-token' : 'pending-token',
        classification: matched ? 'ready' : 'conflict',
        newChapterNumbers: [2],
        duplicateChapterNumbers: matched ? [1] : [],
        conflictChapterNumbers: matched ? [] : [1],
        chapterCount: 2,
        requiresDecision: !selected,
        choices: [{
          id: 1, sourceIndex: 0, line: 1, endLine: 2, excerpt: '序章\n旧案。',
          kind: 'zero', actions: ['append', 'material'], selected, requiresDecision: !selected,
        }],
      }
    })
    await enterStep2('import-purpose-author')
    await act(async () => page.getByTestId('import-source-choose').click())
    const materialRadio = page.getByRole('radio', { name: '转存为创作资料' })
    const matchRadio = page.getByRole('radio', { name: '与第 1 章已有前文核对，不重复写入' })
    await act(async () => materialRadio.click())
    await expect.element(matchRadio).toBeVisible()
    await act(async () => matchRadio.click())
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:import-run-author-preview').at(-1)?.[3]).toEqual([
      { id: 1, action: 'append' },
    ])
  })

  it('改回空章后核对区仍保持展开并可立即恢复分章', async () => {
    const answer = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel !== 'db:import-run-author-preview') return answer(channel, ...args)
      const selected = (args[2] as { action: string }[] | undefined)?.[0]?.action ?? 'split'
      return {
        ...authorPreview, selectionToken: 'preview', requiresDecision: selected === 'split',
        choices: [{ id: 2, sourceIndex: 0, line: 4, endLine: 4, excerpt: '第2章 问句', kind: 'heading',
          actions: ['keep', 'split'], selected, problem: selected === 'split' ? 'empty' : undefined }],
      }
    })
    await enterStep2('import-purpose-author')
    await act(async () => page.getByTestId('import-source-choose').click())
    const radio = page.getByRole('radio', { name: '改回正文' })
    await act(async () => radio.click())
    expect(document.querySelector('details')?.open).toBe(true)
    expect(document.activeElement).toBe(radio.element())
    await act(async () => page.getByRole('radio', { name: '确认分章' }).click())
    expect(document.body.textContent).toContain('本章没有正文')
  })

  it.each(['heading', 'separator'] as const)('保留正文的疑句或分隔线展开供核对（%s）', async kind => {
    authorPreview.choices = [{
      id: 1, sourceIndex: 0, line: 4, endLine: 4, excerpt: kind === 'heading' ? '第2章 怎么了？' : '---',
      kind, actions: kind === 'heading' ? ['split', 'keep'] : ['keep', 'skip'], selected: 'keep',
    }]
    await enterStep2('import-purpose-author')
    await act(async () => page.getByTestId('import-source-choose').click())
    expect(document.querySelector('details')?.open).toBe(true)
  })

  it('只能转存的序章无默认去向，先说明取回和导出范围，失败重试成功后再允许确认正文', async () => {
    const answer = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    let saves = 0
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'db:import-run-save-material') {
        saves++
        return saves === 1 ? { success: false } : { success: true, fileName: '引子 (2).txt', docId: 'saved' }
      }
      if (channel !== 'db:import-run-author-preview') return answer(channel, ...args)
      const selected = (args[2] as { action: string }[] | undefined)?.[0]?.action
      const savedName = saves > 1 ? '引子 (2).txt' : undefined
      return {
        ...authorPreview, selectionToken: `save-${saves}`, requiresDecision: !selected,
        choices: [{ id: 5, sourceIndex: 0, line: 1, endLine: 4, kind: 'zero', excerpt: '引子', actions: ['material'], selected, savedName }],
      }
    })
    await enterStep2('import-purpose-author')
    await act(async () => page.getByTestId('import-source-choose').click())
    expect(document.body.textContent).toContain('不会随正文导出')
    expect(document.body.textContent).toContain('取回全文')
    expect(document.querySelector('[type=radio]:checked')).toBeNull()
    expect(document.body.textContent).not.toContain('并入第 1 章开头')
    const submit = page.getByRole('button', { name: '导入 1 章' })
    await expect.element(submit).toBeDisabled()
    await act(async () => page.getByRole('radio', { name: '转存为创作资料' }).click())
    expect(saves).toBe(0)
    await expect.element(submit).toBeDisabled()
    const save = page.getByRole('button', { name: '确认转存' })
    await act(async () => save.click())
    await expect.element(submit).toBeDisabled()
    expect(document.body.textContent).toContain('重试')
    expect(document.querySelector('.import-field-error')?.textContent).toContain('知识库')
    await act(async () => save.click())
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:import-run-save-material').at(-1)?.[1]).toEqual({
      inspectionId: 'inspection-1', selectionToken: 'save-1', id: 5,
    })
    expect(document.body.textContent).toContain('引子 (2).txt')
    await expect.element(submit).toBeEnabled()
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-prepare-inspection')).toBe(false)
    await act(async () => useProjectStore.setState({ currentProject: { ...project, sessionLease: 'switched' } as never }))
    expect(document.body.textContent).not.toContain('引子 (2).txt')
    expect(document.querySelector('.import-preview-row')).toBeNull()
  })

  it('正文确认失败后仍能看见已转存的资料名和去向', async () => {
    prepareErrorCode = 'AUTHOR_IMPORT_PREVIEW_STALE'
    authorPreview.choices = [{
      id: 1, sourceIndex: 0, line: 1, endLine: 5, excerpt: '序章', kind: 'zero', actions: ['material'],
      selected: 'material', savedName: '序章 (2).txt',
    }]
    await enterStep2('import-purpose-author')
    await act(async () => page.getByTestId('import-source-choose').click())
    await act(async () => page.getByRole('button', { name: '导入 1 章' }).click())
    expect(document.body.textContent).toContain('序章 (2).txt')
    expect(document.body.textContent).toContain('创作资料')
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it.each([
    ['zh-CN', 'light', '并入第 1 章开头', '转存为创作资料', '不会随正文导出'],
    ['en-US', 'dark', 'Add to the start of Chapter 1', 'Save as planning material', 'excluded from manuscript exports'],
    ['ja-JP', 'light', '第1章の冒頭に加える', '創作資料に保存', '本文と一緒に出力されません'],
  ] as const)('键盘核对序章去向后保留焦点（%s）', async (interfaceLocale, theme, append, material, hint) => {
    const restore = useThemeStore.getState()
    const viewport = [window.innerWidth, window.innerHeight] as const
    await page.viewport(960, 720)
    await act(async () => {
      useThemeStore.setState({ resolvedTheme: theme })
      useLocaleStore.setState({ interfaceLocale, locale: interfaceLocale === 'zh-CN' ? 'zh-CN' : 'en-US' })
    })
    try {
      await act(async () => root.render(<div />))
      await act(async () => root.render(<div className="paper-ink" data-theme={theme}><ImportNovelDialog open onClose={vi.fn()} /></div>))
      const answer = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
      const pending = deferred<void>()
      invoke.mockImplementation(async (channel, ...args) => {
        if (channel !== 'db:import-run-author-preview') return answer(channel, ...args)
        const selected = (args[2] as { action: string }[] | undefined)?.[0]?.action
        if (selected === 'append') await pending.promise
        return {
          ...authorPreview, selectionToken: 'preview', requiresDecision: !selected,
          choices: [{ id: 9, sourceIndex: 0, line: 1, endLine: 3, excerpt: '序章 车站', kind: 'zero', actions: ['append', 'material'], selected }],
        }
      })
      await enterStep2('import-purpose-author')
      await act(async () => page.getByTestId('import-source-choose').click())
      expect(document.body.textContent).toContain(hint)
      const radio = page.getByRole('radio', { name: material })
      const first = page.getByRole('radio', { name: append })
      try {
        await act(async () => first.click())
        expect(document.activeElement).toBe(first.element())
        await expect.element(first).toBeChecked()
        await act(async () => userEvent.keyboard('{ArrowRight}'))
        await expect.element(radio).toBeChecked()
      } finally {
        await act(async () => pending.resolve())
      }
      expect(document.activeElement).toBe(radio.element())
      await expect.element(radio).toBeChecked()
      expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-save-material')).toBe(false)
    } finally {
      await act(async () => { useThemeStore.setState(restore, true) })
      await page.viewport(...viewport)
    }
  })

  it('shows the continuity requests with modular inference toggles and freezes the selected inference options', async () => {
    await enterStep2('import-purpose-author')
    const styleOption = page.getByRole('checkbox', { name: '文风' })
    const globalOption = page.getByRole('checkbox', { name: '设定与角色' })
    const blueprintOption = page.getByRole('checkbox', { name: '逐章蓝图' })
    await expect.element(styleOption).toBeChecked()
    await expect.element(globalOption).toBeChecked()
    await expect.element(blueprintOption).toBeChecked()
    await expect.element(page.getByText('只补空白', { exact: true })).toBeInTheDocument()
    await act(async () => page.getByTestId('import-source-choose').click())
    const workload = page.getByTestId('author-import-workload')
    await expect.element(workload).toHaveTextContent('每章还会整理要点和角色状态，约 2 次 AI 调用。')
    await expect.element(workload).toHaveTextContent('同时补全：')

    await act(async () => page.getByText('文风', { exact: true }).click())
    await act(async () => page.getByText('设定与角色', { exact: true }).click())
    await act(async () => page.getByText('逐章蓝图', { exact: true }).click())
    await expect.element(styleOption).not.toBeChecked()
    await expect.element(workload).toHaveTextContent('每章还会整理要点和角色状态，约 2 次 AI 调用。')
    await expect.element(workload).not.toHaveTextContent('同时补全：')
    expect(document.body.textContent).not.toMatch(/预估 AI 消耗|预计耗时/)

    await act(async () => page.getByText('文风', { exact: true }).click())
    await act(async () => page.getByRole('button', { name: '导入 1 章' }).click())
    const prepareCall = invoke.mock.calls.find(([channel]) => channel === 'db:import-run-prepare-inspection')
    expect(prepareCall?.[1]).toMatchObject({
      purpose: 'author-manuscript',
      authorInference: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    })
  })

  it('counts only new author chapters in the workload and hides it for an exact duplicate', async () => {
    authorPreview = { ...authorPreview, chapterCount: 9, newChapterNumbers: [3, 4, 5, 6, 7, 8, 9], duplicateChapterNumbers: [1, 2] }
    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-current-project-name')).toHaveTextContent('当前作品：Current Project')
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByTestId('author-import-workload')).toHaveTextContent('约 14 次 AI 调用')
    await act(async () => useLocaleStore.setState({ locale: 'en-US' }))
    await expect.element(page.getByTestId('author-import-workload')).toHaveTextContent('about 14 AI calls')
    authorPreview = { ...authorPreview, classification: 'exact-duplicate', newChapterNumbers: [], duplicateChapterNumbers: [1, 2, 3, 4, 5, 6, 7, 8, 9] }
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByTestId('author-import-confirmation-summary')).toHaveTextContent('already')
    expect(document.querySelector('[data-testid="author-import-workload"]')).toBeNull()
  })

  it('不勾选反推时创建请求冻结 false', async () => {
    await enterStep2('import-purpose-author')
    await act(async () => page.getByText('文风', { exact: true }).click())
    await act(async () => page.getByText('设定与角色', { exact: true }).click())
    await act(async () => page.getByText('逐章蓝图', { exact: true }).click())
    await act(async () => page.getByTestId('import-source-choose').click())
    await act(async () => page.getByRole('button', { name: '导入 1 章' }).click())
    const prepareCall = invoke.mock.calls.find(([channel]) => channel === 'db:import-run-prepare-inspection')
    expect(prepareCall?.[1]).toMatchObject({ authorInference: false })
  })

  it('supports 3-intent reference decomposition with modular checkboxes and disables start when 0 modules are checked', async () => {
    await enterStep2('import-purpose-reference')
    await expect.element(page.getByTestId('reference-isolation-notice')).toBeVisible()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByText(/共 1 章/)).toBeVisible()

    const styleBox = page.getByRole('checkbox', { name: /文风与节奏/ })
    await expect.element(styleBox).toBeChecked()
    await act(async () => page.getByText('文风与节奏', { exact: true }).click())
    await expect.element(page.getByRole('alert')).toHaveTextContent('请至少勾选一项要拆解的内容')
    await expect.element(page.getByRole('button', { name: /开始拆解（1 章）/ })).toBeDisabled()

    await act(async () => page.getByText('逐章细纲样本', { exact: true }).click())
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('调用 1 次')
    await expect.element(page.getByRole('button', { name: /开始拆解（1 章）/ })).not.toBeDisabled()
  })

  it('keeps the full incremental author preview visible while launching a new-only commit run', async () => {
    const fullPreview: AuthorManuscriptImportPreview = {
      classification: 'ready',
      authorityFingerprint: 'c'.repeat(64),
      manifestFingerprint: 'e'.repeat(64),
      chapterCount: 3,
      targetStatus: 'finalized',
      nextChapterNumber: 4,
      chapters: [
        { number: 1, title: 'Existing One', wordCount: 11, disposition: 'duplicate' },
        { number: 2, title: 'Existing Two', wordCount: 11, disposition: 'duplicate' },
        { number: 3, title: 'New Three', wordCount: 9, disposition: 'new' },
      ],
      newChapterNumbers: [3],
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
      authorityInvalid: false,
    }
    const incrementalRun = importRun({
      id: 'incremental-author-run',
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:incremental-author-run',
      authorityFingerprint: fullPreview.authorityFingerprint,
      manifestFingerprint: fullPreview.manifestFingerprint,
      stage: 'author-commit',
      totalChapters: 1,
      manifestChapterCount: 3,
    })
    durableAuthorChapters[incrementalRun.id] = [3]
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'dialog:select-novel-files') return {
        success: true,
        inspection: {
          inspectionId: 'incremental-inspection', purpose: 'author-manuscript',
          sourceCount: 1, sourceDisplayNames: ['manuscript.txt'], chapterCount: 3,
          totalWords: 31, totalBytes: 31,
          previewRemaining: 0,
          preview: fullPreview.chapters.map(({ number, title, wordCount }) => ({ number, title, wordCount })),
        },
      }
      if (channel === 'db:import-run-author-preview') return fullPreview
      if (channel === 'db:import-run-list-chapters') return durableAuthorChapterPage(args)
      if (channel === 'db:import-run-prepare-inspection') {
        expect(args[0]).toMatchObject({
          authorityFingerprint: fullPreview.authorityFingerprint,
          manifestFingerprint: fullPreview.manifestFingerprint,
        })
        return {
          success: true,
          preparation: {
            classification: 'new', run: incrementalRun, newChapterNumbers: [3],
            duplicateChapterNumbers: [1, 2], conflictChapterNumbers: [],
          },
        }
      }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })

    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-current-project-name')).toHaveTextContent('当前作品：Current Project')
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByTestId('author-import-confirmation-summary'))
      .toHaveTextContent('新增 1 章定稿')
    await expect.element(page.getByTestId('author-preview-target-1')).toHaveTextContent('已有相同定稿，将跳过')
    expect(container.querySelector('[data-testid="author-preview-target-3"]')).toBeNull()

    await act(async () => page.getByRole('button', { name: /导入 3 章/ }).click())
    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({
      runId: 'incremental-author-run',
      title: '导入作者原稿（1 章）',
    })
  })

  it('starts the fresh author run after a failed pre-commit run and a mixed-manifest re-confirmation', async () => {
    const oldRun = importRun({
      id: 'stale-precommit-author-run',
      purpose: 'author-manuscript',
      stage: 'author-commit',
      status: 'failed',
      authorityFingerprint: 'a'.repeat(64),
      manifestFingerprint: 'f'.repeat(64),
      completedBatches: {},
      totalChapters: 2,
      manifestChapterCount: 3,
    })
    const freshPreview: AuthorManuscriptImportPreview = {
      classification: 'ready',
      authorityFingerprint: 'b'.repeat(64),
      manifestFingerprint: 'f'.repeat(64),
      chapterCount: 3,
      targetStatus: 'finalized',
      nextChapterNumber: 4,
      chapters: [
        { number: 1, title: 'One', wordCount: 10, disposition: 'duplicate' },
        { number: 2, title: 'Two', wordCount: 10, disposition: 'duplicate' },
        { number: 3, title: 'Three', wordCount: 10, disposition: 'new' },
      ],
      newChapterNumbers: [3],
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
      authorityInvalid: false,
    }
    const freshRun = importRun({
      id: 'fresh-author-run',
      purpose: 'author-manuscript',
      stage: 'author-commit',
      status: 'ready',
      authorityFingerprint: freshPreview.authorityFingerprint,
      manifestFingerprint: freshPreview.manifestFingerprint,
      totalChapters: 1,
      manifestChapterCount: 3,
    })
    durableAuthorChapters[freshRun.id] = [3]
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [oldRun]
      if (channel === 'dialog:select-novel-files') return {
        success: true,
        inspection: {
          inspectionId: 'fresh-author-inspection',
          purpose: 'author-manuscript',
          sourceCount: 1,
          sourceDisplayNames: ['manuscript.txt'],
          chapterCount: 3,
          totalWords: 30,
          totalBytes: 30,
          previewRemaining: 0,
          preview: freshPreview.chapters.map(({ number, title, wordCount }) => ({ number, title, wordCount })),
        },
      }
      if (channel === 'db:import-run-author-preview') return freshPreview
      if (channel === 'db:import-run-list-chapters') return durableAuthorChapterPage(args)
      if (channel === 'db:import-run-prepare-inspection') {
        expect(args[0]).toMatchObject({
          runId: expect.not.stringMatching(/^stale-precommit-author-run$/),
          authorityFingerprint: freshPreview.authorityFingerprint,
          manifestFingerprint: freshPreview.manifestFingerprint,
        })
        return {
          success: true,
          preparation: {
            classification: 'new',
            run: freshRun,
            newChapterNumbers: [3],
            duplicateChapterNumbers: [1, 2],
            conflictChapterNumbers: [],
          },
        }
      }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-resumable-choice-stale-precommit-author-run')).toBeVisible()
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByTestId('author-import-confirmation-summary'))
      .toHaveTextContent('新增 1 章定稿')
    await act(async () => page.getByRole('button', { name: /导入 3 章/ }).click())

    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: freshRun.id })
    expect(startWorkflow.mock.calls[0][0]).not.toMatchObject({ runId: oldRun.id })
  })

  it('shows the English author purpose, chapter target, and explicit confirmation action', async () => {
    await act(async () => useLocaleStore.setState({ locale: 'en-US' }))
    await act(async () => page.getByTestId('import-purpose-author').click())
    await expect.element(page.getByTestId('import-purpose-explanation')).toHaveTextContent('finalized text')
    await enterStep2()
    await act(async () => page.getByTestId('import-source-choose').click())

    await expect.element(page.getByText('Start', { exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Import 1 chapter' })).toBeVisible()
  })

  it('blocks a non-contiguous author manifest with an actionable first missing chapter', async () => {
    authorPreview = {
      ...authorPreview,
      classification: 'conflict',
      nextChapterNumber: undefined,
      firstGapChapterNumber: 1,
      newChapterNumbers: [2],
      chapters: [{ number: 2, title: 'Later', wordCount: 16, disposition: 'new' }],
    }
    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-current-project-name')).toHaveTextContent('当前作品：Current Project')
    await act(async () => page.getByTestId('import-source-choose').click())

    await expect.element(page.getByText(/请从第 1 章开始/)).toBeVisible()
    await expect.element(page.getByRole('button', { name: /导入 1 章/ })).toBeDisabled()
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-prepare-inspection')).toBe(false)
  })

  it('fails closed when the project authority changes after author preview', async () => {
    prepareErrorCode = 'AUTHOR_IMPORT_PREVIEW_STALE'
    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-current-project-name')).toHaveTextContent('当前作品：Current Project')
    await act(async () => page.getByTestId('import-source-choose').click())
    await act(async () => page.getByRole('button', { name: /导入 1 章/ }).click())

    await expect.element(page.getByText('项目或作者原稿清单已变化，请重新选择文件并确认预览。')).toBeVisible()
    expect(startWorkflow).not.toHaveBeenCalled()
    await expect.element(page.getByRole('button', { name: '导入原稿' })).toBeDisabled()
  })

  it('localizes a stale author preview error in English without exposing Chinese main-process text', async () => {
    prepareErrorCode = 'AUTHOR_IMPORT_PREVIEW_STALE'
    await act(async () => useLocaleStore.setState({ locale: 'en-US' }))
    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-current-project-name')).toHaveTextContent('Current book: Current Project')
    await act(async () => page.getByTestId('import-source-choose').click())
    await act(async () => page.getByRole('button', { name: 'Import 1 chapter' }).click())

    await expect.element(page.getByText(
      'The project or author manuscript changed. Select the files again and confirm the preview.',
    )).toBeVisible()
    expect(container.textContent).not.toContain('项目或作者原稿清单已变化')
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('blocks a same-number conflict and lists the actionable chapter number', async () => {
    preparation = {
      classification: 'conflict', newChapterNumbers: [], conflictChapterNumbers: [1],
      duplicateChapterNumbers: [],
    }
    await chooseCurrentSource()
    await act(async () => page.getByRole('button', { name: /提取文风（1 章）/ }).click())

    await expect.element(page.getByText(/以下章节号已有不同参考资料.*1/)).toBeVisible()
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('discovers a failed run after reopen and continues the same persisted run id', async () => {
    const resumable = importRun({ status: 'failed', stage: 'style' })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [resumable]
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('出了意外问题，暂时说不清原因。请再试一次。')
    expect(container.textContent).not.toContain('provider unavailable')
    await act(async () => {
      useWorkflowStore.setState({
        activeRuns: [{
          id: resumable.id,
          projectPath: project.path,
          projectSession: { projectId: project.id, leaseId: project.sessionLease, projectPath: project.path },
          writingLanguage: 'zh-CN', uiLocale: 'zh-CN', type: 'novel_import', title: 'Active import',
          status: 'running', currentStepIndex: 0, createdAt: '2026-01-01', steps: [],
        }],
      })
    })
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '重新开始' })).toBeDisabled()

    await act(async () => useWorkflowStore.setState({ activeRuns: [] }))
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: 'persisted-import' })
  })

  it('导入确实还在跑时：「继续导入」点不了，面板写明在跑的是哪一步和进度', async () => {
    const running = importRun({ status: 'running', stage: 'blueprints', totalChapters: 15, completedChapters: 5 })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [running]
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => {
      useProjectStore.setState({ currentProject: { ...project } as never })
      useWorkflowStore.setState({
        activeRuns: [{
          id: running.id,
          projectPath: project.path,
          projectSession: { projectId: project.id, leaseId: project.sessionLease, projectPath: project.path },
          writingLanguage: 'zh-CN', uiLocale: 'zh-CN', type: 'novel_import', title: 'Active import',
          status: 'running', currentStepIndex: 0, createdAt: '2026-01-01', steps: [],
        }],
      })
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeDisabled()
    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent(/阶段：为缺蓝图的章补蓝图；进度：\d+\/\d+/)
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('offers Continue without Start over for a failed author run after finalized commit', async () => {
    const resumable = importRun({
      id: 'failed-author-postprocess',
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:failed-author-postprocess',
      stage: 'author-postprocess',
      status: 'failed',
      completedBatches: { 'author-commit': ['done'], 'author-publish': ['chapter:1'] },
    })
    durableAuthorChapters[resumable.id] = [1]
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [resumable]
      if (channel === 'db:import-run-list-chapters') return durableAuthorChapterPage(args)
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2('import-purpose-author')

    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('出了意外问题，暂时说不清原因。请再试一次。')
    expect(container.textContent).not.toContain('continuity unavailable')
    await expect.element(page.getByTestId('author-import-continue-guidance'))
      .toHaveTextContent('继续同一导入')
    expect(page.getByRole('button', { name: '重新开始' }).query()).toBeNull()

    await act(async () => page.getByRole('button', { name: '继续导入' }).click())
    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: 'failed-author-postprocess' })
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-restart')).toBe(false)
  })

  it('continues a prepared snapshot without asking for the moved source file again', async () => {
    const prepared = importRun({
      id: 'prepared-after-move',
      status: 'ready',
      stage: 'prepared',
      sourceDisplay: [{ displayName: 'moved-away.txt', mediaType: 'text/plain', size: 20 }],
      progressCompleted: 1,
      progressTotal: 1,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [prepared]
      if (channel === 'dialog:select-novel-files') throw new Error('source file no longer exists')
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    expect(page.getByRole('button', { name: '重新开始' }).query()).toBeNull()
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: 'prepared-after-move' })
    expect(invoke.mock.calls.some(([channel]) => channel === 'dialog:select-novel-files')).toBe(false)
  })

  it('finalizes a fully parsed run after reopen without rereading sources and can retry a conflict', async () => {
    const parsing = importRun({
      id: 'parsed-before-crash',
      stage: 'parsing',
      status: 'ready',
      sourceDisplay: [
        { displayName: 'already-read-a.txt', mediaType: 'text/plain', size: 20 },
        { displayName: 'already-read-b.txt', mediaType: 'text/plain', size: 20 },
      ],
      totalChapters: 2,
      completedChapters: 2,
      completedSources: 2,
      totalSources: 2,
      progressCompleted: 2,
      progressTotal: 2,
    })
    const prepared = importRun({
      id: parsing.id,
      stage: 'prepared',
      status: 'ready',
      sourceDisplay: parsing.sourceDisplay,
      totalChapters: 2,
      manifestChapterCount: 2,
      progressCompleted: 0,
      progressTotal: 2,
    })
    let finalizeAttempts = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [parsing]
      if (channel === 'db:import-run-finalize-parsing') {
        finalizeAttempts += 1
        expect(args[0]).toBe(parsing.id)
        if (finalizeAttempts === 1) {
          return { success: false, failure: { code: 'IMPORT_RUN_SOURCE_OVERLAP' } }
        }
        return {
          success: true,
          preparation: {
            classification: 'new',
            run: prepared,
            newChapterNumbers: [1, 2],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [],
          },
        }
      }
      if (channel === 'dialog:select-novel-files') {
        throw new Error('already parsed sources must not be read again')
      }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    const recoveryCallOffset = invoke.mock.calls.length

    await act(async () => page.getByRole('button', { name: '继续导入' }).click())
    await expect.element(page.getByText('另一个可恢复导入已包含相同来源，请先完成或取消该导入后重试')).toBeVisible()
    expect(startWorkflow).not.toHaveBeenCalled()

    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: parsing.id })
    expect(invoke.mock.calls.some(([channel]) => channel === 'dialog:select-novel-files')).toBe(false)
    expect(invoke.mock.calls.slice(recoveryCallOffset)
      .filter(([channel]) => channel === 'dialog:select-novel-files' || String(channel).startsWith('db:import-run-'))
      .map(([channel]) => channel)).toEqual([
        'db:import-run-finalize-parsing',
        'db:import-run-finalize-parsing',
      ])
  })

  it('shows durable English finalization guidance for an English run while the UI is Chinese', async () => {
    const guidance = 'Another resumable import already contains the same source. Complete or cancel that import, then try again.'
    const parsing = importRun({
      id: 'english-parsed-before-crash',
      locale: 'en-US',
      stage: 'parsing',
      status: 'ready',
      completedSources: 1,
      totalSources: 1,
      progressCompleted: 1,
      progressTotal: 1,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [parsing]
      if (channel === 'db:import-run-finalize-parsing') return { success: false, failure: { code: 'IMPORT_RUN_SOURCE_OVERLAP' } }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => {
      useLocaleStore.setState({ locale: 'zh-CN' })
      useProjectStore.setState({ currentProject: { ...project } as never })
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    await expect.element(page.getByText(guidance)).toBeVisible()
    expect(startWorkflow).not.toHaveBeenCalled()
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:import-run-finalize-parsing'))
      .toHaveLength(1)
  })

  it('reauthorizes a restarted parsing run with its frozen English locale after the UI switches to Chinese', async () => {
    const failedParsing = importRun({
      id: 'failed-parsing', locale: 'en-US', stage: 'parsing', status: 'failed',
      sourceDisplay: [{ displayName: 'retry.txt', mediaType: 'text/plain', size: 20 }],
      completedChapters: 0, totalChapters: 0, progressCompleted: 0, progressTotal: 1,
    })
    const restartedParsing = importRun({
      id: 'restarted-parsing', locale: 'en-US', stage: 'parsing', status: 'ready',
      sourceDisplay: failedParsing.sourceDisplay, completedChapters: 0, totalChapters: 0,
      progressCompleted: 0, progressTotal: 1,
    })
    const preparedRestart = importRun({
      id: 'restarted-parsing', locale: 'en-US', stage: 'prepared', status: 'ready',
      sourceDisplay: failedParsing.sourceDisplay, totalChapters: 2, manifestChapterCount: 2,
      completedChapters: 0, progressCompleted: 1, progressTotal: 1,
    })
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [failedParsing]
      if (channel === 'db:import-run-restart') {
        expect(args[0]).toBe('failed-parsing')
        return { success: true, run: restartedParsing }
      }
      if (channel === 'dialog:select-novel-files') return {
        success: true,
        preparation: {
          classification: 'new', run: preparedRestart, newChapterNumbers: [1, 2],
          conflictChapterNumbers: [], duplicateChapterNumbers: [],
        },
      }
      if (channel === 'db:import-run-configure-options') {
        return { success: true, run: { ...preparedRestart, ...(args[1] as Record<string, unknown>) } }
      }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => {
      useLocaleStore.setState({ locale: 'zh-CN' })
      useProjectStore.setState({ currentProject: { ...project } as never })
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await act(async () => page.getByRole('button', { name: '重新开始' }).click())

    await expect.element(page.getByText(/共 2 章/)).toBeVisible()
    const selectionCall = invoke.mock.calls.find(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCall?.[1]).toMatchObject({
      runId: 'restarted-parsing', purpose: 'reference', locale: 'en-US',
    })
    expect(startWorkflow).not.toHaveBeenCalled()

    await act(async () => page.getByRole('button', { name: /开始拆解（2 章）/ }).click())
    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: 'restarted-parsing', uiLocale: 'en-US' })
  })

  it('ignores a parsing restart response after the current project session changes', async () => {
    const failedParsing = importRun({ id: 'stale-parsing', stage: 'parsing', status: 'failed' })
    const restart = deferred<{ success: boolean; run: ImportRunSnapshot }>()
    let listCalls = 0
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return listCalls++ === 0 ? [failedParsing] : []
      if (channel === 'db:import-run-restart') return restart.promise
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await act(async () => page.getByRole('button', { name: '重新开始' }).click())
    await vi.waitFor(() => expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-restart')).toBe(true))
    await act(async () => useProjectStore.setState({
      currentProject: {
        ...project,
        id: 'replacement-project', sessionLease: 'lease-replacement', path: 'C:\\novels\\replacement',
      } as never,
    }))
    restart.resolve({
      success: true,
      run: importRun({ id: 'stale-restarted', stage: 'parsing', status: 'ready' }),
    })
    await act(async () => { await Promise.resolve() })

    expect(invoke.mock.calls.some(([channel]) => channel === 'dialog:select-novel-files')).toBe(false)
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('shows parsing, global, and style recovery progress from each persisted stage unit', async () => {
    const parsing = importRun({
      id: 'parsing-progress', stage: 'parsing', status: 'failed',
      sourceDisplay: [{ displayName: 'parsing.txt', mediaType: 'text/plain', size: 20 }],
      completedChapters: 0, totalChapters: 8, progressCompleted: 2, progressTotal: 4,
    })
    const global = importRun({
      id: 'global-progress', stage: 'global', status: 'failed',
      sourceDisplay: [{ displayName: 'global.txt', mediaType: 'text/plain', size: 20 }],
      completedChapters: 8, totalChapters: 8, progressCompleted: 0, progressTotal: 1,
    })
    const style = importRun({
      id: 'style-progress', stage: 'style', status: 'failed',
      sourceDisplay: [{ displayName: 'style.txt', mediaType: 'text/plain', size: 20 }],
      completedChapters: 3, totalChapters: 8, progressCompleted: 1, progressTotal: 1,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [parsing, global, style]
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await expect.element(page.getByTestId('import-resumable-choice-parsing-progress')).toHaveTextContent('2/4')
    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('进度：2/4')
    await act(async () => page.getByTestId('import-resumable-choice-global-progress').click())
    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('进度：0/1')
    await act(async () => page.getByTestId('import-resumable-choice-style-progress').click())
    await expect.element(page.getByTestId('import-resumable-run')).toHaveTextContent('进度：1/1')
  })

  it('lists two unfinished runs and reauthorizes the parsing run the user selects', async () => {
    const first = importRun({
      id: 'first-run',
      sourceDisplay: [{ displayName: '星河.txt', mediaType: 'text/plain', size: 20 }],
      status: 'failed',
      stage: 'style',
    })
    const second = importRun({
      id: 'second-run',
      sourceDisplay: [{ displayName: '雨城.txt', mediaType: 'text/plain', size: 40 }],
      status: 'failed',
      stage: 'parsing',
      completedChapters: 3,
      totalChapters: 8,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [first, second]
      if (channel === 'dialog:select-novel-files') return {
        success: true,
        preparation: {
          classification: 'new', run: { ...second, status: 'ready', stage: 'knowledge' },
          newChapterNumbers: [1], conflictChapterNumbers: [], duplicateChapterNumbers: [],
        },
      }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await expect.element(page.getByTestId('import-resumable-runs')).toBeVisible()
    await expect.element(page.getByText('星河.txt', { exact: true })).toBeVisible()
    await expect.element(page.getByText('雨城.txt', { exact: true })).toBeVisible()
    await act(async () => page.getByTestId('import-resumable-choice-second-run').click())
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    const selectionCall = invoke.mock.calls.find(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCall?.[1]).toMatchObject({ runId: 'second-run', purpose: 'reference' })
    expect(startWorkflow).not.toHaveBeenCalled()
    await expect.element(page.getByText(/共 8 章/)).toBeVisible()
  })

  it('lists two unfinished runs in English and restarts the run the user selects', async () => {
    const first = importRun({
      id: 'first-run',
      locale: 'en-US',
      sourceDisplay: [{ displayName: 'stars.txt', mediaType: 'text/plain', size: 20 }],
      status: 'failed',
      stage: 'global',
    })
    const second = importRun({
      id: 'second-run',
      locale: 'en-US',
      sourceDisplay: [{ displayName: 'rain.txt', mediaType: 'text/plain', size: 40 }],
      status: 'cancelled',
      stage: 'blueprints',
    })
    const restarted = importRun({ id: 'restarted-second', locale: 'en-US', status: 'ready' })
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [first, second]
      if (channel === 'db:import-run-restart') {
        expect(args[0]).toBe('second-run')
        return { success: true, run: restarted }
      }
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => {
      useLocaleStore.setState({ locale: 'en-US' })
      useProjectStore.setState({ currentProject: { ...project } as never })
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await expect.element(page.getByText('Resumable import', { exact: true })).toBeVisible()
    await expect.element(page.getByText('stars.txt', { exact: true })).toBeVisible()
    await expect.element(page.getByText('rain.txt', { exact: true })).toBeVisible()
    await act(async () => page.getByTestId('import-resumable-choice-second-run').click())
    await act(async () => page.getByRole('button', { name: 'Start over' }).click())

    expect(startWorkflow).toHaveBeenCalledOnce()
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({ runId: 'restarted-second', uiLocale: 'en-US' })
  })
})

describe('新外壳里的导入对话框', () => {
  async function chooseReferenceSample(interfaceLocale: 'zh-CN' | 'en-US' | 'ja-JP', width: number, intent: 'import-intent-style-only' | 'import-purpose-reference') {
    const { innerWidth, innerHeight } = window
    onTestFinished(() => page.viewport(innerWidth, innerHeight))
    await page.viewport(width, 800)
    await act(async () => root.render(<div />))
    useLocaleStore.setState({ interfaceLocale, locale: interfaceLocale === 'zh-CN' ? 'zh-CN' : 'en-US' })
    await act(async () => root.render(<div className="paper-ink" lang={interfaceLocale}><ImportNovelDialog open onClose={vi.fn()} /></div>))
    await enterStep2(intent)
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
  }

  async function expectReadableFooter() {
    const note = page.getByTestId('reference-cost-estimate').element()
    const footer = note.closest('.pi-dialog-foot')!
    const buttons = [...footer.querySelectorAll('button')]
    expect(buttons).toHaveLength(3)
    await document.fonts.ready
    expect(note.scrollWidth).toBeLessThanOrEqual(note.clientWidth)
    expect(note.scrollHeight).toBeLessThanOrEqual(note.clientHeight)
    expect(footer.scrollWidth).toBeLessThanOrEqual(footer.clientWidth)
    const bounds = footer.getBoundingClientRect()
    const rect = note.getBoundingClientRect()
    for (const word of note.textContent!.matchAll(/[a-zA-Z]+/g)) {
      const range = document.createRange()
      range.setStart(note.firstChild!, word.index)
      range.setEnd(note.firstChild!, word.index + word[0].length)
      expect.soft(range.getClientRects().length, `${rect.width}px · ${word[0]}`).toBe(1)
    }
    for (const button of buttons) {
      const box = button.getBoundingClientRect()
      expect(box.left).toBeGreaterThanOrEqual(bounds.left)
      expect(box.right).toBeLessThanOrEqual(bounds.right)
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth)
      expect(button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))).toBe(true)
      expect(rect.right <= box.left || rect.left >= box.right || rect.bottom <= box.top || rect.top >= box.bottom).toBe(true)
    }
  }

  it.each([
    ['zh-CN', 1280, '预计调用模型 1 次 · 约 '],
    ['en-US', 1440, 'Est. 1 model call · ~'],
    ['ja-JP', 900, 'モデル呼び出し目安 1回 · 約'],
  ] as const)('只学文风底栏显示完整调用次数和估算量，操作按钮不重叠（%s，%i）', async (interfaceLocale, width, prefix) => {
    await chooseReferenceSample(interfaceLocale, width, 'import-intent-style-only')
    const estimate = page.getByTestId('reference-cost-estimate')
    const tokens = estimateStyleAnalysisTokens({ totalWords: 16, chapterCount: 1, writingLanguage: 'zh-CN' })
    await expect.element(estimate).toHaveTextContent(prefix + formatKTokens(tokens))
    await expectReadableFooter()
  })

  it('英文拆解多章参考书时，估算和仅索引说明不挤压操作按钮', async () => {
    const chapterCount = 1200
    preparation = {
      classification: 'new',
      run: importRun({ totalChapters: chapterCount, manifestChapterCount: chapterCount, manifestWordCount: 3600000 }),
      newChapterNumbers: Array.from({ length: chapterCount }, (_, i) => i + 1),
      duplicateChapterNumbers: [], conflictChapterNumbers: [],
    }
    await chooseReferenceSample('en-US', 1280, 'import-purpose-reference')
    const estimate = page.getByTestId('reference-cost-estimate')
    const start = page.getByRole('button', { name: 'Start breakdown (1200 chapters)' })
    await expect.element(start).toBeEnabled()
    await expect.element(estimate).toHaveTextContent(/Est\. 1 model call · ~/)
    await expectReadableFooter()
    await act(async () => page.getByText('Writing style & rhythm').click())
    await act(async () => page.getByText('Reference lookup material').click())
    await expect.element(estimate).toHaveTextContent('Index only, no generation model calls')
    await expect.element(start).toBeEnabled()
    await expectReadableFooter()
    await page.viewport(480, 800)
    await expectReadableFooter()
  })

  it('同屏只有一个上墨的主按钮：步骤一三选一单选卡片，步骤二目标分段与可续导入次按钮', async () => {
    await act(async () => root.render(<div className="paper-ink"><ImportNovelDialog open onClose={vi.fn()} /></div>))
    expect([...document.querySelectorAll('[role="dialog"] .pi-btn--primary')].map(button => button.textContent)).toEqual(['下一步'])
    await act(async () => root.render(<div />))
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [importRun({ id: 'first-run', status: 'failed' }), importRun({ id: 'second-run', status: 'failed' })]
      if (channel === 'db:project-core-get') return null
      if (channel === 'db:blueprint-get-all') return []
      return { success: true }
    })
    await act(async () => root.render(<div className="paper-ink"><ImportNovelDialog open onClose={vi.fn()} /></div>))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-runs')).toBeVisible()
    const dialog = document.querySelector('[role="dialog"]')!
    expect([...dialog.querySelectorAll('.pi-btn--primary')].map(button => button.textContent)).toEqual(['开始拆解'])
    const toggles = [...dialog.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
    expect(toggles.map(button => [button.dataset.testid, button.getAttribute('aria-pressed')])).toEqual([
      ['import-resumable-choice-first-run', 'true'],
      ['import-resumable-choice-second-run', 'false'],
      ['import-target-new', 'false'],
      ['import-target-current', 'true'],
    ])
    const pressed = getComputedStyle(page.getByTestId('import-target-current').element())
    const raised = getComputedStyle(page.getByTestId('import-target-new').element())
    expect(pressed.backgroundColor).not.toBe(raised.backgroundColor)
    await page.screenshot({ path: '../../../../.runtime/rdx3-shots/import-dialog-stage.png' })
  })

  const INK = {
    light: { layer: 'rgb(255, 254, 251)', accent: 'rgb(44, 74, 140)' },
    dark: { layer: 'rgb(29, 29, 34)', accent: 'rgb(169, 190, 240)' },
  }

  it.each(['light', 'dark'] as const)('选中项有单选勾选和强调色边线，边线对底色不低于 3:1，文字不低于 4.5:1（%s）', async (theme) => {
    const restore = useThemeStore.getState()
    useThemeStore.setState({ resolvedTheme: theme })
    try {
      await act(async () => root.render(<div />))
      await act(async () => root.render(<div className="paper-ink" data-theme={theme}><ImportNovelDialog open onClose={vi.fn()} /></div>))
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      const layer = getComputedStyle(dialog).backgroundColor
      const on = page.getByTestId('import-intent-style-only').element()
      const off = page.getByTestId('import-purpose-author').element()
      const style = getComputedStyle(on)
      const fill = composite(style.backgroundColor, layer)
      const accentRing = style.boxShadow.match(/rgb\([^)]+\)/)?.[0] ?? ''
      expect({
        layer,
        ring: accentRing,
        checked: on.querySelector<HTMLInputElement>('input[type="radio"]')?.checked ?? false,
        offChecked: off.querySelector<HTMLInputElement>('input[type="radio"]')?.checked ?? true,
        edge: contrast(accentRing, layer) >= 3,
        text: contrast(style.color, fill) >= 4.5,
      }).toEqual({ layer: INK[theme].layer, ring: INK[theme].accent, checked: true, offChecked: false, edge: true, text: true })
      await page.screenshot({ path: `../../../../.runtime/rdx3-shots/import-dialog-selected-${theme}.png` })
    } finally {
      useThemeStore.setState(restore, true)
    }
  })
})

describe('导入预览的字数单位跟作品写作语言走', () => {
  it.each([
    ['en-US', 'zh-CN', 'zh-CN', '选择…', [/80,000 词/, /^平均每章 16 词$/, /^10 词$/]],
    ['zh-CN', 'en-US', 'en-US', 'Choose…', [/80,000 characters/, /^Average 16 characters\/chapter$/, /^10 characters$/]],
    ['zh-CN', 'ja-JP', 'en-US', '選択…', [/80,000字/, /^平均16字\/章$/, /^10字$/]],
  ] as const)('%s 作品在 %s 界面', async (writingLanguage, interfaceLocale, locale, choose, shown) => {
    useProjectStore.setState({ currentProject: { ...project, novelConfig: { ...project.novelConfig, writingLanguage } } as never })
    useLocaleStore.setState({ interfaceLocale, locale })
    preparation = {
      classification: 'new', newChapterNumbers: [1], duplicateChapterNumbers: [], conflictChapterNumbers: [],
      inspection: {
        inspectionId: 'unit-preview', purpose: 'reference', sourceCount: 1, sourceDisplayNames: ['a.txt'],
        chapterCount: 5_000, totalWords: 80_000, totalBytes: 90_000, previewRemaining: 4_999,
        preview: [{ number: 1, title: 'One', wordCount: 10, targetStatus: 'new' }],
      },
    }
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByRole('button', { name: choose, exact: true }).click())
    for (const pattern of shown) await expect.element(page.getByText(pattern)).toBeVisible()
  })

  it('切换到另一种写作语言的作品后，已有预览仍按被检查作品的单位显示', async () => {
    useProjectStore.setState({ currentProject: { ...project, novelConfig: { ...project.novelConfig, writingLanguage: 'en-US' } } as never })
    useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
    preparation = {
      classification: 'new', newChapterNumbers: [1], duplicateChapterNumbers: [], conflictChapterNumbers: [],
      inspection: {
        inspectionId: 'unit-preview-switch', purpose: 'reference', sourceCount: 1, sourceDisplayNames: ['a.txt'],
        chapterCount: 1, totalWords: 10, totalBytes: 90, previewRemaining: 0,
        preview: [{ number: 1, title: 'One', wordCount: 10, targetStatus: 'new' }],
      },
    }
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByRole('button', { name: '选择…', exact: true }).click())
    await expect.element(page.getByText('平均每章 10 词', { exact: true })).toBeVisible()
    await act(async () => useProjectStore.setState({ currentProject: { ...project, novelConfig: { ...project.novelConfig, writingLanguage: 'zh-CN' } } as never }))
    await expect.element(page.getByText('平均每章 10 词', { exact: true })).toBeVisible()
  })

  it('在选文件挂起期间切换意图会作废旧响应，不会按旧意图启动', async () => {
    let resolveSelection: ((value: unknown) => void) | undefined
    invoke.mockImplementation((channel: string) => {
      if (channel === 'dialog:select-novel-files') {
        return new Promise(resolve => { resolveSelection = resolve })
      }
      if (channel === 'db:import-run-list-resumable') return Promise.resolve([])
      return Promise.resolve({ success: true })
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
    await enterStep2('import-purpose-reference')

    await act(async () => {
      resolveSelection?.({
        success: true,
        preparation: {
          classification: 'new',
          run: importRun({ id: 'stale-style-only', stage: 'prepared', status: 'ready', styleOnly: true }),
          newChapterNumbers: [1],
          conflictChapterNumbers: [],
          duplicateChapterNumbers: [],
          inspection: {
            inspectionId: 'stale-style-only',
            purpose: 'reference',
            sourceCount: 1,
            sourceDisplayNames: ['stale.txt'],
            chapterCount: 1,
            totalWords: 1200,
            totalBytes: 3600,
            preview: [{ number: 1, title: '第一章', wordCount: 1200, targetStatus: 'new' }],
            previewRemaining: 0,
          },
        },
      })
    })

    const primary = document.querySelector<HTMLButtonElement>('[role="dialog"] .pi-btn--primary')!
    expect(primary.disabled).toBe(true)
    expect(document.body.textContent).not.toContain('stale.txt')
  })

  it('在选文件挂起期间切换意图或目标时立即清除加载态，恢复选文件按钮可用', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined
    invoke.mockImplementation((channel: string) => {
      if (channel === 'dialog:select-novel-files') {
        return new Promise(resolve => { resolveFirst = resolve })
      }
      if (channel === 'db:import-run-list-resumable') return Promise.resolve([])
      return Promise.resolve({ success: true })
    })
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByTestId('import-source-choose')).toBeDisabled()

    await enterStep2('import-purpose-reference')
    await expect.element(page.getByTestId('import-source-choose')).toBeEnabled()

    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByTestId('import-source-choose')).toBeDisabled()
    await act(async () => page.getByTestId('import-target-new').click())
    await expect.element(page.getByTestId('import-source-choose')).toBeEnabled()

    await act(async () => { resolveFirst?.(null) })
    await expect.element(page.getByTestId('import-source-choose')).toBeEnabled()
  })

  it('初始拆章被判 exact-duplicate 后勾选新模块时，会按完整解析结果重新准备并启动任务', async () => {
    const repreparedRun = importRun({
      id: 'reprepared-bp-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'prepared',
      status: 'ready',
      totalChapters: 2,
      manifestChapterCount: 2,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'dialog:select-novel-files') {
        return {
          success: true,
          inspection: {
            inspectionId: 'insp-reclassify-1',
            purpose: 'reference',
            sourceCount: 1,
            sourceDisplayNames: ['ref.txt'],
            chapterCount: 2,
            totalWords: 4000,
            totalBytes: 12000,
            preview: [
              { number: 1, title: '第一章', wordCount: 2000 },
              { number: 2, title: '第二章', wordCount: 2000 },
            ],
            previewRemaining: 0,
          },
          preparation: {
            classification: 'exact-duplicate',
            run: undefined,
            newChapterNumbers: [],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [1, 2],
            inspection: {
              inspectionId: 'dup-1',
              purpose: 'reference',
              sourceCount: 1,
              sourceDisplayNames: ['ref.txt'],
              chapterCount: 2,
              totalWords: 4000,
              totalBytes: 12000,
              preview: [
                { number: 1, title: '第一章', wordCount: 2000, targetStatus: 'duplicate' },
                { number: 2, title: '第二章', wordCount: 2000, targetStatus: 'duplicate' },
              ],
              previewRemaining: 0,
            },
          },
        }
      }
      if (channel === 'db:import-run-prepare-inspection') {
        return {
          success: true,
          preparation: {
            classification: 'new',
            run: repreparedRun,
            newChapterNumbers: [1, 2],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [],
          },
        }
      }
      return { success: true }
    })

    await enterStep2('import-purpose-reference')
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByText(/共 2 章/)).toBeVisible()

    await act(async () => page.getByText('逐章细纲样本').click())
    await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] .pi-btn--primary')!.click())

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-prepare-inspection',
        expect.objectContaining({
          inspectionId: 'insp-reclassify-1',
          purpose: 'reference',
          referenceIsolated: true,
          skipBlueprints: false,
        }),
        project.path,
        expect.objectContaining({ projectId: project.id }),
      )
    })
    await vi.waitFor(() => expect(startWorkflow).toHaveBeenCalledOnce())
  })

  it('带显式断点上下文打开弹窗时自动切到对应意图并预选该断点', async () => {
    const refRun = importRun({
      id: 'ref-parsing-1',
      purpose: 'reference',
      stage: 'parsing',
      status: 'failed',
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 100 }],
    })
    const authorRun = importRun({
      id: 'author-parsing-2',
      purpose: 'author-manuscript',
      stage: 'parsing',
      status: 'failed',
      sourceDisplay: [{ displayName: '我的原稿.txt', mediaType: 'text/plain', size: 100 }],
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [refRun, authorRun]
      return { success: true }
    })
    await act(async () => {
      useLayoutStore.getState().openImportNovel({ runId: 'author-parsing-2', purpose: 'author-manuscript' })
    })
    await act(async () => root.render(<div className="paper-ink"><ImportNovelDialog open={false} onClose={vi.fn()} /></div>))
    await act(async () => root.render(<div className="paper-ink"><ImportNovelDialog open onClose={vi.fn()} /></div>))

    await expect.element(page.getByTestId('import-resumable-choice-author-parsing-2')).toBeVisible()
    expect(page.getByTestId('import-resumable-choice-author-parsing-2').element().getAttribute('aria-pressed')).toBe('true')
    useLayoutStore.getState().closeImportNovel()
  })

  it('恢复只建参考知识库的断点时会还原模块勾选，重新授权保留原模块且不覆盖后续手动修改', async () => {
    const knowledgeOnlyRun = importRun({
      id: 'ref-knowledge-only-parsing',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: false,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'parsing',
      status: 'failed',
      sourceDisplay: [{ displayName: '知识参考书.txt', mediaType: 'text/plain', size: 100 }],
      unfinishedSourceDisplay: [{ displayName: '知识参考书.txt', mediaType: 'text/plain', size: 100 }],
      completedSources: 0,
      totalSources: 1,
      progressCompleted: 0,
      progressTotal: 1,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [knowledgeOnlyRun]
      if (channel === 'dialog:select-novel-files') {
        return {
          success: true,
          preparation: {
            classification: 'new',
            run: { ...knowledgeOnlyRun, stage: 'prepared', status: 'ready' },
            newChapterNumbers: [1],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [],
          },
        }
      }
      return { success: true }
    })

    await act(async () => {
      useLayoutStore.getState().openImportNovel({
        runId: knowledgeOnlyRun.id,
        purpose: 'reference',
        styleOnly: false,
      })
    })
    await act(async () => root.render(<div className="paper-ink"><ImportNovelDialog open={false} onClose={vi.fn()} /></div>))
    await act(async () => root.render(<div className="paper-ink"><ImportNovelDialog open onClose={vi.fn()} /></div>))

    await expect.element(page.getByTestId('import-resumable-choice-ref-knowledge-only-parsing')).toBeVisible()
    const styleBox = page.getByRole('checkbox', { name: /文风与节奏/ })
    const knowledgeBox = page.getByRole('checkbox', { name: /设定查阅资料/ })
    await expect.element(styleBox).not.toBeChecked()
    await expect.element(knowledgeBox).toBeChecked()

    await act(async () => page.getByRole('button', { name: '继续导入' }).click())
    const selectionCall = invoke.mock.calls.find(([channel]) => channel === 'dialog:select-novel-files')
    expect(selectionCall?.[1]).toMatchObject({
      runId: knowledgeOnlyRun.id,
      purpose: 'reference',
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: false,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
    })
    useLayoutStore.getState().closeImportNovel()
  })

  it('点击失败拆解参考书断点的重新开始时，保留原模块与隔离标志，不会退化成仅提取文风', async () => {
    const failedDecompose = importRun({
      id: 'failed-decompose-1',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
      stage: 'global',
      status: 'failed',
      sourceDisplay: [{ displayName: '参考长篇.txt', mediaType: 'text/plain', size: 200 }],
    })
    const restartedSnapshot = { ...failedDecompose, id: 'restarted-decompose-2', status: 'ready' as const }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [failedDecompose]
      if (channel === 'db:import-run-restart') return { success: true, run: restartedSnapshot }
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-choice-failed-decompose-1')).toBeVisible()
    await expect.element(page.getByRole('checkbox', { name: /宏观结构与设定/ })).toBeChecked()
    await expect.element(page.getByRole('checkbox', { name: /逐章细纲样本/ })).toBeChecked()
    await expect.element(page.getByRole('checkbox', { name: /文风与节奏/ })).not.toBeChecked()

    await act(async () => page.getByRole('button', { name: '重新开始' }).click())
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-restart',
        'failed-decompose-1',
        expect.any(String),
        project.path,
        {
          styleOnly: false,
          referenceIsolated: true,
          skipKnowledge: true,
          skipStyle: true,
          skipGlobal: false,
          skipBlueprints: false,
        },
        expect.objectContaining({ projectId: project.id }),
      )
    })
    await vi.waitFor(() => expect(startWorkflow).toHaveBeenCalledOnce())
  })

  it('对已准备的 resumable 运行调整模块时直接更新原运行配置，保留完整来源而非新建部分检查', async () => {
    const existingPrepared = importRun({
      id: 'resumable-full-sources-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'prepared',
      status: 'ready',
      totalChapters: 2,
      manifestChapterCount: 2,
      sourceDisplay: [
        { displayName: 'a.txt', mediaType: 'text/plain', size: 100 },
        { displayName: 'b.txt', mediaType: 'text/plain', size: 100 },
      ],
    })
    const configuredRun = { ...existingPrepared, skipBlueprints: false }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'dialog:select-novel-files') {
        return {
          success: true,
          inspection: {
            inspectionId: 'insp-resumable-1',
            purpose: 'reference',
            sourceCount: 2,
            sourceDisplayNames: ['a.txt', 'b.txt'],
            chapterCount: 2,
            totalWords: 4000,
            totalBytes: 12000,
            preview: [{ number: 1, title: '第一章', wordCount: 2000 }],
            previewRemaining: 1,
          },
          preparation: {
            classification: 'resumable',
            run: existingPrepared,
            newChapterNumbers: [],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [1, 2],
          },
        }
      }
      if (channel === 'db:import-run-configure-options') {
        return { success: true, run: configuredRun }
      }
      return { success: true }
    })

    await enterStep2('import-purpose-reference')
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())
    await expect.element(page.getByText(/共 2 章/)).toBeVisible()

    await act(async () => page.getByText('逐章细纲样本').click())
    await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] .pi-btn--primary')!.click())

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-configure-options',
        'resumable-full-sources-run',
        expect.objectContaining({
          referenceIsolated: true,
          skipBlueprints: false,
        }),
        project.path,
        expect.objectContaining({ projectId: project.id }),
      )
    })
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-prepare-inspection')).toBe(false)
    await vi.waitFor(() => expect(startWorkflow).toHaveBeenCalledOnce())
  })

  it('取消勾选全部参考书拆解模块时会禁用继续和重新开始，绝不静默执行已取消的模块', async () => {
    const failedIsolated = importRun({
      id: 'isolated-uncheck-all',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'style',
      status: 'failed',
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 200 }],
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [failedIsolated]
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-choice-isolated-uncheck-all')).toBeVisible()

    await act(async () => page.getByText('文风与节奏').click())
    await expect.element(page.getByTestId('import-resumable-option-conflict')).toHaveTextContent('请至少勾选一个拆解模块')
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '重新开始' })).toBeDisabled()
    await expect.element(page.getByTestId('import-source-choose')).toBeDisabled()
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-restart')).toBe(false)
    expect(invoke.mock.calls.some(([channel]) => channel === 'dialog:select-novel-files')).toBe(false)
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('将已隔离的参考书拆解断点切为仅学文风时阻止重启并给出明确说明，不触发蓝图调用或半途失败', async () => {
    const failedIsolated = importRun({
      id: 'isolated-bp-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'failed',
      sourceDisplay: [{ displayName: '蓝图参考.txt', mediaType: 'text/plain', size: 200 }],
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [failedIsolated]
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-choice-isolated-bp-run')).toBeVisible()

    await enterStep2('import-intent-style-only')
    await expect.element(page.getByTestId('import-resumable-option-conflict'))
      .toHaveTextContent('参考书拆解不能改为仅学文风，请选参考书拆解或新建导入。')
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '重新开始' })).toBeDisabled()
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:import-run-restart')).toBe(false)
    expect(invoke.mock.calls.some(([channel]) => channel === 'dialog:select-novel-files')).toBe(false)
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('恢复旧版本非隔离参考书断点时会切回参考书拆解意图并提示原补全空设定行为', async () => {
    const legacyCheckpoint = importRun({
      id: 'legacy-fill-empty-run',
      purpose: 'reference',
      skipKnowledge: false,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
      stage: 'global',
      status: 'failed',
      sourceDisplay: [{ displayName: '旧版参考书.txt', mediaType: 'text/plain', size: 300 }],
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [legacyCheckpoint]
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-choice-legacy-fill-empty-run')).toBeVisible()

    await expect.element(page.getByRole('heading', { name: '拆解参考书' })).toBeVisible()
    await expect.element(page.getByRole('checkbox', { name: /设定查阅资料/ })).toBeChecked()
    await expect.element(page.getByRole('checkbox', { name: /宏观结构与设定/ })).toBeChecked()
    await expect.element(page.getByRole('checkbox', { name: /逐章细纲样本/ })).not.toBeChecked()
    await expect.element(page.getByTestId('import-legacy-checkpoint-note'))
      .toHaveTextContent('该历史任务创建于旧版本，将继续按原方式补全空设定。')
  })

  it('在先前的选文件解析尚未返回时切换断点，会作废过期的解析结果且不覆写当前配置', async () => {
    const pendingSelection = deferred<{
      success: boolean
      preparation: ImportRunPreparationResult
    }>()
    const styleOnlyParsing = importRun({
      id: 'style-parsing-pending',
      purpose: 'reference',
      styleOnly: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'parsing',
      status: 'failed',
      sourceDisplay: [{ displayName: 'style-book.txt', mediaType: 'text/plain', size: 120 }],
      unfinishedSourceDisplay: [{ displayName: 'style-book.txt', mediaType: 'text/plain', size: 120 }],
      completedSources: 0,
      totalSources: 1,
      progressCompleted: 0,
      progressTotal: 1,
    })
    const isolatedGlobal = importRun({
      id: 'isolated-global-target',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: true,
      stage: 'prepared',
      status: 'ready',
      sourceDisplay: [{ displayName: 'global-book.txt', mediaType: 'text/plain', size: 220 }],
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [styleOnlyParsing, isolatedGlobal]
      if (channel === 'dialog:select-novel-files') return pendingSelection.promise
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-choice-style-parsing-pending')).toBeVisible()
    await expect.element(page.getByTestId('import-resumable-choice-isolated-global-target')).toBeVisible()

    await act(async () => page.getByRole('button', { name: '继续导入' }).click())
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'dialog:select-novel-files',
        expect.objectContaining({ runId: 'style-parsing-pending', styleOnly: true }),
        expect.objectContaining({ projectId: project.id }),
      )
    })

    await act(async () => page.getByTestId('import-resumable-choice-isolated-global-target').click())
    await expect.element(page.getByRole('heading', { name: '拆解参考书' })).toBeVisible()
    await expect.element(page.getByRole('checkbox', { name: /宏观结构与设定/ })).toBeChecked()

    await act(async () => {
      pendingSelection.resolve({
        success: true,
        preparation: {
          classification: 'new',
          run: importRun({ id: 'style-parsing-pending', styleOnly: true, stage: 'prepared', status: 'ready' }),
          newChapterNumbers: [1],
          conflictChapterNumbers: [],
          duplicateChapterNumbers: [],
        },
      })
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('共 1 章')
    await expect.element(page.getByRole('heading', { name: '拆解参考书' })).toBeVisible()
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('对 prepared 断点与全解析 parsing 断点调整模块后点击继续导入，会先更新配置再启动运行', async () => {
    const preparedIsolated = importRun({
      id: 'prepared-editable-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'prepared',
      status: 'ready',
      sourceDisplay: [{ displayName: 'prepared.txt', mediaType: 'text/plain', size: 150 }],
    })
    const fullyParsedRun = importRun({
      id: 'fully-parsed-editable-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'parsing',
      status: 'ready',
      completedSources: 1,
      totalSources: 1,
      progressCompleted: 1,
      progressTotal: 1,
      sourceDisplay: [{ displayName: 'parsed.txt', mediaType: 'text/plain', size: 180 }],
    })
    const finalizedPrepared = { ...fullyParsedRun, stage: 'prepared' as const, status: 'ready' as const }
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [preparedIsolated, fullyParsedRun]
      if (channel === 'db:import-run-finalize-parsing') {
        const [, , options] = args as [string, string, Record<string, boolean> | undefined]
        return {
          success: true,
          preparation: {
            classification: 'new',
            run: options ? { ...finalizedPrepared, ...options } : finalizedPrepared,
            newChapterNumbers: [1],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [],
          },
        }
      }
      if (channel === 'db:import-run-configure-options') {
        const [runId, options] = args as [string, Record<string, boolean>]
        const base = runId === preparedIsolated.id ? preparedIsolated : finalizedPrepared
        return { success: true, run: { ...base, ...options } }
      }
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-choice-prepared-editable-run')).toBeVisible()

    await act(async () => page.getByText('逐章细纲样本').click())
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-configure-options',
        'prepared-editable-run',
        expect.objectContaining({
          referenceIsolated: true,
          skipStyle: false,
          skipBlueprints: false,
        }),
        project.path,
        expect.objectContaining({ projectId: project.id }),
      )
    })
    await vi.waitFor(() => expect(startWorkflow).toHaveBeenCalledTimes(1))

    await act(async () => page.getByTestId('import-resumable-choice-fully-parsed-editable-run').click())
    await act(async () => page.getByText('宏观结构与设定').click())
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-finalize-parsing',
        'fully-parsed-editable-run',
        project.path,
        expect.objectContaining({
          referenceIsolated: true,
          skipStyle: false,
          skipGlobal: false,
        }),
        expect.objectContaining({ projectId: project.id }),
      )
    })
    await vi.waitFor(() => expect(startWorkflow).toHaveBeenCalledTimes(2))
    expect(invoke.mock.calls.filter(([channel, runId]) => (
      channel === 'db:import-run-configure-options' && runId === 'fully-parsed-editable-run'
    ))).toHaveLength(0)
  })

  it('在已开始执行的锁定断点上修改模块时会禁用继续导入并提示改点重新开始，还原后重新可用', async () => {
    const lockedRun = importRun({
      id: 'locked-stage-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'style',
      status: 'failed',
      sourceDisplay: [{ displayName: 'locked.txt', mediaType: 'text/plain', size: 200 }],
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [lockedRun]
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('import-resumable-choice-locked-stage-run')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeEnabled()

    await act(async () => page.getByText('逐章细纲样本').click())
    await expect.element(page.getByTestId('import-resumable-option-conflict'))
      .toHaveTextContent('修改模块后请点「重新开始」，继续仅沿用原配置。')
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '重新开始' })).toBeEnabled()

    await act(async () => useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' }))
    await expect.element(page.getByTestId('import-resumable-option-conflict'))
      .toHaveTextContent('Start over to apply module edits; Continue keeps saved options.')
    await expect.element(page.getByRole('button', { name: 'Continue import' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: 'Start over' })).toBeEnabled()

    await act(async () => useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' }))
    await act(async () => page.getByText('逐章细纲样本').click())
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeEnabled()
    expect(container.querySelector('[data-testid="import-resumable-option-conflict"]')).toBeNull()
  })

  it('仅勾选参考知识索引时不显示 0K/0 次调用，重复点击已选导入卡片不清空预览，且卡片继承纸墨字体', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'dialog:select-novel-files') {
        return {
          success: true,
          inspection: {
            inspectionId: 'insp-kb-only',
            purpose: 'reference',
            sourceCount: 1,
            sourceDisplayNames: ['kb.txt'],
            chapterCount: 6,
            totalWords: 18000,
            totalBytes: 54000,
            preview: [{ number: 1, title: '第一章', wordCount: 3000 }],
            previewRemaining: 5,
          },
          preparation: {
            classification: 'new',
            run: importRun({
              id: 'kb-only-run',
              purpose: 'reference',
              referenceIsolated: true,
              skipKnowledge: false,
              skipStyle: true,
              skipGlobal: true,
              skipBlueprints: true,
              stage: 'prepared',
              status: 'ready',
              totalChapters: 6,
            }),
            newChapterNumbers: [1, 2, 3, 4, 5, 6],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [],
          },
        }
      }
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await act(async () => page.getByTestId('import-purpose-reference').click())

    const activeCard = page.getByTestId('import-purpose-reference').element() as HTMLElement
    expect(getComputedStyle(activeCard).fontFamily).toBe(getComputedStyle(activeCard.parentElement!).fontFamily)

    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())

    await act(async () => page.getByText('文风与节奏').click())
    await act(async () => page.getByText('设定查阅资料').click())
    await act(async () => page.getByTestId('import-source-choose').click())

    await expect.element(page.getByTestId('reference-cost-estimate')).toBeVisible()
    const estimateText = page.getByTestId('reference-cost-estimate').element().textContent ?? ''
    expect(estimateText).toContain('仅建立参考索引，不调用生成模型')
    expect(estimateText).not.toContain('~0K')
    expect(estimateText).not.toContain('0 次')

    await enterStep2('import-purpose-reference')
    await expect.element(page.getByText(/共 6 章/)).toBeVisible()
    await expect.element(page.getByTestId('reference-cost-estimate')).toBeVisible()
  })

  it('作者原稿断点同步反推复选框：前推阶段改选会更新配置再启动，进入反推阶段后改选则锁定继续并给出提示', async () => {
    const editableAuthorRun = importRun({
      id: 'author-publish-editable',
      purpose: 'author-manuscript',
      authorInference: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'author-publish',
      status: 'failed',
      sourceDisplay: [{ displayName: '原稿A.txt', mediaType: 'text/plain', size: 200 }],
    })
    const lockedAuthorRun = importRun({
      id: 'author-style-locked',
      purpose: 'author-manuscript',
      authorInference: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'style',
      status: 'failed',
      sourceDisplay: [{ displayName: '原稿B.txt', mediaType: 'text/plain', size: 220 }],
    })
    durableAuthorChapters[editableAuthorRun.id] = [1]
    durableAuthorChapters[lockedAuthorRun.id] = [1]
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [editableAuthorRun, lockedAuthorRun]
      if (channel === 'db:import-run-list-chapters') return durableAuthorChapterPage(args)
      if (channel === 'db:import-run-configure-options') {
        const [runId, options] = args as [string, Record<string, boolean>]
        return {
          success: true,
          run: { ...editableAuthorRun, id: runId, ...options },
        }
      }
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-resumable-choice-author-publish-editable')).toBeVisible()

    const authorCheckboxes = () => [...page.getByTestId('author-inference-option').element().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    await vi.waitFor(() => {
      expect(authorCheckboxes().map(input => input.checked)).toEqual([true, false, false])
    })

    await act(async () => page.getByTestId('author-inference-option').getByText('设定与角色').click())
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-configure-options',
        'author-publish-editable',
        expect.objectContaining({
          authorInference: true,
          skipStyle: false,
          skipGlobal: false,
          skipBlueprints: true,
        }),
        project.path,
        expect.objectContaining({ projectId: project.id }),
      )
    })
    await vi.waitFor(() => expect(startWorkflow).toHaveBeenCalledTimes(1))

    await act(async () => page.getByTestId('import-resumable-choice-author-style-locked').click())
    await vi.waitFor(() => {
      expect(authorCheckboxes().map(input => input.checked)).toEqual([true, false, true])
    })
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeEnabled()

    await act(async () => page.getByTestId('author-inference-option').getByText('逐章蓝图').click())
    await expect.element(page.getByTestId('import-resumable-option-conflict'))
      .toHaveTextContent('已进入反推阶段，无法修改模块；请恢复原勾选再继续。')
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeDisabled()

    await act(async () => page.getByTestId('author-inference-option').getByText('逐章蓝图').click())
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeEnabled()
    expect(container.querySelector('[data-testid="import-resumable-option-conflict"]')).toBeNull()
  })

  it('作者原稿配置更新成功但启动加载失败后，会刷新缓存快照，改回原勾选重试时重新写回数据库', async () => {
    const editableAuthorRun = importRun({
      id: 'author-publish-retry-cache',
      purpose: 'author-manuscript',
      authorInference: false,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'author-publish',
      status: 'failed',
      sourceDisplay: [{ displayName: '原稿C.txt', mediaType: 'text/plain', size: 200 }],
    })
    durableAuthorChapters[editableAuthorRun.id] = [1]
    let listChapterCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-resumable') return [editableAuthorRun]
      if (channel === 'db:import-run-list-chapters') {
        listChapterCalls += 1
        if (listChapterCalls === 1) throw new Error('CHAPTER_LOAD_TRANSIENT')
        return durableAuthorChapterPage(args)
      }
      if (channel === 'db:import-run-configure-options') {
        const [runId, options] = args as [string, Record<string, boolean>]
        return {
          success: true,
          run: { ...editableAuthorRun, id: runId, ...options },
        }
      }
      return { success: true }
    })

    await act(async () => useProjectStore.setState({ currentProject: { ...project } as never }))
    await enterStep2('import-purpose-author')
    await expect.element(page.getByTestId('import-resumable-choice-author-publish-retry-cache')).toBeVisible()

    await act(async () => page.getByTestId('author-inference-option').getByText('文风').click())
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-configure-options',
        'author-publish-retry-cache',
        expect.objectContaining({
          authorInference: true,
          skipStyle: false,
          skipGlobal: true,
          skipBlueprints: true,
        }),
        project.path,
        expect.objectContaining({ projectId: project.id }),
      )
    })
    await expect.element(page.getByRole('button', { name: '继续导入' })).toBeEnabled()
    expect(startWorkflow).not.toHaveBeenCalled()

    await act(async () => page.getByTestId('author-inference-option').getByText('文风').click())
    await act(async () => page.getByRole('button', { name: '继续导入' }).click())

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'db:import-run-configure-options',
        'author-publish-retry-cache',
        expect.objectContaining({
          authorInference: false,
          skipStyle: false,
          skipGlobal: false,
          skipBlueprints: false,
        }),
        project.path,
        expect.objectContaining({ projectId: project.id }),
      )
    })
    await vi.waitFor(() => expect(startWorkflow).toHaveBeenCalledTimes(1))
  })

  it('动态报告有效样章数、跳过短章数、短样章回退提示及真实样章 Token 估算（P2-04）', async () => {
    let pickRound = 0
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'dialog:select-novel-files') {
        pickRound += 1
        if (pickRound === 1) {
          return {
            success: true,
            inspection: {
              inspectionId: 'insp-mixed',
              purpose: 'reference',
              sourceCount: 1,
              sourceDisplayNames: ['mixed.txt'],
              chapterCount: 5,
              totalWords: 7000,
              totalBytes: 21000,
              preview: [{ number: 1, title: '第一章', wordCount: 2000 }],
              previewRemaining: 4,
              styleSample: {
                totalChapters: 5,
                nonEmptyChapters: 5,
                qualifiedChapters: 3,
                selectedCount: 3,
                skippedShortChapters: 2,
                skippedFrontOrBackMatter: 0,
                usedShortFallback: false,
                sampledCharacters: 6000,
                sampledDraftUnits: 6000,
                sampledTokens: 6900,
              },
            },
            preparation: {
              classification: 'new',
              run: importRun({ id: 'mixed-style', styleOnly: true, stage: 'prepared', totalChapters: 5, manifestWordCount: 7000 }),
              newChapterNumbers: [1, 2, 3, 4, 5],
              conflictChapterNumbers: [],
              duplicateChapterNumbers: [],
            },
          }
        }
        return {
          success: true,
          inspection: {
            inspectionId: 'insp-short',
            purpose: 'reference',
            sourceCount: 1,
            sourceDisplayNames: ['short.txt'],
            chapterCount: 2,
            totalWords: 600,
            totalBytes: 1800,
            preview: [{ number: 1, title: '第一章', wordCount: 300 }],
            previewRemaining: 1,
            styleSample: {
              totalChapters: 2,
              nonEmptyChapters: 2,
              qualifiedChapters: 0,
              selectedCount: 2,
              skippedShortChapters: 2,
              skippedFrontOrBackMatter: 0,
              usedShortFallback: true,
              sampledCharacters: 600,
              sampledDraftUnits: 600,
              sampledTokens: 700,
            },
          },
          preparation: {
            classification: 'new',
            run: importRun({ id: 'short-style', styleOnly: true, stage: 'prepared', totalChapters: 2, manifestWordCount: 600 }),
            newChapterNumbers: [1, 2],
            conflictChapterNumbers: [],
            duplicateChapterNumbers: [],
          },
        }
      }
      return { success: true }
    })

    await enterStep2()
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByTestId('import-source-choose').click())

    await expect.element(page.getByTestId('style-sample-report')).toBeVisible()
    const mixedReport = page.getByTestId('style-sample-report').element().textContent ?? ''
    const expectedMixedTokens = formatKTokens(estimateStyleAnalysisTokens({ styleSample: { sampledTokens: 6900 }, writingLanguage: 'zh-CN' }))
    const expectedShortTokens = formatKTokens(estimateStyleAnalysisTokens({ styleSample: { sampledTokens: 700 }, writingLanguage: 'zh-CN' }))
    expect(mixedReport).toContain('已选取 3 个有效样章，调用 1 次模型')
    expect(mixedReport).toContain('另有 2 章因正文过短未采用')
    expect(page.getByTestId('reference-cost-estimate').element().textContent).toContain(`约 ${expectedMixedTokens}`)

    await act(async () => page.getByTestId('import-source-choose').click())
    await vi.waitFor(() => {
      expect(page.getByTestId('style-sample-report').element().textContent).toContain('退回采用 2 个短样章')
    })
    expect(page.getByTestId('reference-cost-estimate').element().textContent).toContain(`约 ${expectedShortTokens}`)

    await enterStep2('import-purpose-reference')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="style-sample-report"]')).toBeNull()
    })
  })
})
