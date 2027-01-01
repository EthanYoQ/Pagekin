import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  executePostProcess: vi.fn(),
  recordedParams: [] as Array<Record<string, unknown>>,
}))

vi.mock('../../ipc-client', () => ({
  ipc: { invokeWithProjectSession: mocks.invoke },
}))

vi.mock('../commands/finalize-chapter.command', () => ({
  RunFinalizePostProcessCommand: class {
    constructor(private readonly params: Record<string, unknown>) {}
    async execute(args: { context: WorkflowContext; callbacks: StepCallbacks }) {
      mocks.recordedParams.push(this.params)
      return mocks.executePostProcess(this.params, args)
    }
  },
}))

import { createImportWorkflow } from '../import-workflow'
import { setActiveCharacterRepairSession } from '../character-repair-diagnostics'
import { IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION, type ImportRunSnapshot } from '../../../shared/import-run'
import type { StepCallbacks, WorkflowContext } from '../../../stores/workflow-store'
import { useProjectStore } from '../../../stores/project-store'
import { shown } from '../../../i18n/__tests__/shown-locale'
import { globalEventBus } from '../../../shared/event-bus'
import { AuthorError, note } from '../../../shared/failure'

const SESSION = { projectId: 'proj-1642', leaseId: 'lease-1642', projectPath: 'C:\\proj-1642' }
const OWNER = 'author-import-test'

function authorRun(totalChapters: number): ImportRunSnapshot {
  return {
    id: 'run-author-1642',
    purpose: 'author-manuscript',
    rootRunId: 'run-author-1642',
    effectNamespace: 'import:author-manuscript:run-author-1642',
    sourceDisplay: [{ displayName: 'book.txt', mediaType: 'text/plain', size: 100 }],
    locale: 'zh-CN',
    stage: 'author-postprocess',
    status: 'running',
    completedBatches: {},
    resumable: true,
    cancelRequested: false,
    totalChapters,
    totalContentSize: 100,
    manifestChapterCount: totalChapters,
    manifestContentSize: 100,
    manifestWordCount: 100,
    completedChapters: 0,
    authorityFingerprint: 'a'.repeat(64),
    manifestFingerprint: 'b'.repeat(64),
    createdAt: '2027-01-01',
    updatedAt: '2027-01-01',
  }
}

function makeContext(overrides: Partial<WorkflowContext> = {}): WorkflowContext {
  return {
    runId: 'run-author-1642',
    projectPath: SESSION.projectPath,
    projectSession: SESSION,
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    data: {},
    cancelled: false,
    ...overrides,
  }
}

