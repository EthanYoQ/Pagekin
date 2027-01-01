import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import { getCurrentProjectPath, getProjectDb } from '../../database'
import { GenerationRunRepository } from '../../repositories/generation-run-repository'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import { projectAccess } from '../project-access'
import { createMainGenerationOwner } from '../main-generation-owner'
import { ModelExecutionLeaseRegistry } from '../model-execution-lease'
import { readMainGenerationPolicy } from '../main-generation-plan'
import { buildGenerationSourceBinding, rebuildGenerationSourceBinding } from '../generation-source-binding'
import { generationOutputContract, type BeginGenerationRequest } from '../../../src/shared/generation-owner-contract'
import { createImportRunChapterBatchCheckpointId, type ImportRunChapterSnapshot } from '../../../src/shared/import-run'
import type { ImportGenerationSlot } from '../../../src/shared/import-generation'
import type { ModelProfile, ProjectSessionContext } from '../../../src/shared/ipc-channels'
import type { MainGenerationExecuteReceipt, MainGenerationRunHandle } from '../../../src/services/generation/generation-runtime'
import { shown } from '../../../src/i18n/__tests__/shown-locale'
import { useLLMStore } from '../../../src/stores/llm-store'
import { useProjectStore } from '../../../src/stores/project-store'
import type { WorkflowContext } from '../../../src/stores/workflow-store'
import { InferBlueprintsPerChapterCommand } from '../../../src/services/workflows/commands/import-novel.command'

vi.mock('../../database', async importOriginal => ({
  ...await importOriginal<typeof import('../../database')>(),
  getProjectDb: vi.fn(),
  getCurrentProjectPath: vi.fn(),
}))

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const originalProject = useProjectStore.getState().currentProject
const originalLLM = useLLMStore.getState()
const cleanup: (() => void)[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const dispose of cleanup.splice(0)) dispose()
  useProjectStore.setState({ currentProject: originalProject })
  useLLMStore.setState(originalLLM)
})

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function sseStream(frames: readonly string[]): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function setupEndToEndHarness(activeModel: ModelProfile, streamFrames: readonly string[]) {
  const base = path.resolve('.runtime/.cache/novel-quality-modernization/import-reasoning-evidence')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'e2e-'))
  prepareCanonicalStorageFixture(root)
  const project = projectAccess.probeExistingProject(root)
  if (project.kind !== 'manifest') throw new Error('fixture project identity missing')
  vi.mocked(getCurrentProjectPath).mockReturnValue(root)
  const db = new Database(path.join(root, '.ai-novel', 'project.db'))
  vi.mocked(getProjectDb).mockReturnValue(db)
  db.exec("INSERT INTO project_core(id,project_name,words_per_chapter) VALUES('main','暗涌测试书',100)")

  const chapterContent = '第一章 暗涌\r\n林岚在码头核对账簿，发现船期被人暗中调换。'
  const chapter: ImportRunChapterSnapshot = {
    number: 1,
    title: '暗涌',
    content: chapterContent,
    contentSize: Buffer.byteLength(chapterContent),
    contentFingerprint: hash(chapterContent),
  }
  const runId = 'import-reasoning-e2e'
  const epoch = 'epoch-e2e-1'
  ImportRunRepository.prepare({
    runId,
    purpose: 'reference',
    sourceFingerprint: 'b'.repeat(64),
    locale: 'zh-CN',
    sourceDisplay: [{ displayName: '暗涌.txt', mediaType: 'text/plain', size: 1 }],
    chapters: [chapter],
  }, { allowLegacy: true })
  db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(runId)
  db.prepare("DELETE FROM import_effect_ledger WHERE run_id=? AND stage='prepared' AND batch_id='blueprints-before-global'").run(runId)
  const execution = ImportRunRepository.startOrResume(runId, 'e2e-executor').execution
  const slot: ImportGenerationSlot = {
    runId,
    stage: 'blueprints',
    batchId: createImportRunChapterBatchCheckpointId([chapter]),
  }

  const loadModel = (id: string) => id === activeModel.id ? activeModel : null
  const bindingDeps = {
    db,
    projectStorageRoot: root,
    globalDataRoot: root,
    readBuiltinPrompt: (key: string) => JSON.stringify({ key, content: '冻结的蓝图推演提示词', systemRole: '写作助手' }),
  }
  const owner = createMainGenerationOwner({
    database: db,
    projectId: project.projectId,
    epoch,
    assertCurrent: () => {},
    leases: new ModelExecutionLeaseRegistry({ loadModel }),
    loadModel,
    buildBinding: (selection, modelReceipt, policy) => buildGenerationSourceBinding(bindingDeps, {
      ...selection,
      projectId: project.projectId,
      epoch,
      modelReceipt,
      policy,
      outputContract: generationOutputContract(selection),
    }).binding,
    rebuildBinding: (previous, modelReceipt) => rebuildGenerationSourceBinding(
      bindingDeps,
      previous,
      epoch,
      modelReceipt,
      readMainGenerationPolicy(previous.sourceManifest.policy),
    ).binding,
  })
  cleanup.push(() => {
    try { owner.suspendForProjectClose() } catch { void 0 }
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const executeReceipts: MainGenerationExecuteReceipt[] = []
  vi.stubGlobal('fetch', vi.fn(async () => sseStream(streamFrames)))

  const session: ProjectSessionContext = {
    projectId: project.projectId,
    leaseId: epoch,
    projectPath: root,
  }
  useProjectStore.setState({
    currentProject: {
      id: session.projectId,
      sessionLease: session.leaseId,
      name: '暗涌测试书',
      path: root,
      novelConfig: {} as never,
      characterStates: '',
      createdAt: '',
      updatedAt: '',
    },
  })
  useLLMStore.setState({ models: [activeModel], defaultModelId: activeModel.id, stageModelIds: {} })

  vi.stubGlobal('window', {
    aiNovelAPI: {
      on: () => () => {},
      invoke: vi.fn(async (channel: string, payload: unknown) => {
        if (channel === 'import-generation:read') {
          const request = payload as { slot: ImportGenerationSlot; runId?: string; recoverPendingBlueprintSplit?: boolean; preferredModelId?: string }
          return owner.readImportGeneration(request.slot, request.runId, {
            ...(request.recoverPendingBlueprintSplit ? { recoverPendingBlueprintSplit: true } : {}),
            ...(request.preferredModelId ? { preferredModelId: request.preferredModelId } : {}),
          })
        }
        if (channel === 'generation:begin') {
          return owner.begin(payload as BeginGenerationRequest)
        }
        if (channel === 'generation:read') {
          return owner.read(payload as MainGenerationRunHandle)
        }
        if (channel === 'generation:pause') {
          return owner.pause(payload as MainGenerationRunHandle)
        }
        if (channel === 'generation:cancel') {
          return owner.cancel(payload as MainGenerationRunHandle)
        }
        if (channel === 'import-generation:execute') {
          const receipt = await owner.executeImportGeneration(
            payload as Parameters<typeof owner.executeImportGeneration>[0],
          )
          executeReceipts.push(receipt)
          return receipt
        }
        throw new Error(`unexpected channel: ${channel}`)
      }),
    },
  })

  const context: WorkflowContext = {
    runId: 'workflow-e2e-reasoning',
    projectPath: root,
    projectSession: session,
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    writingSkills: {},
    cancelled: false,
    data: {
      importRunPurpose: 'reference',
      importGenerationSlot: slot,
      importRunExecution: { owner: execution.owner, epoch: execution.epoch },
    },
  }

  return { db, owner, slot, execution, context, executeReceipts }
}

describe('真实 Provider → MainGenerationOwner → 渲染端导入蓝图思考超限穿透验证', () => {
  it('Gemini 2.5 / 3 隐藏思考在零可见输出下耗尽 MAX_TOKENS 时，结算为 trusted 并准确命中思考超限文案', async () => {
    const geminiModel: ModelProfile = {
      id: 'gemini-2.5-flash',
      name: 'Gemini 2.5 Flash',
      provider: 'gemini',
      protocol: 'gemini',
      modelName: 'gemini-2.5-flash',
      apiKey: 'synthetic-key',
      baseUrl: 'https://generativelanguage.googleapis.com',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: {
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        reasoning: true,
        structuredOutput: true,
        usage: true,
      },
    }
    const { db, context, executeReceipts } = setupEndToEndHarness(geminiModel, [
      `data: ${JSON.stringify({
        candidates: [{ finishReason: 'MAX_TOKENS' }],
        usageMetadata: {
          promptTokenCount: 900,
          thoughtsTokenCount: 4096,
          totalTokenCount: 4996,
        },
      })}\n`,
    ])

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    expect(executeReceipts.length).toBeGreaterThanOrEqual(1)
    const lastReceipt = executeReceipts.at(-1)!
    const attemptId = lastReceipt.outcome.receipt.visibleArtifact.attemptId
    expect(lastReceipt.outcome.finishReason).toBe('length')
    expect(lastReceipt.outcome.receipt.diagnostics?.reasoningEvents).toBe(0)
    expect(lastReceipt.outcome.receipt.usage).toEqual({
      promptTokens: 900,
      completionTokens: 0,
      totalTokens: 4996,
      reasoningTokens: 4096,
    })
    expect(lastReceipt.run.budgetDiagnostics?.find(item => item.attemptId === attemptId)?.actual).toEqual({
      input: 900,
      completion: 0,
      reasoning: 4096,
      total: 4996,
    })
    const persisted = new GenerationRunRepository(() => db).receipt(attemptId)
    expect(persisted.result?.usage).toMatchObject({
      trusted: true,
      inputTokens: 900,
      completionTokens: 0,
      reasoningTokens: 4096,
      actualTokens: 4996,
    })

    const message = (caught as Error).message
    expect(message).toContain('第1章')
    expect(message).toContain('Gemini 2.5 Flash')
    expect(message).toContain('输出上限（4096）')
    expect(message).toContain('含思考')
    expect(message).toContain('关思考')
    expect(message).toContain('换模型')
  })

  it.each([
    ['缺少 total_tokens', { prompt_tokens: 900, completion_tokens: 2400, completion_tokens_details: { reasoning_tokens: 2400 } }],
    ['total_tokens 与 p+c 不一致', { prompt_tokens: 900, completion_tokens: 2400, total_tokens: 3900, completion_tokens_details: { reasoning_tokens: 2400 } }],
  ] as const)('非 trusted 计费中转（%s）保留计费 trusted=false 且渲染端仍识别为思考超限', async (_label, rawUsage) => {
    const relayModel: ModelProfile = {
      id: 'relay-hidden-reasoning',
      name: 'Relay R1',
      provider: 'custom',
      protocol: 'openai',
      modelName: 'custom-reasoning-model',
      apiKey: 'synthetic-key',
      baseUrl: 'https://relay.example.invalid/v1',
      temperature: 0.7,
      maxTokens: 2400,
      purposes: ['generation'],
      capabilities: {
        contextWindowTokens: 64000,
        maxOutputTokens: 8192,
        reasoning: false,
        structuredOutput: true,
        usage: true,
      },
    }
    const { db, context, executeReceipts } = setupEndToEndHarness(relayModel, [
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: rawUsage })}\n\n`,
      'data: [DONE]\n\n',
    ])

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    expect(executeReceipts.length).toBeGreaterThanOrEqual(1)
    const lastReceipt = executeReceipts.at(-1)!
    const attemptId = lastReceipt.outcome.receipt.visibleArtifact.attemptId
    expect(lastReceipt.run.budgetDiagnostics?.find(item => item.attemptId === attemptId)?.actual).toBeNull()
    const persisted = new GenerationRunRepository(() => db).receipt(attemptId)
    expect(persisted.result?.usage?.trusted).toBe(false)
    expect(persisted.attempt.actualTokens).toBeUndefined()
    expect(lastReceipt.outcome.receipt.usage).toEqual({
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reasoningTokens: 2400,
    })

    const message = (caught as Error).message
    expect(message).toContain('第1章')
    expect(message).toContain('Relay R1')
    expect(message).toContain('输出上限（2400）')
    expect(message).toContain('含思考')
    expect(message).toContain('关思考')
  })

  it('openai-responses 返回 status=incomplete + output=[{type:reasoning}] 且无完整可信 usage 时准确识别为思考超限', async () => {
    const responsesModel: ModelProfile = {
      id: 'responses-relay',
      name: 'Responses Relay',
      provider: 'custom',
      protocol: 'openai-responses',
      modelName: 'gpt-5-relay',
      apiKey: 'synthetic-key',
      baseUrl: 'https://relay.example.invalid/v1',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: {
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        reasoning: false,
        structuredOutput: true,
        usage: true,
      },
    }
    const { db, context, executeReceipts } = setupEndToEndHarness(responsesModel, [
      `event: response.incomplete\ndata: ${JSON.stringify({
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ type: 'reasoning', summary: [] }],
        },
      })}\n\n`,
    ])

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    expect(executeReceipts.length).toBeGreaterThanOrEqual(1)
    const lastReceipt = executeReceipts.at(-1)!
    const attemptId = lastReceipt.outcome.receipt.visibleArtifact.attemptId
    expect(lastReceipt.run.budgetDiagnostics?.find(item => item.attemptId === attemptId)?.actual).toBeNull()
    expect(lastReceipt.outcome.receipt.usage).toBeUndefined()
    expect(lastReceipt.outcome.receipt.diagnostics?.reasoningEvents).toBe(1)
    const persisted = new GenerationRunRepository(() => db).receipt(attemptId)
    expect(persisted.result?.usage?.trusted).toBe(false)

    const message = (caught as Error).message
    expect(message).toContain('第1章')
    expect(message).toContain('Responses Relay')
    expect(message).toContain('输出上限（4096）')
    expect(message).toContain('含思考')
    expect(message).toContain('关思考')
  })

  it('openai-responses 返回 status=incomplete 但无 reasoning 项且无思考用量时走标准超限文案', async () => {
    const standardModel: ModelProfile = {
      id: 'responses-standard',
      name: 'Responses Standard',
      provider: 'custom',
      protocol: 'openai-responses',
      modelName: 'gpt-4.1-relay',
      apiKey: 'synthetic-key',
      baseUrl: 'https://relay.example.invalid/v1',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: {
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        reasoning: false,
        structuredOutput: true,
        usage: true,
      },
    }
    const { context, executeReceipts } = setupEndToEndHarness(standardModel, [
      `event: response.incomplete\ndata: ${JSON.stringify({
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"blueprints":[' }] }],
        },
      })}\n\n`,
    ])

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    expect(executeReceipts.length).toBeGreaterThanOrEqual(1)
    const lastReceipt = executeReceipts.at(-1)!
    expect(lastReceipt.outcome.receipt.diagnostics?.reasoningEvents).toBe(0)
    expect(lastReceipt.outcome.receipt.usage).toBeUndefined()

    const message = (caught as Error).message
    expect(message).toContain('第1章')
    expect(message).toContain('Responses Standard')
    expect(message).toContain('输出上限（4096）')
    expect(message).not.toContain('含思考')
    expect(message).not.toContain('关思考')
  })
})