function setupAuthorPostprocessIpc(totalChapters: number, options?: { completedChapters?: number[]; initialRepairs?: Array<Record<string, unknown>>; failRepairList?: boolean | 'non-array'; supersededDraftIds?: number[] }) {
  let snapshot = authorRun(totalChapters)
  if (options?.completedChapters?.length) {
    snapshot = {
      ...snapshot,
      completedBatches: { 'author-postprocess': options.completedChapters.map(n => `chapter:${n}`) },
    }
  }
  const initialRepairs = options?.initialRepairs ?? []
  const supersededDraftIds = new Set(options?.supersededDraftIds ?? [])
  const execution = { owner: OWNER, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
  const chapters = Array.from({ length: totalChapters }, (_, index) => ({
    number: index + 1,
    title: `第${index + 1}章标题`,
    content: `第${index + 1}章正文内容。`,
    contentFingerprint: String(index + 1).repeat(64).slice(0, 64),
    contentSize: 20,
  }))
  const drafts = chapters.map(ch => ({
    chapterNumber: ch.number,
    draftId: 100 + ch.number,
    finalizationId: `fin-${ch.number}`,
    contentHash: ch.contentFingerprint,
  }))
  const repairRecords: Array<Record<string, unknown>> = []
  mocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
    switch (channel) {
      case 'db:import-run-get': return snapshot
      case 'db:import-run-start-resume': return { success: true, start: { run: snapshot, execution } }
      case 'db:import-run-renew-execution': return { success: true, execution }
      case 'db:import-run-list-chapters':
        return (args[1] as number) === 0 ? chapters : []
      case 'db:import-run-effect-receipt-get':
        return {
          schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
          runId: snapshot.id,
          effectNamespace: snapshot.effectNamespace,
          effectKey: 'author-finalized-batch',
          stage: 'author-commit',
          batchId: 'done',
          kind: 'author-finalized-batch',
          payloadHash: 'c'.repeat(64),
          state: 'committed',
          payload: {},
          effectReceipt: { operationId: `author-import:${snapshot.id}`, drafts },
          createdAt: '2027-01-01',
          updatedAt: '2027-01-01',
        }
      case 'db:draft-get-meta': {
        const draftId = Number(args[0])
        return { id: draftId, status: supersededDraftIds.has(draftId) ? 'superseded' : 'finalized' }
      }
      case 'db:import-run-complete-batch': {
        const checkpoint = args[2] as string
        const done = [...(snapshot.completedBatches['author-postprocess'] ?? []), checkpoint]
        snapshot = { ...snapshot, completedBatches: { ...snapshot.completedBatches, 'author-postprocess': done } }
        return { success: true, run: snapshot, cancelApplied: false }
      }
      case 'db:import-run-advance-stage':
        snapshot = { ...snapshot, stage: args[2] as ImportRunSnapshot['stage'] }
        return { success: true, run: snapshot }
      case 'db:import-run-fail':
        snapshot = { ...snapshot, status: 'failed' }
        return { success: true, run: snapshot }
      case 'finalization-generation:read':
        return {
          view: {
            candidates: [{ text: '{"updates":[{"name":"林岚"}]}' }],
            artifacts: [],
          },
          context: { identity: null },
        }
      case 'finalization:character-repairs-list':
        if (options?.failRepairList === true) throw new Error('DB_BUSY')
        if (options?.failRepairList === 'non-array') return null
        return [...initialRepairs]
      case 'finalization:character-repairs-record': {
        const input = args[0] as Record<string, unknown>
        repairRecords.push(input)
        return { version: 1, status: 'open', ...input }
      }
      default:
        throw new Error(`Unexpected IPC channel: ${channel}`)
    }
  })
  return { snapshot, repairRecords }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.recordedParams.length = 0
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      sessionLease: SESSION.leaseId,
      name: '测试作品',
      path: SESSION.projectPath,
      novelConfig: {} as never,
      characterStates: '',
      createdAt: '',
      updatedAt: '',
    },
  })
})

afterEach(() => {
  setActiveCharacterRepairSession(null)
  useProjectStore.setState({ currentProject: null })
})

describe('import-workflow author-postprocess 白名单放行与连续 3 章步骤级熔断 (#1642)', () => {
  const WHITELISTED_CODES = [
    'FINALIZED_CHARACTER_UPDATES_INVALID',
    'FINALIZED_CHARACTER_UPDATE_INVALID',
    'FINALIZED_CHARACTER_EVIDENCE_MISSING',
    'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
    'FINALIZED_CHARACTER_EVIDENCE_INVALID',
    'FINALIZED_CHARACTER_FIELD_INVALID',
    'FINALIZED_CHARACTER_IDENTITY_REQUIRED',
    'FINALIZED_CHARACTER_DUPLICATE_ID',
  ] as const

  it.each(WHITELISTED_CODES)('白名单校验码 %s 记入待修清单（failedItems >= 1）并继续导入后续章节', async code => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(2)
    mocks.executePostProcess.mockImplementation(async (params: { chapterNumber: number; onStepStart?: (l: string, k?: string) => void }) => {
      if (params.chapterNumber === 1) {
        params.onStepStart?.('角色状态更新', 'character_cards')
        throw new AuthorError({ note: note('失败', 'Failed', '失敗') }, '步骤失败', { cause: code })
      }
      return { allCriticalPassed: true, steps: { kb_import: { ok: true }, chapter_notes: { ok: true }, character_cards: { ok: true } } }
    })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    const callbacks: StepCallbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }
    await postprocessStep.executor({} as never, makeContext(), callbacks)

    expect(mocks.recordedParams).toHaveLength(2)
    expect(mocks.recordedParams[0]).toMatchObject({ chapterNumber: 1, allowPartialCommit: true })
    expect(mocks.recordedParams[1]).toMatchObject({ chapterNumber: 2, allowPartialCommit: true })
    expect(repairRecords).toHaveLength(1)
    expect(repairRecords[0]).toMatchObject({
      finalizationId: 'fin-1',
      draftId: 101,
      chapterNumber: 1,
      kind: 'chapter-failed',
      failureCode: code,
      rawExcerpt: '{"updates":[{"name":"林岚"}]}',
    })
    expect((repairRecords[0]!.failedItems as unknown[]).length).toBeGreaterThanOrEqual(1)
  })

  it.each([
    'NETWORK_ERROR',
    'GENERATION_PROVIDER_AUTH_FAILED',
    'GENERATION_PROVIDER_NO_BALANCE',
    'GENERATION_STORAGE_FAILED',
    'GENERATION_CONTEXT_LENGTH_EXCEEDED',
    'FINALIZATION_GENERATION_CONTENT_FILTERED',
    'ROOT_BUDGET_EXHAUSTED',
    'FINALIZATION_GENERATION_SOURCE_CHANGED',
    'FINALIZED_CHARACTER_CONTEXT_CHANGED',
  ] as const)('非白名单错误码 %s 保持 fail-closed 立即中止导入且不登记待修', async code => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(3)
    mocks.executePostProcess.mockImplementation(async () => {
      throw new AuthorError({ code: code as never, note: note('失败', 'Failed', '失敗') }, '失败', { cause: code })
    })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    const callbacks: StepCallbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }

    await expect(postprocessStep.executor({} as never, makeContext(), callbacks)).rejects.toThrow()
    expect(mocks.recordedParams).toHaveLength(1)
    expect(repairRecords).toHaveLength(0)
  })

  it('连续 3 章白名单失败后触发步骤级熔断：剩余章节创建真实行并用 skipStepReasons 跳过模型调用且登记 circuit-broken', async () => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(5)
    mocks.executePostProcess.mockImplementation(async (params: { chapterNumber: number; skipStepReasons?: Record<string, string>; onStepStart?: (l: string, k?: string) => void }) => {
      if (params.skipStepReasons?.character_cards) {
        return { allCriticalPassed: true, steps: { kb_import: { ok: true }, chapter_notes: { ok: true }, character_cards: { ok: false, error: params.skipStepReasons.character_cards } } }
      }
      params.onStepStart?.('角色状态更新', 'character_cards')
      throw new AuthorError({ note: note('失败', 'Failed', '失敗') }, '校验失败', { cause: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' })
    })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3, 4, 5],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    const callbacks: StepCallbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }
    await postprocessStep.executor({} as never, makeContext(), callbacks)

    expect(mocks.recordedParams.slice(0, 3).map(p => p.skipStepReasons)).toEqual([undefined, undefined, undefined])
    expect(mocks.recordedParams.slice(3).map(p => p.skipStepReasons)).toEqual([
      { character_cards: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' },
      { character_cards: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' },
    ])
    expect(repairRecords.map(r => [r.chapterNumber, r.kind, r.failureCode])).toEqual([
      [1, 'chapter-failed', 'FINALIZED_CHARACTER_EVIDENCE_MISSING'],
      [2, 'chapter-failed', 'FINALIZED_CHARACTER_EVIDENCE_MISSING'],
      [3, 'chapter-failed', 'FINALIZED_CHARACTER_EVIDENCE_MISSING'],
      [4, 'circuit-broken', 'FINALIZED_CHARACTER_EVIDENCE_MISSING'],
      [5, 'circuit-broken', 'FINALIZED_CHARACTER_EVIDENCE_MISSING'],
    ])
    expect((callbacks.log as ReturnType<typeof vi.fn>).mock.calls.map(([line]) => String(line)).join('\n'))
      .toContain('已连续 3 章角色状态提取失败，已自动暂停后续章节的角色卡提取以节省调用')
  })

  it('第 3 章部分提交成功重置连续失败计数并广播刷新，后续单章失败不误触发熔断', async () => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(6)
    const refreshed = vi.fn()
    const off = globalEventBus.on('REFRESH_RESOURCE', refreshed)
    mocks.executePostProcess.mockImplementation(async (params: { chapterNumber: number; onCharacterPartialRepair?: (s: unknown) => void; onStepStart?: (l: string, k?: string) => void }) => {
      if (params.chapterNumber === 3) {
        params.onCharacterPartialRepair?.({ recordId: 'fcr:fin-3', failedCount: 1, failedItems: [] })
        return { allCriticalPassed: true, steps: { kb_import: { ok: true }, chapter_notes: { ok: true }, character_cards: { ok: true } } }
      }
      if (params.chapterNumber === 6) {
        return { allCriticalPassed: true, steps: { kb_import: { ok: true }, chapter_notes: { ok: true }, character_cards: { ok: true } } }
      }
      params.onStepStart?.('角色状态更新', 'character_cards')
      throw new AuthorError({ note: note('失败', 'Failed', '失敗') }, '校验失败', { cause: 'FINALIZED_CHARACTER_FIELD_INVALID' })
    })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3, 4, 5, 6],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    const callbacks: StepCallbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }
    await postprocessStep.executor({} as never, makeContext(), callbacks)
    off()

    expect(mocks.recordedParams.every(p => p.skipStepReasons === undefined)).toBe(true)
    expect(refreshed).toHaveBeenCalled()
    expect(repairRecords.map(r => [r.chapterNumber, r.kind])).toEqual([
      [1, 'chapter-failed'],
      [2, 'chapter-failed'],
      [4, 'chapter-failed'],
      [5, 'chapter-failed'],
    ])
  })

  it('导入中断续跑时根据已完成章与 fcr: 记录零迁移还原熔断状态，不再重复烧 3 次角色调用', async () => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(5, {
      completedChapters: [1, 2, 3],
      initialRepairs: [1, 2, 3].map(n => ({
        chapterNumber: n,
        finalizationId: `fin-${n}`,
        kind: 'chapter-failed',
        failureCode: 'FINALIZED_CHARACTER_IDENTITY_REQUIRED',
      })),
    })
    mocks.executePostProcess.mockResolvedValue({ allCriticalPassed: true, steps: { kb_import: { ok: true }, chapter_notes: { ok: true }, character_cards: { ok: false } } })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3, 4, 5],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    await postprocessStep.executor({} as never, makeContext(), { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })

    expect(mocks.recordedParams.map(p => [p.chapterNumber, p.skipStepReasons])).toEqual([
      [4, { character_cards: 'FINALIZED_CHARACTER_IDENTITY_REQUIRED' }],
      [5, { character_cards: 'FINALIZED_CHARACTER_IDENTITY_REQUIRED' }],
    ])
    expect(repairRecords.map(r => [r.chapterNumber, r.kind, r.failureCode])).toEqual([
      [4, 'circuit-broken', 'FINALIZED_CHARACTER_IDENTITY_REQUIRED'],
      [5, 'circuit-broken', 'FINALIZED_CHARACTER_IDENTITY_REQUIRED'],
    ])
  })

  it('导入中断续跑时前 2 章 chapter-failed 恢复计数为 2，第 3 章再败即熔断第 4 章', async () => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(4, {
      completedChapters: [1, 2],
      initialRepairs: [1, 2].map(n => ({
        chapterNumber: n,
        finalizationId: `fin-${n}`,
        kind: 'chapter-failed',
        failureCode: 'FINALIZED_CHARACTER_FIELD_INVALID',
      })),
    })
    mocks.executePostProcess.mockImplementation(async (params: { chapterNumber: number; skipStepReasons?: Record<string, string>; onStepStart?: (l: string, k?: string) => void }) => {
      if (params.skipStepReasons?.character_cards) {
        return { allCriticalPassed: true, steps: { kb_import: { ok: true }, chapter_notes: { ok: true }, character_cards: { ok: false } } }
      }
      params.onStepStart?.('角色状态更新', 'character_cards')
      throw new AuthorError({ note: note('失败', 'Failed', '失敗') }, '校验失败', { cause: 'FINALIZED_CHARACTER_FIELD_INVALID' })
    })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3, 4],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    await postprocessStep.executor({} as never, makeContext(), { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })

    expect(mocks.recordedParams.map(p => [p.chapterNumber, p.skipStepReasons])).toEqual([
      [3, undefined],
      [4, { character_cards: 'FINALIZED_CHARACTER_FIELD_INVALID' }],
    ])
    expect(repairRecords.map(r => [r.chapterNumber, r.kind])).toEqual([
      [3, 'chapter-failed'],
      [4, 'circuit-broken'],
    ])
  })

  it('关键步骤 chapter_notes 抛出 8 码之一（如 FINALIZED_CHARACTER_IDENTITY_REQUIRED）时严格 fail-closed 绝不误记待修', async () => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(2)
    mocks.executePostProcess.mockImplementation(async (params: { onStepStart?: (l: string, k?: string) => void }) => {
      params.onStepStart?.('章节剧情要点', 'chapter_notes')
      throw new AuthorError({ note: note('失败', 'Failed', '失敗') }, '步骤失败', { cause: 'FINALIZED_CHARACTER_IDENTITY_REQUIRED' })
    })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    await expect(postprocessStep.executor({} as never, makeContext(), { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })).rejects.toThrow()
    expect(mocks.recordedParams).toHaveLength(1)
    expect(repairRecords).toHaveLength(0)
  })

  it('导入中断续跑读取待修清单 IPC 失败或返回异常结构时 fail-closed 中止，不误把熔断状态清零', async () => {
    const { snapshot } = setupAuthorPostprocessIpc(4, { completedChapters: [1, 2, 3], failRepairList: true })
    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3, 4],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    await expect(postprocessStep.executor({} as never, makeContext(), { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })).rejects.toThrow('DB_BUSY')
    expect(mocks.recordedParams).toHaveLength(0)

    const { snapshot: nonArraySnapshot } = setupAuthorPostprocessIpc(4, { completedChapters: [1, 2, 3], failRepairList: 'non-array' })
    const nonArrayWorkflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: nonArraySnapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3, 4],
    })
    const nonArrayStep = nonArrayWorkflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    await expect(nonArrayStep.executor({} as never, makeContext(), { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })).rejects.toThrow('读取角色待修清单失败')
    expect(mocks.recordedParams).toHaveLength(0)
  })

  it('导入中断续跑跳过期间被重开替换（superseded）的章节，不把连续失败计数误清零', async () => {
    const { snapshot, repairRecords } = setupAuthorPostprocessIpc(5, {
      completedChapters: [1, 2, 3],
      supersededDraftIds: [103],
      initialRepairs: [1, 2].map(n => ({
        chapterNumber: n,
        finalizationId: `fin-${n}`,
        kind: 'chapter-failed',
        failureCode: 'FINALIZED_CHARACTER_FIELD_INVALID',
      })),
    })
    mocks.executePostProcess.mockImplementation(async (params: { chapterNumber: number; skipStepReasons?: Record<string, string>; onStepStart?: (l: string, k?: string) => void }) => {
      if (params.skipStepReasons?.character_cards) {
        return { allCriticalPassed: true, steps: { kb_import: { ok: true }, chapter_notes: { ok: true }, character_cards: { ok: false } } }
      }
      params.onStepStart?.('角色状态更新', 'character_cards')
      throw new AuthorError({ note: note('失败', 'Failed', '失敗') }, '校验失败', { cause: 'FINALIZED_CHARACTER_FIELD_INVALID' })
    })

    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2, 3, 4, 5],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    await postprocessStep.executor({} as never, makeContext(), { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })

    expect(mocks.recordedParams.map(p => [p.chapterNumber, p.skipStepReasons])).toEqual([
      [4, undefined],
      [5, { character_cards: 'FINALIZED_CHARACTER_FIELD_INVALID' }],
    ])
    expect(repairRecords.map(r => [r.chapterNumber, r.kind])).toEqual([
      [4, 'chapter-failed'],
      [5, 'circuit-broken'],
    ])
  })

  it('同项目角色状态补修在途时双向互斥阻止启动导入执行', async () => {
    const { snapshot } = setupAuthorPostprocessIpc(2)
    setActiveCharacterRepairSession(SESSION)
    const workflow = createImportWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      run: snapshot,
      executionOwner: OWNER,
      authorChapterNumbers: [1, 2],
    })
    const postprocessStep = workflow.steps.find(step => step.name.key === 'import.author-postprocess')!
    await expect(postprocessStep.executor({} as never, makeContext(), { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })).rejects.toThrow('正在补修角色状态')
    expect(mocks.recordedParams).toHaveLength(0)
  })
})
