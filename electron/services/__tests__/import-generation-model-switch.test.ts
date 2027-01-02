import { afterEach, expect, it, vi } from 'vitest'
import { fenceProjectSession } from '../../database'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import { verifyM04ImportEffectLedger } from '../../migrations/m04-import-effect-ledger'
import type { BeginGenerationRequest } from '../../../src/shared/generation-owner-contract'
import type { ImportGenerationSlot } from '../../../src/shared/import-generation'
import type { ImportRunExecutionLease } from '../../../src/shared/import-run'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import type { MainGenerationPlan } from '../main-generation-plan'
import { evaluateImportModelTransition, isReasoningBudgetReduced } from '../import-generation-model'
import { ImportGeneration } from '../import-generation'
import { resolveReasoningRequestFingerprint } from '../../../src/shared/openai-compatible-endpoint'
import { resolveAutoProbeFingerprint } from '../../../src/shared/reasoning-auto-probe'
import { createAutoReasoningProbeCoordinator } from '../../llm/auto-reasoning-probe'
import { GenerationRunRepository } from '../../repositories/generation-run-repository'
import { InferBlueprintsPerChapterCommand } from '../../../src/services/workflows/commands/import-novel.command'
import { shown } from '../../../src/i18n/__tests__/shown-locale'
import { useLLMStore } from '../../../src/stores/llm-store'
import { useProjectStore } from '../../../src/stores/project-store'
import type { WorkflowContext } from '../../../src/stores/workflow-store'
import type { BlueprintRangeCommitReceipt, BlueprintRangeCommitRequest } from '../../repositories/blueprint-repository'
import {
  blueprintEffect,
  blueprintSlot,
  commitSlot,
  globalEffect,
  importGenerationFixture,
  model,
  openSlot,
  rootBudget,
  runGlobal,
  runStyle,
  stageSelection,
  stop,
  styleEffect,
  type ImportGenerationFixture,
} from './import-generation-fixture'

vi.mock('../../database', async importOriginal => ({ ...await importOriginal<typeof import('../../database')>(), getProjectDb: vi.fn(), getCurrentProjectPath: vi.fn() }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.restoreAllMocks() })

const RUN = '长篇导入'
const blueprintTask = {
  purpose: 'import-chapter-blueprints',
  output: 'structured-data' as const,
  reasoningStage: 'extraction' as const,
  messages: [{ role: 'user' as const, content: '推演参考小说蓝图' }],
}
const lengthTruncated: GenerationRunServiceDependencies['dispatch'] = async (_request, options) => {
  options.onVisible({ kind: 'delta', text: '{"blueprints":[' })
  return { finishReason: 'length', usage: null }
}

type ProviderCall = { model: ModelProfile; plan: MainGenerationPlan }
const providerCalls = (f: ImportGenerationFixture): ProviderCall[] =>
  f.spy.mock.calls.map(([request]) => request as ProviderCall)

function only(...profiles: ModelProfile[]) {
  return (id: string) => profiles.find(profile => profile.id === id) ?? null
}

function makeLargeModel(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    ...model,
    id: 'large-model',
    name: '高上限模型',
    modelName: 'gpt-4.1',
    maxTokens: 8192,
    capabilities: {
      contextWindowTokens: 131072,
      maxOutputTokens: 8192,
      reasoning: false,
      structuredOutput: true,
      usage: true,
    },
    ...overrides,
  }
}

function beginImport(
  owner: ImportGenerationFixture['owner'],
  slot: ImportGenerationSlot,
  execution: ImportRunExecutionLease,
  modelId: string,
  extra: Partial<BeginGenerationRequest> = {},
) {
  return owner.begin({
    ...stageSelection[slot.stage],
    uiActionNonce: `import-switch:${slot.stage}:${slot.batchId}:${execution.epoch}:${modelId}`,
    modelId,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    importSlot: slot,
    importExecution: { owner: execution.owner, epoch: execution.epoch },
    ...extra,
  } as BeginGenerationRequest)
}

function readWithPreferred(
  owner: ImportGenerationFixture['owner'],
  slot: ImportGenerationSlot,
  options?: { recoverPendingBlueprintSplit?: boolean; preferredModelId?: string },
) {
  return owner.readImportGeneration(slot, undefined, options)
}

it('#1651 单章 length 处于 pendingBlueprintLengthRecovery 时，换已注册新模型解除锁定并另开新根完成蓝图', async () => {
  const f = importGenerationFixture(cleanup, 1)
  await runGlobal(f)
  await runStyle(f)
  const initialExecution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const truncatedHandle = openSlot(f, singleSlot, initialExecution)
  expect((await f.owner.executeImportGeneration({
    execution: initialExecution,
    handle: truncatedHandle,
    ordinal: 0,
    task: blueprintTask,
  })).outcome.finishReason).toBe('length')

  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, initialExecution)
  const large = makeLargeModel()
  const embeddingOnly: ModelProfile = { ...large, id: 'embed-only', purposes: ['embedding'] }
  fenceProjectSession(f.db)
  const reopened = f.openOwner('epoch-switch-pending', only(model, large, embeddingOnly))
  f.spy.mockClear()
  f.current.dispatch = stop

  expect(readWithPreferred(reopened, singleSlot, { recoverPendingBlueprintSplit: true })?.view.handle.runId)
    .toBe(truncatedHandle.runId)
  expect(readWithPreferred(reopened, singleSlot, { recoverPendingBlueprintSplit: true, preferredModelId: 'missing-model' })?.view.handle.runId)
    .toBe(truncatedHandle.runId)
  expect(readWithPreferred(reopened, singleSlot, { recoverPendingBlueprintSplit: true, preferredModelId: embeddingOnly.id })?.view.handle.runId)
    .toBe(truncatedHandle.runId)
  expect(readWithPreferred(reopened, singleSlot, { recoverPendingBlueprintSplit: true, preferredModelId: large.id }))
    .toBeNull()

  const resumed = ImportRunRepository.startOrResume(RUN, '换模型续跑').execution
  const switched = beginImport(reopened, singleSlot, resumed, large.id)
  expect(switched.handle.runId).not.toBe(truncatedHandle.runId)
  expect(switched.handle.rootActionId).not.toBe(truncatedHandle.rootActionId)
  expect(reopened.readImportGeneration(singleSlot, switched.handle.runId)?.modelId).toBe(large.id)
  expect(reopened.readImportGeneration(singleSlot, switched.handle.runId)?.blueprintRetryMode).toBeUndefined()
  expect(rootBudget(f, switched.handle.rootActionId).maxOutputPerRequest).toBe(8192)

  const done = await reopened.executeImportGeneration({
    execution: resumed,
    handle: switched.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(done.outcome.status).toBe('completed')
  expect(providerCalls(f)).toHaveLength(1)
  expect(providerCalls(f)[0]!.model.id).toBe(large.id)
  expect(providerCalls(f)[0]!.plan.options.maxTokens).toBe(8192)

  commitSlot(f, singleSlot, resumed, blueprintEffect(RUN, f.chapters)(switched.handle), reopened)
  expect(f.db.prepare('SELECT chapter_number FROM blueprints').pluck().all()).toEqual([1])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1651 未发 attempt 的 compact-single 空槽在换模型时作废旧空槽、不抛 MODEL_CHANGED 且清零 compact-single', async () => {
  const f = importGenerationFixture(cleanup, 1)
  await runGlobal(f)
  await runStyle(f)
  const initialExecution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const firstHandle = openSlot(f, singleSlot, initialExecution)
  await f.owner.executeImportGeneration({ execution: initialExecution, handle: firstHandle, ordinal: 0, task: blueprintTask })

  const compactSlotRun = beginImport(f.owner, singleSlot, initialExecution, model.id, {
    parentRootActionId: firstHandle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  expect(f.owner.readImportGeneration(singleSlot)?.blueprintRetryMode).toBe('compact-single')

  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, initialExecution)
  const large = makeLargeModel()
  const ownerWithBoth = f.openOwner('epoch-empty-slot-switch', only(model, large))
  f.spy.mockClear()
  f.current.dispatch = stop

  expect(readWithPreferred(ownerWithBoth, singleSlot)?.view.handle.runId).toBe(compactSlotRun.handle.runId)
  expect(readWithPreferred(ownerWithBoth, singleSlot, { preferredModelId: large.id })).toBeNull()

  const resumed = ImportRunRepository.startOrResume(RUN, '空槽换模型续跑').execution
  const switched = beginImport(ownerWithBoth, singleSlot, resumed, large.id)
  expect(switched.handle.runId).not.toBe(compactSlotRun.handle.runId)
  expect(switched.handle.rootActionId).not.toBe(compactSlotRun.handle.rootActionId)
  expect(ownerWithBoth.readImportGeneration(singleSlot, switched.handle.runId)?.modelId).toBe(large.id)
  expect(ownerWithBoth.readImportGeneration(singleSlot, switched.handle.runId)?.blueprintRetryMode).toBeUndefined()

  await expect(ownerWithBoth.executeImportGeneration({
    execution: resumed,
    handle: compactSlotRun.handle,
    ordinal: 0,
    task: blueprintTask,
  })).rejects.toThrow('GENERATION_IMPORT_EFFECT_STALE')

  const done = await ownerWithBoth.executeImportGeneration({
    execution: resumed,
    handle: switched.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(done.outcome.status).toBe('completed')
  expect(providerCalls(f)[0]!.model.id).toBe(large.id)
  expect(providerCalls(f)[0]!.plan.options.maxTokens).toBe(8192)
  commitSlot(f, singleSlot, resumed, blueprintEffect(RUN, f.chapters)(switched.handle), ownerWithBoth)
  expect(f.db.prepare('SELECT chapter_number FROM blueprints').pluck().all()).toEqual([1])
}, 60_000)

it('#1651 同模型调大 maxTokens 后重开新根按新上限请求，并清零 compact-single 恢复正常契约', async () => {
  const f = importGenerationFixture(cleanup, 1)
  const mutableModel: ModelProfile = structuredClone(model)
  const owner = f.openOwner('epoch-same-model-upgrade', id => (id === mutableModel.id ? mutableModel : null))
  await runGlobal(f)
  await runStyle(f)
  const initialExecution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const firstHandle = openSlot(f, singleSlot, initialExecution, owner)
  await owner.executeImportGeneration({ execution: initialExecution, handle: firstHandle, ordinal: 0, task: blueprintTask })

  const compactView = beginImport(owner, singleSlot, initialExecution, mutableModel.id, {
    parentRootActionId: firstHandle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner.executeImportGeneration({ execution: initialExecution, handle: compactView.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, initialExecution)

  mutableModel.maxTokens = 8192
  mutableModel.capabilities = { ...mutableModel.capabilities!, maxOutputTokens: 8192 }
  f.spy.mockClear()
  f.current.dispatch = stop

  expect(readWithPreferred(owner, singleSlot, { recoverPendingBlueprintSplit: true, preferredModelId: mutableModel.id }))
    .toBeNull()

  const resumed = ImportRunRepository.startOrResume(RUN, '调大输出续跑').execution
  const upgraded = beginImport(owner, singleSlot, resumed, mutableModel.id)
  expect(upgraded.handle.rootActionId).not.toBe(firstHandle.rootActionId)
  expect(rootBudget(f, upgraded.handle.rootActionId).maxOutputPerRequest).toBe(8192)
  expect(owner.readImportGeneration(singleSlot, upgraded.handle.runId)?.blueprintRetryMode).toBeUndefined()

  const done = await owner.executeImportGeneration({
    execution: resumed,
    handle: upgraded.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(done.outcome.status).toBe('completed')
  expect(providerCalls(f)[0]!.plan.options.maxTokens).toBe(8192)
  commitSlot(f, singleSlot, resumed, blueprintEffect(RUN, f.chapters)(upgraded.handle), owner)
  expect(f.db.prepare('SELECT chapter_number FROM blueprints').pluck().all()).toEqual([1])
}, 60_000)

it('#1651 同模型未改 maxTokens 但调低/关闭思考档位后，解除 compact-single 锁死并另开新根', async () => {
  const f = importGenerationFixture(cleanup, 1)
  const thinkingModel: ModelProfile = {
    ...model,
    id: 'thinking-model',
    modelName: 'custom-thinking-model',
    baseUrl: 'https://example.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'high',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'high'],
      providerValues: { off: 'off', low: 'low', high: 'high' },
    },
    capabilities: {
      contextWindowTokens: 65536,
      maxOutputTokens: 4096,
      reasoning: true,
      structuredOutput: true,
      usage: true,
    },
  }
  const owner = f.openOwner('epoch-reasoning-upgrade', id => (id === thinkingModel.id ? thinkingModel : null))
  const globalExecution = ImportRunRepository.startOrResume(RUN, '思考执行器').execution
  const globalSlot: ImportGenerationSlot = { runId: RUN, stage: 'global', batchId: 'done' }
  const globalRun = beginImport(owner, globalSlot, globalExecution, thinkingModel.id)
  await owner.executeImportGeneration({
    execution: globalExecution,
    handle: globalRun.handle,
    ordinal: 0,
    task: { purpose: 'import-global', output: 'structured-data', messages: [{ role: 'user', content: '全局' }] },
  })
  ImportRunRepository.prepareEffectReceipt({
    runId: RUN,
    stage: 'global',
    batchId: 'done',
    effectKey: 'global-facts',
    kind: 'project-global-facts',
    payload: {
      operationId: `novel-import-global-${RUN}`,
      expectedRosterRevision: 0,
      core: { genre: '现实', subGenre: '冒险', targetAudience: '通用', totalChapters: 1, wordsPerChapter: 900, plotStructure: 'three_act', narrativePov: 'third_limited', goldenFinger: '无', globalGuidance: '克制', premise: '海港', coreOutline: '寻信', worldSetting: '海港', protagonistProfile: '林岚', worldbuilding: '海港', synopsis: '寻信' },
      characterEntries: [{ name: '林岚', role: 'protagonist', gender: '未知', age: '18', appearance: '朴素', personality: '谨慎', background: '港口', abilities: '观察', motivation: '寻信', relationships: [], arc: '成长', notes: '待确认' }],
      generationRunHandle: globalRun.handle,
    },
  }, globalExecution)
  ImportRunRepository.commitEffectReceipt(RUN, 'global', 'done', globalExecution, Date.now(), owner.assertImportGenerationSources)
  ImportRunRepository.advanceStage(RUN, 'global', 'style', globalExecution)

  const styleSlot: ImportGenerationSlot = { runId: RUN, stage: 'style', batchId: 'done' }
  const styleRun = beginImport(owner, styleSlot, globalExecution, thinkingModel.id)
  await owner.executeImportGeneration({
    execution: globalExecution,
    handle: styleRun.handle,
    ordinal: 0,
    task: { purpose: 'import-style', output: 'visible-text', messages: [{ role: 'user', content: '文风' }] },
  })
  ImportRunRepository.prepareEffectReceipt({
    runId: RUN,
    stage: 'style',
    batchId: 'done',
    effectKey: 'writing-style',
    kind: 'project-writing-style',
    payload: { writingStyle: '克制', generationRunHandle: styleRun.handle },
  }, globalExecution)
  ImportRunRepository.commitEffectReceipt(RUN, 'style', 'done', globalExecution, Date.now(), owner.assertImportGenerationSources)
  ImportRunRepository.advanceStage(RUN, 'style', 'blueprints', globalExecution)

  const singleSlot = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated
  const firstRun = beginImport(owner, singleSlot, globalExecution, thinkingModel.id)
  await owner.executeImportGeneration({ execution: globalExecution, handle: firstRun.handle, ordinal: 0, task: blueprintTask })

  const compactEmpty = beginImport(owner, singleSlot, globalExecution, thinkingModel.id, {
    parentRootActionId: firstRun.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, globalExecution)

  thinkingModel.reasoningOverride = 'off'
  f.spy.mockClear()
  f.current.dispatch = stop

  expect(readWithPreferred(owner, singleSlot, { recoverPendingBlueprintSplit: true, preferredModelId: thinkingModel.id }))
    .toBeNull()

  const resumed = ImportRunRepository.startOrResume(RUN, '关闭思考续跑').execution
  const nextRun = beginImport(owner, singleSlot, resumed, thinkingModel.id)
  expect(nextRun.handle.runId).not.toBe(compactEmpty.handle.runId)
  expect(nextRun.handle.rootActionId).not.toBe(firstRun.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, nextRun.handle.runId)?.blueprintRetryMode).toBeUndefined()

  const done = await owner.executeImportGeneration({
    execution: resumed,
    handle: nextRun.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(done.outcome.status).toBe('completed')
  expect(providerCalls(f)[0]!.plan.options.reasoning).toEqual({
    adapter: 'openai-reasoning-effort',
    reasoningEffort: 'off',
  })
  commitSlot(f, singleSlot, resumed, blueprintEffect(RUN, f.chapters)(nextRun.handle), owner)
  expect(f.db.prepare('SELECT chapter_number FROM blueprints').pluck().all()).toEqual([1])
}, 60_000)

it('#1651 splitLineage 下旧根预算耗尽时：仅改温度或调小输出仍拒，换模型或调大输出开新根脱困', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const mutableOld: ModelProfile = structuredClone(model)
  const large = makeLargeModel()
  const owner = f.openOwner('epoch-split-unlock', only(mutableOld, large))

  await runGlobal(f)
  await runStyle(f)
  const exec1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, exec1, owner)
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })

  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)

  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  expect(() => beginImport(owner, child1Slot, exec1, mutableOld.id)).toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(() => beginImport(owner, child1Slot, exec1, large.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  mutableOld.temperature = 0.2
  expect(() => beginImport(owner, child1Slot, exec1, mutableOld.id)).toThrow('ROOT_BUDGET_EXHAUSTED')
  mutableOld.maxTokens = 1024
  mutableOld.capabilities = { ...mutableOld.capabilities!, maxOutputTokens: 1024 }
  expect(() => beginImport(owner, child1Slot, exec1, mutableOld.id)).toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(f.db.prepare('SELECT COUNT(*) FROM generation_roots').pluck().get()).toBe(1)

  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)
  const exec2 = ImportRunRepository.startOrResume(RUN, '新代际换模型').execution
  f.spy.mockClear()
  f.current.dispatch = stop

  const child1Switched = beginImport(owner, child1Slot, exec2, large.id)
  expect(child1Switched.handle.rootActionId).not.toBe(handle123.rootActionId)
  expect(rootBudget(f, child1Switched.handle.rootActionId).maxOutputPerRequest).toBe(8192)
  await owner.executeImportGeneration({ execution: exec2, handle: child1Switched.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.model.id).toBe(large.id)
  expect(providerCalls(f)[0]!.plan.options.maxTokens).toBe(8192)
  commitSlot(f, child1Slot, exec2, blueprintEffect(RUN, f.chapters.slice(0, 1))(child1Switched.handle), owner)
}, 60_000)

it('#1651 splitLineage 下同模型调大 maxTokens 也解除旧根小上限与 ROOT_BUDGET_EXHAUSTED 锁定', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const mutableOld: ModelProfile = structuredClone(model)
  const owner = f.openOwner('epoch-split-capacity', id => (id === mutableOld.id ? mutableOld : null))

  await runGlobal(f)
  await runStyle(f)
  const exec1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, exec1, owner)
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })

  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  mutableOld.maxTokens = 8192
  mutableOld.capabilities = { ...mutableOld.capabilities!, maxOutputTokens: 8192 }
  f.spy.mockClear()
  f.current.dispatch = stop

  const exec2 = ImportRunRepository.startOrResume(RUN, '同模型调大输出续跑').execution
  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const child1Upgraded = beginImport(owner, child1Slot, exec2, mutableOld.id)
  expect(child1Upgraded.handle.rootActionId).not.toBe(handle123.rootActionId)
  expect(rootBudget(f, child1Upgraded.handle.rootActionId).maxOutputPerRequest).toBe(8192)
  await owner.executeImportGeneration({ execution: exec2, handle: child1Upgraded.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.plan.options.maxTokens).toBe(8192)
  commitSlot(f, child1Slot, exec2, blueprintEffect(RUN, f.chapters.slice(0, 1))(child1Upgraded.handle), owner)
}, 60_000)

it('#1651 已有完整 stop 未提交产出的槽位不因传 preferredModelId 被丢弃，同执行代际跨阶段流转维持原模型钉扎', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const large = makeLargeModel()
  const owner = f.openOwner('epoch-preserve-completed', only(model, large))

  const exec1 = ImportRunRepository.startOrResume(RUN, '同代际执行器').execution
  const globalSlot: ImportGenerationSlot = { runId: RUN, stage: 'global', batchId: 'done' }
  const globalRun = beginImport(owner, globalSlot, exec1, model.id)
  await owner.executeImportGeneration({
    execution: exec1,
    handle: globalRun.handle,
    ordinal: 0,
    task: { purpose: 'import-global', output: 'structured-data', messages: [{ role: 'user', content: '全局' }] },
  })

  expect(readWithPreferred(owner, globalSlot, { preferredModelId: large.id })?.view.handle.runId)
    .toBe(globalRun.handle.runId)

  ImportRunRepository.prepareEffectReceipt({
    runId: RUN,
    stage: 'global',
    batchId: 'done',
    effectKey: 'global-facts',
    kind: 'project-global-facts',
    payload: {
      operationId: `novel-import-global-${RUN}`,
      expectedRosterRevision: 0,
      core: { genre: '现实', subGenre: '冒险', targetAudience: '通用', totalChapters: 3, wordsPerChapter: 900, plotStructure: 'three_act', narrativePov: 'third_limited', goldenFinger: '无', globalGuidance: '克制', premise: '海港', coreOutline: '寻信', worldSetting: '海港', protagonistProfile: '林岚', worldbuilding: '海港', synopsis: '寻信' },
      characterEntries: [{ name: '林岚', role: 'protagonist', gender: '未知', age: '18', appearance: '朴素', personality: '谨慎', background: '港口', abilities: '观察', motivation: '寻信', relationships: [], arc: '成长', notes: '待确认' }],
      generationRunHandle: globalRun.handle,
    },
  }, exec1)
  ImportRunRepository.commitEffectReceipt(RUN, 'global', 'done', exec1, Date.now(), owner.assertImportGenerationSources)
  ImportRunRepository.advanceStage(RUN, 'global', 'style', exec1)

  const styleSlot: ImportGenerationSlot = { runId: RUN, stage: 'style', batchId: 'done' }
  const styleRun = beginImport(owner, styleSlot, exec1, large.id)
  expect(styleRun.handle.rootActionId).toBe(globalRun.handle.rootActionId)
  expect(owner.readImportGeneration(styleSlot, styleRun.handle.runId)?.modelId).toBe(model.id)
}, 60_000)

it('#1651 同模型仅调高思考档位不视作有效输出能力提升，仍继承 compact-single；各类思考指令降档与预算缩减判定准确', async () => {
  expect(isReasoningBudgetReduced(
    { adapter: 'gemini-thinking-budget', thinkingBudget: 8192 },
    true,
    { adapter: 'gemini-thinking-budget', thinkingBudget: 2048 },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-thinking-budget', thinkingBudget: 4096 },
    true,
    { adapter: 'openai-thinking-budget', thinkingBudget: 0 },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    { adapter: 'deepseek-v4-thinking', thinking: 'enabled', reasoningEffort: 'high' },
    true,
    { adapter: 'deepseek-v4-thinking', thinking: 'disabled' },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    { adapter: 'siliconflow-v4-thinking', reasoningEffort: 'max' },
    true,
    { adapter: 'siliconflow-v4-thinking', reasoningEffort: 'high' },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    { adapter: 'gemini-thinking-level', thinkingLevel: 'high' },
    true,
    { adapter: 'gemini-thinking-level', thinkingLevel: 'low' },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    null,
    true,
    { adapter: 'deepseek-v4-thinking', thinking: 'disabled' },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    null,
    false,
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'off' },
  )).toBe(false)
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
    true,
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'high' },
  )).toBe(false)
  expect(isReasoningBudgetReduced(
    { adapter: 'gemini-thinking-budget', thinkingBudget: 2048 },
    true,
    { adapter: 'gemini-thinking-budget', thinkingBudget: 4096 },
  )).toBe(false)

  const f = importGenerationFixture(cleanup, 1)
  const thinkingModel: ModelProfile = {
    ...model,
    id: 'thinking-increase-model',
    modelName: 'custom-thinking-model',
    baseUrl: 'https://example.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'low',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'high'],
      providerValues: { off: 'off', low: 'low', high: 'high' },
    },
    capabilities: {
      contextWindowTokens: 65536,
      maxOutputTokens: 4096,
      reasoning: true,
      structuredOutput: true,
      usage: true,
    },
  }
  const owner = f.openOwner('epoch-reasoning-increase', id => (id === thinkingModel.id ? thinkingModel : null))
  const exec1 = ImportRunRepository.startOrResume(RUN, '思考升档执行器').execution
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const firstRun = beginImport(owner, singleSlot, exec1, thinkingModel.id)
  await owner.executeImportGeneration({ execution: exec1, handle: firstRun.handle, ordinal: 0, task: blueprintTask })

  const compactRun = beginImport(owner, singleSlot, exec1, thinkingModel.id, {
    parentRootActionId: firstRun.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner.executeImportGeneration({ execution: exec1, handle: compactRun.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  thinkingModel.reasoningOverride = 'high'
  const exec2 = ImportRunRepository.startOrResume(RUN, '升档续跑').execution
  const retried = beginImport(owner, singleSlot, exec2, thinkingModel.id)
  expect(retried.handle.rootActionId).toBe(firstRun.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, retried.handle.runId)?.blueprintRetryMode).toBe('compact-single')
}, 60_000)

it('#1651 P0-1 有效输出上限左右同口径夹紧：默认 65536 的 gpt-4.1 改温度/调小上限与 Qwen3.8 虚调上限均判 unchanged，不绕过预算或清零 compact-single', async () => {
  const f1 = importGenerationFixture(cleanup, 3)
  const gpt41Default: ModelProfile = {
    ...model,
    id: 'gpt-41-default',
    name: 'GPT-4.1 默认上限',
    provider: 'openai',
    protocol: 'openai',
    modelName: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    maxTokens: 65_536,
    capabilities: undefined,
  }
  const owner1 = f1.openOwner('epoch-p0-1-gpt41', only(gpt41Default))
  const exec1 = ImportRunRepository.startOrResume(RUN, 'gpt41执行器').execution
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f1.chapters)

  f1.current.dispatch = lengthTruncated
  const handle123 = beginImport(owner1, slot123, exec1, gpt41Default.id).handle
  await owner1.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner1.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  expect(rootBudget(f1, handle123.rootActionId).maxOutputPerRequest).toBe(32_768)

  const exhaustedElapsed = rootBudget(f1, handle123.rootActionId).maxActiveElapsedMs
  f1.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)
  const exec2 = ImportRunRepository.startOrResume(RUN, 'gpt41改温度续跑').execution
  const child1Slot = blueprintSlot(RUN, f1.chapters.slice(0, 1))
  const run123 = new GenerationRunRepository(() => f1.db).get(handle123.runId)

  gpt41Default.temperature = 0.5
  expect(evaluateImportModelTransition({
    previousRun: run123,
    candidateModelId: gpt41Default.id,
    allowModelSwitch: true,
    loadModel: only(gpt41Default),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })
  expect(() => beginImport(owner1, child1Slot, exec2, gpt41Default.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  gpt41Default.maxTokens = 40_000
  expect(evaluateImportModelTransition({
    previousRun: run123,
    candidateModelId: gpt41Default.id,
    allowModelSwitch: true,
    loadModel: only(gpt41Default),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })
  expect(() => beginImport(owner1, child1Slot, exec2, gpt41Default.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const f2 = importGenerationFixture(cleanup, 1)
  const qwen: ModelProfile = {
    ...model,
    id: 'sf-qwen38',
    name: '硅基 Qwen3.8',
    provider: 'siliconflow',
    protocol: 'openai',
    modelName: 'Qwen/Qwen3.8-27B',
    baseUrl: 'https://api.siliconflow.cn/v1',
    maxTokens: 16_384,
    capabilities: undefined,
  }
  const owner2 = f2.openOwner('epoch-p0-1-qwen', only(qwen))
  const qExec1 = ImportRunRepository.startOrResume(RUN, 'qwen执行器').execution
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f2.chapters)

  f2.current.dispatch = lengthTruncated
  const qFirst = beginImport(owner2, singleSlot, qExec1, qwen.id)
  await owner2.executeImportGeneration({ execution: qExec1, handle: qFirst.handle, ordinal: 0, task: blueprintTask })
  const qCompact = beginImport(owner2, singleSlot, qExec1, qwen.id, {
    parentRootActionId: qFirst.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner2.executeImportGeneration({ execution: qExec1, handle: qCompact.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, qExec1)

  qwen.maxTokens = 32_768
  const qExec2 = ImportRunRepository.startOrResume(RUN, 'qwen虚调上限续跑').execution
  const qRetry = beginImport(owner2, singleSlot, qExec2, qwen.id)
  expect(qRetry.handle.rootActionId).toBe(qFirst.handle.rootActionId)
  expect(owner2.readImportGeneration(singleSlot, qRetry.handle.runId)?.blueprintRetryMode).toBe('compact-single')

  const f3 = importGenerationFixture(cleanup, 1)
  const qwenSmall: ModelProfile = { ...qwen, id: 'sf-qwen38-small', maxTokens: 8_192 }
  const owner3 = f3.openOwner('epoch-p0-1-qwen-real', only(qwenSmall))
  const q3Exec1 = ImportRunRepository.startOrResume(RUN, 'qwen小上限执行器').execution
  f3.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot3 = blueprintSlot(RUN, f3.chapters)
  f3.current.dispatch = lengthTruncated
  const q3First = beginImport(owner3, slot3, q3Exec1, qwenSmall.id)
  await owner3.executeImportGeneration({ execution: q3Exec1, handle: q3First.handle, ordinal: 0, task: blueprintTask })
  const q3Run = new GenerationRunRepository(() => f3.db).get(q3First.handle.runId)
  qwenSmall.maxTokens = 16_384
  expect(evaluateImportModelTransition({
    previousRun: q3Run,
    candidateModelId: qwenSmall.id,
    allowModelSwitch: true,
    loadModel: only(qwenSmall),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'capacity-upgraded', modelId: qwenSmall.id, reason: 'max-output-increased' })
}, 60_000)

it('#1651 P0-2 不得把 current===undefined（超范围不支持/清空映射/参数解析抛错）误判为降低思考', async () => {
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
    true,
    undefined,
  )).toBe(false)
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-thinking-budget', thinkingBudget: 1024 },
    null,
    undefined,
  )).toBe(false)

  const f = importGenerationFixture(cleanup, 1)
  const probedBase: ModelProfile = {
    ...model,
    id: 'probed-relay',
    name: '实测中转模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'deepseek-r1',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 8192,
    reasoningOverride: 'low',
    capabilities: undefined,
  }
  const requestUrl = resolveReasoningRequestFingerprint(probedBase)!
  const probedModel: ModelProfile = {
    ...probedBase,
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
    reasoningMappingProvenance: {
      source: 'probed',
      probedFor: { protocol: 'openai', requestUrl, modelName: 'deepseek-r1' },
      probedAt: new Date().toISOString(),
    },
  }
  const owner = f.openOwner('epoch-p0-2', only(probedModel))
  const exec1 = ImportRunRepository.startOrResume(RUN, 'probed执行器').execution
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const first = beginImport(owner, singleSlot, exec1, probedModel.id)
  await owner.executeImportGeneration({ execution: exec1, handle: first.handle, ordinal: 0, task: blueprintTask })
  const compact = beginImport(owner, singleSlot, exec1, probedModel.id, {
    parentRootActionId: first.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner.executeImportGeneration({ execution: exec1, handle: compact.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  const compactRun = new GenerationRunRepository(() => f.db).get(compact.handle.runId)
  probedModel.reasoningOverride = 'high'
  expect(evaluateImportModelTransition({
    previousRun: compactRun,
    candidateModelId: probedModel.id,
    allowModelSwitch: true,
    loadModel: only(probedModel),
    previousReasoning: { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })

  const exec2 = ImportRunRepository.startOrResume(RUN, '超范围调高续跑').execution
  const raisedRetry = beginImport(owner, singleSlot, exec2, probedModel.id)
  expect(raisedRetry.handle.rootActionId).toBe(first.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, raisedRetry.handle.runId)?.blueprintRetryMode).toBe('compact-single')

  probedModel.reasoningOverride = 'auto'
  probedModel.reasoningMapping = undefined
  probedModel.reasoningMappingProvenance = undefined
  expect(evaluateImportModelTransition({
    previousRun: compactRun,
    candidateModelId: probedModel.id,
    allowModelSwitch: true,
    loadModel: only(probedModel),
    previousReasoning: { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })

  const kimiInvalid: ModelProfile = {
    ...probedModel,
    provider: 'custom',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    modelName: 'moonshot-v1-32k',
    temperature: 2,
    reasoningOverride: 'off',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
  }
  const fKimi = importGenerationFixture(cleanup, 1)
  const kimiValid: ModelProfile = { ...kimiInvalid, temperature: 0.7, reasoningOverride: 'low' }
  const kimiOwner = fKimi.openOwner('epoch-p0-2-kimi', only(kimiValid))
  const kExec = ImportRunRepository.startOrResume(RUN, 'kimi执行器').execution
  fKimi.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const kSlot = blueprintSlot(RUN, fKimi.chapters)
  fKimi.current.dispatch = lengthTruncated
  const kRunView = beginImport(kimiOwner, kSlot, kExec, kimiValid.id)
  await kimiOwner.executeImportGeneration({ execution: kExec, handle: kRunView.handle, ordinal: 0, task: blueprintTask })
  const kRun = new GenerationRunRepository(() => fKimi.db).get(kRunView.handle.runId)
  expect(evaluateImportModelTransition({
    previousRun: kRun,
    candidateModelId: kimiValid.id,
    allowModelSwitch: true,
    loadModel: only(kimiInvalid),
    previousReasoning: { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })
}, 60_000)

it('#1651 P1-1 主力思考模型首次关闭或调低思考（Qwen3.8 / 中转站配映射 / Gemini 3 minimal）解锁并清零 compact-single', async () => {
  const f1 = importGenerationFixture(cleanup, 1)
  const qwen: ModelProfile = {
    ...model,
    id: 'sf-qwen38-off',
    name: '硅基 Qwen3.8',
    provider: 'siliconflow',
    protocol: 'openai',
    modelName: 'Qwen/Qwen3.8-27B',
    baseUrl: 'https://api.siliconflow.cn/v1',
    maxTokens: 16_384,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const owner1 = f1.openOwner('epoch-p1-1-qwen', only(qwen))
  const exec1 = ImportRunRepository.startOrResume(RUN, 'qwen默认思考').execution
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot1 = blueprintSlot(RUN, f1.chapters)

  f1.current.dispatch = lengthTruncated
  const qFirst = beginImport(owner1, slot1, exec1, qwen.id)
  await owner1.executeImportGeneration({ execution: exec1, handle: qFirst.handle, ordinal: 0, task: blueprintTask })
  const qCompact = beginImport(owner1, slot1, exec1, qwen.id, {
    parentRootActionId: qFirst.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner1.executeImportGeneration({ execution: exec1, handle: qCompact.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  qwen.reasoningOverride = 'medium'
  expect(evaluateImportModelTransition({
    previousRun: new GenerationRunRepository(() => f1.db).get(qCompact.handle.runId),
    candidateModelId: qwen.id,
    allowModelSwitch: true,
    loadModel: only(qwen),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })

  qwen.reasoningOverride = 'off'
  f1.spy.mockClear()
  f1.current.dispatch = stop
  expect(readWithPreferred(owner1, slot1, { recoverPendingBlueprintSplit: true, preferredModelId: qwen.id })).toBeNull()
  const exec2 = ImportRunRepository.startOrResume(RUN, 'qwen关思考续跑').execution
  const qUnlocked = beginImport(owner1, slot1, exec2, qwen.id)
  expect(qUnlocked.handle.rootActionId).not.toBe(qFirst.handle.rootActionId)
  expect(owner1.readImportGeneration(slot1, qUnlocked.handle.runId)?.blueprintRetryMode).toBeUndefined()
  await owner1.executeImportGeneration({ execution: exec2, handle: qUnlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f1)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-thinking-budget', thinkingBudget: 0 })

  const f2 = importGenerationFixture(cleanup, 1)
  const relay: ModelProfile = {
    ...model,
    id: 'relay-r1',
    name: '中转 DeepSeek R1',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'deepseek-r1',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 8192,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const owner2 = f2.openOwner('epoch-p1-1-relay', only(relay))
  const rExec1 = ImportRunRepository.startOrResume(RUN, 'relay首次无映射').execution
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot2 = blueprintSlot(RUN, f2.chapters)
  f2.current.dispatch = lengthTruncated
  const rFirst = beginImport(owner2, slot2, rExec1, relay.id)
  await owner2.executeImportGeneration({ execution: rExec1, handle: rFirst.handle, ordinal: 0, task: blueprintTask })
  const rCompact = beginImport(owner2, slot2, rExec1, relay.id, {
    parentRootActionId: rFirst.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner2.executeImportGeneration({ execution: rExec1, handle: rCompact.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, rExec1)

  relay.reasoningMapping = {
    adapter: 'openai-reasoning-effort',
    supportedEfforts: ['off', 'low', 'high'],
    providerValues: { off: 'off', low: 'low', high: 'high' },
  }
  relay.reasoningOverride = 'high'
  expect(evaluateImportModelTransition({
    previousRun: new GenerationRunRepository(() => f2.db).get(rCompact.handle.runId),
    candidateModelId: relay.id,
    allowModelSwitch: true,
    loadModel: only(relay),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })

  relay.reasoningOverride = 'low'
  const rExec2 = ImportRunRepository.startOrResume(RUN, 'relay配映射降档').execution
  f2.spy.mockClear()
  f2.current.dispatch = stop
  const rUnlocked = beginImport(owner2, slot2, rExec2, relay.id)
  expect(rUnlocked.handle.rootActionId).not.toBe(rFirst.handle.rootActionId)
  expect(owner2.readImportGeneration(slot2, rUnlocked.handle.runId)?.blueprintRetryMode).toBeUndefined()

  const f3 = importGenerationFixture(cleanup, 1)
  const gemini: ModelProfile = {
    ...model,
    id: 'gemini-3-flash',
    name: 'Gemini 3 Flash',
    provider: 'gemini',
    protocol: 'gemini',
    modelName: 'gemini-3-flash-preview',
    baseUrl: 'https://generativelanguage.googleapis.com',
    maxTokens: 65_536,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const owner3 = f3.openOwner('epoch-p1-1-gemini', only(gemini))
  const gExec1 = ImportRunRepository.startOrResume(RUN, 'gemini默认').execution
  f3.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot3 = blueprintSlot(RUN, f3.chapters)
  f3.current.dispatch = lengthTruncated
  const gFirst = beginImport(owner3, slot3, gExec1, gemini.id)
  await owner3.executeImportGeneration({ execution: gExec1, handle: gFirst.handle, ordinal: 0, task: blueprintTask })
  const gRun = new GenerationRunRepository(() => f3.db).get(gFirst.handle.runId)
  gemini.reasoningOverride = 'off'
  expect(evaluateImportModelTransition({
    previousRun: gRun,
    candidateModelId: gemini.id,
    allowModelSwitch: true,
    loadModel: only(gemini),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'capacity-upgraded', modelId: gemini.id, reason: 'reasoning-reduced' })
  expect(isReasoningBudgetReduced(
    null,
    true,
    { adapter: 'gemini-thinking-level', thinkingLevel: 'minimal' },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    { adapter: 'gemini-thinking-level', thinkingLevel: 'minimal' },
    true,
    { adapter: 'gemini-thinking-level', thinkingLevel: 'low' },
  )).toBe(false)
}, 60_000)

it('#1651 CodeRabbit 自定义推理映射字符串按归一化逻辑档位比较降档，未识别字符串失败封闭', async () => {
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'high' },
    true,
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'ultra_custom' },
  )).toBe(false)

  const f = importGenerationFixture(cleanup, 1)
  const customMapped: ModelProfile = {
    ...model,
    id: 'custom-wire-reasoning',
    name: '自定义思考词',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'custom-thinker',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'high',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'high'],
      providerValues: { off: 'off', low: 'light', high: 'intensive' },
    },
    capabilities: undefined,
  }
  const owner = f.openOwner('epoch-custom-wire', only(customMapped))
  const exec1 = ImportRunRepository.startOrResume(RUN, '自定义词执行器').execution
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const first = beginImport(owner, singleSlot, exec1, customMapped.id)
  await owner.executeImportGeneration({ execution: exec1, handle: first.handle, ordinal: 0, task: blueprintTask })
  const compact = beginImport(owner, singleSlot, exec1, customMapped.id, {
    parentRootActionId: first.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner.executeImportGeneration({ execution: exec1, handle: compact.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  customMapped.reasoningOverride = 'low'
  f.spy.mockClear()
  f.current.dispatch = stop
  const exec2 = ImportRunRepository.startOrResume(RUN, '自定义词降档续跑').execution
  const downgraded = beginImport(owner, singleSlot, exec2, customMapped.id)
  expect(downgraded.handle.rootActionId).not.toBe(first.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, downgraded.handle.runId)?.blueprintRetryMode).toBeUndefined()
  await owner.executeImportGeneration({ execution: exec2, handle: downgraded.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.plan.options.reasoning).toEqual({
    adapter: 'openai-reasoning-effort',
    reasoningEffort: 'light',
  })
}, 60_000)

it('#1651 P1-2 直接编辑原模型条目更换底层 modelName/baseUrl/protocol/provider（model.id 未变）判 switched-model 解锁旧根并清零 compact-single', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const relayEntry: ModelProfile = {
    ...model,
    id: 'single-relay-entry',
    name: '主力中转',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'deepseek-r1',
    baseUrl: 'https://relay-a.invalid/v1',
    maxTokens: 8192,
    capabilities: undefined,
  }
  const owner = f.openOwner('epoch-p1-2', only(relayEntry))
  const exec1 = ImportRunRepository.startOrResume(RUN, '中转执行器').execution
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = beginImport(owner, slot123, exec1, relayEntry.id).handle
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  const run123 = new GenerationRunRepository(() => f.db).get(handle123.runId)
  relayEntry.baseUrl = 'https://relay-a.invalid/v1/'
  expect(evaluateImportModelTransition({
    previousRun: run123,
    candidateModelId: relayEntry.id,
    allowModelSwitch: true,
    loadModel: only(relayEntry),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })

  relayEntry.baseUrl = 'https://relay-b.invalid/v1'
  expect(evaluateImportModelTransition({
    previousRun: run123,
    candidateModelId: relayEntry.id,
    allowModelSwitch: true,
    loadModel: only(relayEntry),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'switched-model', previousModelId: relayEntry.id, nextModelId: relayEntry.id })

  relayEntry.baseUrl = 'https://relay-a.invalid/v1'
  relayEntry.modelName = 'deepseek-chat'
  relayEntry.maxTokens = 4096
  const exec2 = ImportRunRepository.startOrResume(RUN, '原地改名换模型').execution
  f.spy.mockClear()
  f.current.dispatch = stop
  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const switched = beginImport(owner, child1Slot, exec2, relayEntry.id)
  expect(switched.handle.rootActionId).not.toBe(handle123.rootActionId)
  expect(rootBudget(f, switched.handle.rootActionId).maxOutputPerRequest).toBe(4096)
  await owner.executeImportGeneration({ execution: exec2, handle: switched.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.model.modelName).toBe('deepseek-chat')
  expect(providerCalls(f)[0]!.plan.options.maxTokens).toBe(4096)
}, 60_000)

it('#1651 P1-3 reasoningEvidenceFor 按真实阶段映射（blueprints->extraction / style->review）并在 splitLineage 空子槽回溯父槽证据', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const deepseek: ModelProfile = {
    ...model,
    id: 'ds-v4-flash',
    name: 'DeepSeek V4 Flash',
    provider: 'deepseek',
    protocol: 'openai',
    modelName: 'deepseek-v4-flash',
    baseUrl: 'https://api.deepseek.com',
    maxTokens: 16_384,
    reasoningOverride: 'high',
    capabilities: undefined,
  }
  const owner = f.openOwner('epoch-p1-3', only(deepseek))
  const exec1 = ImportRunRepository.startOrResume(RUN, 'ds执行器').execution
  f.db.prepare("UPDATE import_runs SET stage='style' WHERE id=?").run(RUN)
  const styleSlot: ImportGenerationSlot = { runId: RUN, stage: 'style', batchId: 'done' }
  const styleRun = beginImport(owner, styleSlot, exec1, deepseek.id)
  await owner.executeImportGeneration({
    execution: exec1,
    handle: styleRun.handle,
    ordinal: 0,
    task: { purpose: 'import-style', output: 'visible-text', messages: [{ role: 'user', content: '文风' }] },
  })
  ImportRunRepository.prepareEffectReceipt({
    runId: RUN,
    stage: 'style',
    batchId: 'done',
    effectKey: 'writing-style',
    kind: 'project-writing-style',
    payload: { writingStyle: '克制', generationRunHandle: styleRun.handle },
  }, exec1)
  ImportRunRepository.commitEffectReceipt(RUN, 'style', 'done', exec1, Date.now(), owner.assertImportGenerationSources)
  ImportRunRepository.advanceStage(RUN, 'style', 'blueprints', exec1)

  const slot123 = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated
  const handle123 = beginImport(owner, slot123, exec1, deepseek.id).handle
  await owner.executeImportGeneration({
    execution: exec1,
    handle: handle123,
    ordinal: 0,
    task: { purpose: 'import-chapter-blueprints', output: 'structured-data', messages: [{ role: 'user', content: '无显式stage历史任务' }] },
  })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })

  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const child1Empty = beginImport(owner, child1Slot, exec1, deepseek.id)
  expect(child1Empty.handle.rootActionId).toBe(handle123.rootActionId)

  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  deepseek.reasoningOverride = 'auto'
  f.spy.mockClear()
  f.current.dispatch = stop
  expect(readWithPreferred(owner, child1Slot, { preferredModelId: deepseek.id })).toBeNull()

  const exec2 = ImportRunRepository.startOrResume(RUN, '空子槽回溯父槽降思考').execution
  const child1Unlocked = beginImport(owner, child1Slot, exec2, deepseek.id)
  expect(child1Unlocked.handle.rootActionId).not.toBe(handle123.rootActionId)
  await owner.executeImportGeneration({ execution: exec2, handle: child1Unlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.plan.options.reasoning).toEqual({
    adapter: 'deepseek-v4-thinking',
    thinking: 'disabled',
  })

  const fStyle = importGenerationFixture(cleanup, 1)
  const dsStyle: ModelProfile = { ...deepseek, id: 'ds-style', reasoningOverride: 'high' }
  const styleOwner = fStyle.openOwner('epoch-p1-3-style', only(dsStyle))
  const sExec1 = ImportRunRepository.startOrResume(RUN, 'style执行器').execution
  fStyle.db.prepare("UPDATE import_runs SET stage='style' WHERE id=?").run(RUN)
  fStyle.current.dispatch = lengthTruncated
  const sFirst = beginImport(styleOwner, styleSlot, sExec1, dsStyle.id)
  await styleOwner.executeImportGeneration({
    execution: sExec1,
    handle: sFirst.handle,
    ordinal: 0,
    task: { purpose: 'import-style', output: 'visible-text', messages: [{ role: 'user', content: '无stage历史文风' }] },
  })
  ImportRunRepository.fail(RUN, 'style', { code: 'OUTPUT_TOO_LONG' }, sExec1)
  dsStyle.reasoningOverride = 'auto'
  const sExec2 = ImportRunRepository.startOrResume(RUN, 'style切auto维持review高档').execution
  const sRetry = beginImport(styleOwner, styleSlot, sExec2, dsStyle.id)
  expect(sRetry.handle.rootActionId).toBe(sFirst.handle.rootActionId)
}, 60_000)

it('#1651 Codex P1 capacity-upgraded 必须绑定经验证的模型 ID，同代际钉扎或无效候选不得静默切换或租借未校验模型', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const mutableA: ModelProfile = structuredClone(model)
  const modelB = makeLargeModel()
  const owner = f.openOwner('epoch-codex-p1', only(mutableA, modelB))

  const exec1 = ImportRunRepository.startOrResume(RUN, '同代际升级执行器').execution
  const globalSlot: ImportGenerationSlot = { runId: RUN, stage: 'global', batchId: 'done' }
  const globalRun = beginImport(owner, globalSlot, exec1, mutableA.id)
  await owner.executeImportGeneration({
    execution: exec1,
    handle: globalRun.handle,
    ordinal: 0,
    task: { purpose: 'import-global', output: 'structured-data', messages: [{ role: 'user', content: '全局' }] },
  })
  ImportRunRepository.prepareEffectReceipt({
    runId: RUN,
    stage: 'global',
    batchId: 'done',
    effectKey: 'global-facts',
    kind: 'project-global-facts',
    payload: {
      operationId: `novel-import-global-${RUN}`,
      expectedRosterRevision: 0,
      core: { genre: '现实', subGenre: '冒险', targetAudience: '通用', totalChapters: 3, wordsPerChapter: 900, plotStructure: 'three_act', narrativePov: 'third_limited', goldenFinger: '无', globalGuidance: '克制', premise: '海港', coreOutline: '寻信', worldSetting: '海港', protagonistProfile: '林岚', worldbuilding: '海港', synopsis: '寻信' },
      characterEntries: [{ name: '林岚', role: 'protagonist', gender: '未知', age: '18', appearance: '朴素', personality: '谨慎', background: '港口', abilities: '观察', motivation: '寻信', relationships: [], arc: '成长', notes: '待确认' }],
      generationRunHandle: globalRun.handle,
    },
  }, exec1)
  ImportRunRepository.commitEffectReceipt(RUN, 'global', 'done', exec1, Date.now(), owner.assertImportGenerationSources)
  ImportRunRepository.advanceStage(RUN, 'global', 'style', exec1)

  mutableA.maxTokens = 8192
  mutableA.capabilities = { ...mutableA.capabilities!, maxOutputTokens: 8192 }
  f.spy.mockClear()

  const styleSlot: ImportGenerationSlot = { runId: RUN, stage: 'style', batchId: 'done' }
  const styleRun = beginImport(owner, styleSlot, exec1, modelB.id)
  expect(styleRun.handle.rootActionId).not.toBe(globalRun.handle.rootActionId)
  expect(owner.readImportGeneration(styleSlot, styleRun.handle.runId)?.modelId).toBe(mutableA.id)
  await owner.executeImportGeneration({
    execution: exec1,
    handle: styleRun.handle,
    ordinal: 0,
    task: { purpose: 'import-style', output: 'visible-text', messages: [{ role: 'user', content: '文风' }] },
  })
  expect(providerCalls(f)[0]!.model.id).toBe(mutableA.id)
  expect(providerCalls(f)[0]!.plan.options.maxTokens).toBe(8192)
  ImportRunRepository.prepareEffectReceipt({
    runId: RUN,
    stage: 'style',
    batchId: 'done',
    effectKey: 'writing-style',
    kind: 'project-writing-style',
    payload: { writingStyle: '克制', generationRunHandle: styleRun.handle },
  }, exec1)
  ImportRunRepository.commitEffectReceipt(RUN, 'style', 'done', exec1, Date.now(), owner.assertImportGenerationSources)
  ImportRunRepository.advanceStage(RUN, 'style', 'blueprints', exec1)

  mutableA.maxTokens = 16_384
  mutableA.capabilities = { ...mutableA.capabilities!, maxOutputTokens: 16_384 }
  const bpSlot = blueprintSlot(RUN, f.chapters)
  const bpRun = beginImport(owner, bpSlot, exec1, '未注册模型')
  expect(owner.readImportGeneration(bpSlot, bpRun.handle.runId)?.modelId).toBe(mutableA.id)
}, 60_000)

it('#1651 Codex P2 + P2-1 换模型或能力升级时连同显式 compact-single 一起清零，且 begin 事务内重检校验既有模型一致', async () => {
  const f1 = importGenerationFixture(cleanup, 1)
  const mutableA: ModelProfile = structuredClone(model)
  const modelB = makeLargeModel()
  const owner1 = f1.openOwner('epoch-codex-p2-compact', only(mutableA, modelB))
  const exec1 = ImportRunRepository.startOrResume(RUN, '显式compact执行器').execution
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f1.chapters)

  f1.current.dispatch = lengthTruncated
  const first = beginImport(owner1, singleSlot, exec1, mutableA.id)
  await owner1.executeImportGeneration({ execution: exec1, handle: first.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  const exec2 = ImportRunRepository.startOrResume(RUN, '换模型带显式compact').execution
  const switchedExplicitCompact = beginImport(owner1, singleSlot, exec2, modelB.id, {
    importBlueprintRetryMode: 'compact-single',
  })
  expect(switchedExplicitCompact.handle.rootActionId).not.toBe(first.handle.rootActionId)
  expect(owner1.readImportGeneration(singleSlot, switchedExplicitCompact.handle.runId)?.modelId).toBe(modelB.id)
  expect(owner1.readImportGeneration(singleSlot, switchedExplicitCompact.handle.runId)?.blueprintRetryMode).toBeUndefined()

  const f2 = importGenerationFixture(cleanup, 1)
  const mutableUp: ModelProfile = structuredClone(model)
  const owner2 = f2.openOwner('epoch-codex-p2-upgrade', only(mutableUp))
  const uExec1 = ImportRunRepository.startOrResume(RUN, '升级显式compact执行器').execution
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot2 = blueprintSlot(RUN, f2.chapters)
  f2.current.dispatch = lengthTruncated
  const uFirst = beginImport(owner2, slot2, uExec1, mutableUp.id)
  await owner2.executeImportGeneration({ execution: uExec1, handle: uFirst.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, uExec1)

  mutableUp.maxTokens = 8192
  mutableUp.capabilities = { ...mutableUp.capabilities!, maxOutputTokens: 8192 }
  const uExec2 = ImportRunRepository.startOrResume(RUN, '升级带显式compact').execution
  const upgradedExplicitCompact = beginImport(owner2, slot2, uExec2, mutableUp.id, {
    parentRootActionId: uFirst.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  expect(upgradedExplicitCompact.handle.rootActionId).not.toBe(uFirst.handle.rootActionId)
  expect(owner2.readImportGeneration(slot2, upgradedExplicitCompact.handle.runId)?.blueprintRetryMode).toBeUndefined()

  const f3 = importGenerationFixture(cleanup, 1)
  const raceSlot: ImportGenerationSlot = { runId: RUN, stage: 'global', batchId: 'done' }
  const raceExec = ImportRunRepository.startOrResume(RUN, '并发重检执行器').execution
  const peerOwner = f3.openOwner('epoch-race-peer', only(model, modelB))
  let injected = false
  const racingOwner = f3.openOwner('epoch-race-main', id => {
    if (id === modelB.id && !injected) {
      injected = true
      const peerRun = beginImport(peerOwner, raceSlot, raceExec, model.id)
      new GenerationRunRepository(() => f3.db).reserve(
        peerRun.handle.runId,
        'import:0',
        'a'.repeat(64),
        200,
        100,
        undefined,
        'import-global',
      )
    }
    return only(model, modelB)(id)
  })
  expect(() => beginImport(racingOwner, raceSlot, raceExec, modelB.id)).toThrow('GENERATION_IMPORT_MODEL_CHANGED')
}, 60_000)

it('#1651 R2 P1-1 splitLineage 预算耗尽后删除旧模型并切换不同/更强新模型解锁，删旧重加同模型仍拒，previous-model-removed 拒绝非生成模型', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const smallOld: ModelProfile = structuredClone(model)
  const strongerDifferent: ModelProfile = {
    ...model,
    id: 'ds-v4-replacement',
    name: 'DeepSeek V4',
    provider: 'deepseek',
    protocol: 'openai',
    modelName: 'deepseek-v4-flash',
    baseUrl: 'https://api.deepseek.com',
    maxTokens: 16_384,
    capabilities: {
      contextWindowTokens: 131_072,
      maxOutputTokens: 16_384,
      reasoning: true,
      structuredOutput: true,
      usage: true,
    },
  }
  const readdedSame: ModelProfile = { ...smallOld, id: 'readded-same-id' }
  const readdedUpgraded: ModelProfile = {
    ...smallOld,
    id: 'readded-upgraded-id',
    maxTokens: 8192,
    capabilities: { ...smallOld.capabilities!, maxOutputTokens: 8192 },
  }
  const embeddingOnly: ModelProfile = {
    ...strongerDifferent,
    id: 'embed-only-replacement',
    purposes: ['embedding'],
  }

  let available = only(smallOld)
  const owner = f.openOwner('epoch-r2-p1-1', id => available(id))
  await runGlobal(f)
  await runStyle(f)
  const exec1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, exec1, owner)
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  available = only(readdedSame, readdedUpgraded, strongerDifferent, embeddingOnly)
  const exec2 = ImportRunRepository.startOrResume(RUN, '删旧换新续跑').execution
  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))

  expect(() => beginImport(owner, child1Slot, exec2, readdedSame.id)).toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(() => beginImport(owner, child1Slot, exec2, embeddingOnly.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const run123 = new GenerationRunRepository(() => f.db).get(handle123.runId)
  expect(evaluateImportModelTransition({
    previousRun: run123,
    candidateModelId: readdedUpgraded.id,
    allowModelSwitch: true,
    loadModel: available,
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'switched-model', previousModelId: smallOld.id, nextModelId: readdedUpgraded.id })

  f.spy.mockClear()
  f.current.dispatch = stop
  const switched = beginImport(owner, child1Slot, exec2, strongerDifferent.id)
  expect(switched.handle.rootActionId).not.toBe(handle123.rootActionId)
  expect(rootBudget(f, switched.handle.rootActionId).maxOutputPerRequest).toBe(16_384)
  await owner.executeImportGeneration({ execution: exec2, handle: switched.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.model.id).toBe(strongerDifferent.id)
  commitSlot(f, child1Slot, exec2, blueprintEffect(RUN, f.chapters.slice(0, 1))(switched.handle), owner)

  const f2 = importGenerationFixture(cleanup, 3)
  await runGlobal(f2)
  await runStyle(f2)
  const exec2Prev = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, exec2Prev)
  const ownerNonGen = f2.openOwner('epoch-r2-non-gen', only(embeddingOnly))
  const execNonGen = ImportRunRepository.startOrResume(RUN, '删旧传非生成模型').execution
  const bpSlot = blueprintSlot(RUN, f2.chapters)
  expect(() => beginImport(ownerNonGen, bpSlot, execNonGen, embeddingOnly.id)).toThrow('GENERATION_MODEL_MISSING')
}, 60_000)

it('#1651 R2 Codex P1 同次执行禁止切换时原地修改底层模型身份直接拒绝 GENERATION_IMPORT_MODEL_CHANGED', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const relayEntry: ModelProfile = {
    ...model,
    id: 'pinned-relay',
    name: '同执行中转',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'deepseek-r1',
    baseUrl: 'https://relay-a.invalid/v1',
    maxTokens: 4096,
    capabilities: undefined,
  }
  const owner = f.openOwner('epoch-r2-codex-p1', only(relayEntry))
  const exec1 = ImportRunRepository.startOrResume(RUN, '同执行代际').execution
  const globalSlot: ImportGenerationSlot = { runId: RUN, stage: 'global', batchId: 'done' }
  const globalRun = beginImport(owner, globalSlot, exec1, relayEntry.id)
  await owner.executeImportGeneration({
    execution: exec1,
    handle: globalRun.handle,
    ordinal: 0,
    task: { purpose: 'import-global', output: 'structured-data', messages: [{ role: 'user', content: '全局' }] },
  })
  ImportRunRepository.prepareEffectReceipt({
    runId: RUN,
    stage: 'global',
    batchId: 'done',
    effectKey: 'global-facts',
    kind: 'project-global-facts',
    payload: {
      operationId: `novel-import-global-${RUN}`,
      expectedRosterRevision: 0,
      core: { genre: '现实', subGenre: '冒险', targetAudience: '通用', totalChapters: 3, wordsPerChapter: 900, plotStructure: 'three_act', narrativePov: 'third_limited', goldenFinger: '无', globalGuidance: '克制', premise: '海港', coreOutline: '寻信', worldSetting: '海港', protagonistProfile: '林岚', worldbuilding: '海港', synopsis: '寻信' },
      characterEntries: [{ name: '林岚', role: 'protagonist', gender: '未知', age: '18', appearance: '朴素', personality: '谨慎', background: '港口', abilities: '观察', motivation: '寻信', relationships: [], arc: '成长', notes: '待确认' }],
      generationRunHandle: globalRun.handle,
    },
  }, exec1)
  ImportRunRepository.commitEffectReceipt(RUN, 'global', 'done', exec1, Date.now(), owner.assertImportGenerationSources)
  ImportRunRepository.advanceStage(RUN, 'global', 'style', exec1)

  relayEntry.modelName = 'deepseek-chat'
  const globalStoredRun = new GenerationRunRepository(() => f.db).get(globalRun.handle.runId)
  expect(evaluateImportModelTransition({
    previousRun: globalStoredRun,
    candidateModelId: relayEntry.id,
    allowModelSwitch: false,
    loadModel: only(relayEntry),
    previousReasoning: null,
    reasoningStage: 'planning',
  })).toEqual({ kind: 'identity-changed-disallowed', modelId: relayEntry.id })

  const styleSlot: ImportGenerationSlot = { runId: RUN, stage: 'style', batchId: 'done' }
  expect(() => beginImport(owner, styleSlot, exec1, relayEntry.id)).toThrow('GENERATION_IMPORT_MODEL_CHANGED')

  relayEntry.modelName = 'deepseek-r1'
  relayEntry.baseUrl = 'https://relay-b.invalid/v1'
  expect(() => beginImport(owner, styleSlot, exec1, relayEntry.id)).toThrow('GENERATION_IMPORT_MODEL_CHANGED')
}, 60_000)

it('#1651 R2 P1-2 + CodeRabbit modelRevision 未变时仍判定思考降档：自动思考探测落盘与项目策略切换均解锁', async () => {
  const f1 = importGenerationFixture(cleanup, 1)
  const relayAuto: ModelProfile = {
    ...model,
    id: 'relay-qwen3-auto',
    name: '中转 Qwen3',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'qwen3-32b',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 8192,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const owner1 = f1.openOwner('epoch-r2-p1-2-probe', only(relayAuto))
  const exec1 = ImportRunRepository.startOrResume(RUN, '首次未控').execution
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot1 = blueprintSlot(RUN, f1.chapters)

  f1.current.dispatch = lengthTruncated
  const first1 = beginImport(owner1, slot1, exec1, relayAuto.id)
  await owner1.executeImportGeneration({ execution: exec1, handle: first1.handle, ordinal: 0, task: blueprintTask })
  const compact1 = beginImport(owner1, slot1, exec1, relayAuto.id, {
    parentRootActionId: first1.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner1.executeImportGeneration({ execution: exec1, handle: compact1.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  const probedFor = resolveAutoProbeFingerprint(relayAuto)!
  relayAuto.reasoningAutoProbe = {
    version: 2,
    status: 'probed',
    mapping: {
      adapter: 'openai-thinking-budget',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 0, low: 1024 },
    },
    probedFor,
    probedAt: new Date().toISOString(),
  }
  f1.spy.mockClear()
  f1.current.dispatch = stop
  expect(readWithPreferred(owner1, slot1, { recoverPendingBlueprintSplit: true, preferredModelId: relayAuto.id })).toBeNull()
  const exec2 = ImportRunRepository.startOrResume(RUN, '探测落盘续跑').execution
  const unlocked1 = beginImport(owner1, slot1, exec2, relayAuto.id)
  expect(unlocked1.handle.rootActionId).not.toBe(first1.handle.rootActionId)
  expect(owner1.readImportGeneration(slot1, unlocked1.handle.runId)?.blueprintRetryMode).toBeUndefined()
  await owner1.executeImportGeneration({ execution: exec2, handle: unlocked1.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f1)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-thinking-budget', thinkingBudget: 0 })

  const fQwen = importGenerationFixture(cleanup, 1)
  const qwenAuto: ModelProfile = {
    ...model,
    id: 'sf-qwen38-autoprobe',
    name: '硅基 Qwen3.8 自动探测',
    provider: 'siliconflow',
    protocol: 'openai',
    modelName: 'Qwen/Qwen3.8-27B',
    baseUrl: 'https://api.siliconflow.cn/v1',
    maxTokens: 16_384,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const ownerQwen = fQwen.openOwner('epoch-r2-p1-2-qwen', only(qwenAuto))
  const qExec1 = ImportRunRepository.startOrResume(RUN, 'qwen首次未控').execution
  fQwen.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const qSlot = blueprintSlot(RUN, fQwen.chapters)
  fQwen.current.dispatch = lengthTruncated
  const qFirst = beginImport(ownerQwen, qSlot, qExec1, qwenAuto.id)
  await ownerQwen.executeImportGeneration({ execution: qExec1, handle: qFirst.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, qExec1)
  qwenAuto.reasoningAutoProbe = {
    version: 2,
    status: 'probed',
    mapping: {
      adapter: 'openai-thinking-budget',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 0, low: 1024 },
    },
    probedFor: resolveAutoProbeFingerprint(qwenAuto)!,
    probedAt: new Date().toISOString(),
  }
  fQwen.spy.mockClear()
  fQwen.current.dispatch = stop
  const qExec2 = ImportRunRepository.startOrResume(RUN, 'qwen自动探测落盘续跑').execution
  const qUnlocked = beginImport(ownerQwen, qSlot, qExec2, qwenAuto.id)
  expect(qUnlocked.handle.rootActionId).not.toBe(qFirst.handle.rootActionId)
  await ownerQwen.executeImportGeneration({ execution: qExec2, handle: qUnlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(fQwen)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-thinking-budget', thinkingBudget: 0 })

  const f2 = importGenerationFixture(cleanup, 1)
  const strategyModel: ModelProfile = {
    ...model,
    id: 'strategy-auto-model',
    name: '策略切换思考模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'deepseek-r1',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'auto',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'medium', 'high'],
      providerValues: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
    },
    capabilities: undefined,
  }
  const owner2 = f2.openOwner('epoch-r2-strategy', only(strategyModel))
  const sExec1 = ImportRunRepository.startOrResume(RUN, '策略默认高思考').execution
  f2.db.prepare("UPDATE import_runs SET stage='style' WHERE id=?").run(RUN)
  const styleSlot: ImportGenerationSlot = { runId: RUN, stage: 'style', batchId: 'done' }
  f2.current.dispatch = lengthTruncated
  const sFirst = beginImport(owner2, styleSlot, sExec1, strategyModel.id)
  await owner2.executeImportGeneration({
    execution: sExec1,
    handle: sFirst.handle,
    ordinal: 0,
    task: { purpose: 'import-style', output: 'visible-text', reasoningStage: 'review', messages: [{ role: 'user', content: '文风' }] },
  })
  ImportRunRepository.fail(RUN, 'style', { code: 'OUTPUT_TOO_LONG' }, sExec1)

  f2.db.prepare("UPDATE project_core SET creative_strategy='fluent-drafting' WHERE id='main'").run()
  f2.spy.mockClear()
  f2.current.dispatch = stop
  const sExec2 = ImportRunRepository.startOrResume(RUN, '切换流畅策略降思考').execution
  const sUnlocked = beginImport(owner2, styleSlot, sExec2, strategyModel.id)
  expect(sUnlocked.handle.rootActionId).not.toBe(sFirst.handle.rootActionId)
  await owner2.executeImportGeneration({
    execution: sExec2,
    handle: sUnlocked.handle,
    ordinal: 0,
    task: { purpose: 'import-style', output: 'visible-text', reasoningStage: 'review', messages: [{ role: 'user', content: '文风' }] },
  })
  expect(providerCalls(f2)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })

  const f3 = importGenerationFixture(cleanup, 1)
  f3.db.prepare("UPDATE project_core SET creative_strategy='fluent-drafting' WHERE id='main'").run()
  const owner3 = f3.openOwner('epoch-r2-strategy-up', only(strategyModel))
  const uExec1 = ImportRunRepository.startOrResume(RUN, '流畅低思考').execution
  f3.db.prepare("UPDATE import_runs SET stage='style' WHERE id=?").run(RUN)
  f3.current.dispatch = lengthTruncated
  const uFirst = beginImport(owner3, styleSlot, uExec1, strategyModel.id)
  await owner3.executeImportGeneration({
    execution: uExec1,
    handle: uFirst.handle,
    ordinal: 0,
    task: { purpose: 'import-style', output: 'visible-text', reasoningStage: 'review', messages: [{ role: 'user', content: '文风' }] },
  })
  ImportRunRepository.fail(RUN, 'style', { code: 'OUTPUT_TOO_LONG' }, uExec1)
  f3.db.prepare("UPDATE project_core SET creative_strategy='auto' WHERE id='main'").run()
  const uExec2 = ImportRunRepository.startOrResume(RUN, '升档回默认不解锁').execution
  const uRetried = beginImport(owner3, styleSlot, uExec2, strategyModel.id)
  expect(uRetried.handle.rootActionId).toBe(uFirst.handle.rootActionId)
}, 60_000)

it('#1651 R2 P1-3 REASONING_REJECTED 兼容性重试与 ensureReady 临时未控派发后，不改思考或仅改温度严禁绕过 ROOT_BUDGET_EXHAUSTED', async () => {
  const rejectedDirective = { adapter: 'openai-reasoning-effort' as const, reasoningEffort: 'off' }
  const f1 = importGenerationFixture(cleanup, 3, stop, {
    ensureReady: vi.fn(async () => ({
      kind: 'verified' as const,
      mapping: {
        adapter: 'openai-reasoning-effort' as const,
        supportedEfforts: ['off', 'low'] as const,
        providerValues: { off: 'off', low: 'low' },
      },
    })),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const relayReject: ModelProfile = {
    ...model,
    id: 'relay-reject-reasoning',
    name: '拒收思考中转',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'custom-reject-thinker',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 4096,
    temperature: 0.7,
    reasoningOverride: 'auto',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
    capabilities: undefined,
  }
  const owner1 = f1.openOwner('epoch-r2-p1-3-reject', only(relayReject))
  const exec1 = ImportRunRepository.startOrResume(RUN, '兼容性重试执行器').execution
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f1.chapters)

  let callCount = 0
  f1.current.dispatch = async (request, options) => {
    callCount += 1
    if (callCount === 1) throw new Error('GENERATION_REASONING_REJECTED')
    return lengthTruncated(request, options)
  }
  const handle123 = beginImport(owner1, slot123, exec1, relayReject.id).handle
  await owner1.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(callCount).toBe(2)
  expect(owner1.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhausted1 = rootBudget(f1, handle123.rootActionId).maxActiveElapsedMs
  f1.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted1, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  const exec2 = ImportRunRepository.startOrResume(RUN, '改温度尝试绕过').execution
  const child1Slot = blueprintSlot(RUN, f1.chapters.slice(0, 1))
  expect(() => beginImport(owner1, child1Slot, exec2, relayReject.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  relayReject.temperature = 0.6
  expect(() => beginImport(owner1, child1Slot, exec2, relayReject.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const reopened1 = f1.openOwner('epoch-r2-p1-3-reopened', only(relayReject))
  expect(() => beginImport(reopened1, child1Slot, exec2, relayReject.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  relayReject.reasoningMapping = {
    adapter: 'openai-thinking-budget',
    supportedEfforts: ['off', 'low'],
    providerValues: { off: 0, low: 1024 },
  }
  const fixedRun = beginImport(reopened1, child1Slot, exec2, relayReject.id)
  expect(fixedRun.handle.rootActionId).not.toBe(handle123.rootActionId)

  const models2: ModelProfile[] = [{
    ...relayReject,
    id: 'relay-uncontrolled-temp',
    temperature: 0.7,
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
  }]
  const gate2 = createAutoReasoningProbeCoordinator({
    loadModelsForUpdate: () => models2,
    saveModels: next => { models2.splice(0, models2.length, ...next) },
    probe: async () => ({ status: 'uncontrollable', attempts: [] }),
    emit: () => {},
  })
  gate2.quarantineDirective(models2[0]!.id, resolveAutoProbeFingerprint(models2[0]!)!, rejectedDirective, models2[0]!.apiKey)
  const f2 = importGenerationFixture(cleanup, 3, lengthTruncated, gate2)
  const owner2 = f2.openOwner('epoch-r2-p1-3-gate', id => models2.find(item => item.id === id) ?? null)
  const gExec1 = ImportRunRepository.startOrResume(RUN, '预隔离执行器').execution
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot2 = blueprintSlot(RUN, f2.chapters)
  const gHandle = beginImport(owner2, slot2, gExec1, models2[0]!.id).handle
  await owner2.executeImportGeneration({ execution: gExec1, handle: gHandle, ordinal: 0, task: blueprintTask })
  expect(owner2.splitImportBlueprintSlot({ handle: gHandle, execution: gExec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhausted2 = rootBudget(f2, gHandle.rootActionId).maxActiveElapsedMs
  f2.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted2, gHandle.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, gExec1)

  models2[0]!.temperature = 0.5
  const gExec2 = ImportRunRepository.startOrResume(RUN, '预隔离后改温度').execution
  expect(() => beginImport(owner2, blueprintSlot(RUN, f2.chapters.slice(0, 1)), gExec2, models2[0]!.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const fTimeout = importGenerationFixture(cleanup, 3, lengthTruncated, {
    ensureReady: vi.fn(async () => ({ kind: 'uncontrolled' as const, reason: 'wait-timeout' })),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const timeoutBase: ModelProfile = {
    ...model,
    id: 'relay-timeout-probed',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'qwen3-timeout',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 4096,
    temperature: 0.7,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const timeoutModel: ModelProfile = {
    ...timeoutBase,
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
    reasoningMappingProvenance: {
      source: 'probed',
      probedFor: resolveAutoProbeFingerprint(timeoutBase)!,
      probedAt: new Date().toISOString(),
    },
  }
  const ownerTimeout = fTimeout.openOwner('epoch-r2-p1-3-timeout', only(timeoutModel))
  const tExec1 = ImportRunRepository.startOrResume(RUN, '超时未控执行器').execution
  fTimeout.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const tSlot = blueprintSlot(RUN, fTimeout.chapters)
  const tHandle = beginImport(ownerTimeout, tSlot, tExec1, timeoutModel.id).handle
  await ownerTimeout.executeImportGeneration({ execution: tExec1, handle: tHandle, ordinal: 0, task: blueprintTask })
  expect(ownerTimeout.splitImportBlueprintSlot({ handle: tHandle, execution: tExec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhaustedTimeout = rootBudget(fTimeout, tHandle.rootActionId).maxActiveElapsedMs
  fTimeout.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedTimeout, tHandle.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, tExec1)

  timeoutModel.temperature = 0.4
  const tExec2 = ImportRunRepository.startOrResume(RUN, '超时未控后改温度').execution
  expect(() => beginImport(ownerTimeout, blueprintSlot(RUN, fTimeout.chapters.slice(0, 1)), tExec2, timeoutModel.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const f3 = importGenerationFixture(cleanup, 1)
  const staleModel: ModelProfile = {
    ...model,
    id: 'relay-stale-probe',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'qwen3-stale',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 4096,
    temperature: 0.7,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const owner3 = f3.openOwner('epoch-r2-p1-3-stale', only(staleModel))
  const stExec1 = ImportRunRepository.startOrResume(RUN, '陈旧探测').execution
  f3.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const stSlot = blueprintSlot(RUN, f3.chapters)
  f3.current.dispatch = lengthTruncated
  const stFirst = beginImport(owner3, stSlot, stExec1, staleModel.id)
  await owner3.executeImportGeneration({ execution: stExec1, handle: stFirst.handle, ordinal: 0, task: blueprintTask })
  const stRun = new GenerationRunRepository(() => f3.db).get(stFirst.handle.runId)
  staleModel.temperature = 0.6
  staleModel.reasoningAutoProbe = {
    version: 2,
    status: 'probed',
    mapping: {
      adapter: 'openai-thinking-budget',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 0, low: 1024 },
    },
    probedFor: resolveAutoProbeFingerprint(staleModel)!,
    probedAt: '2020-01-01T00:00:00.000Z',
  }
  expect(evaluateImportModelTransition({
    previousRun: stRun,
    candidateModelId: staleModel.id,
    allowModelSwitch: true,
    loadModel: only(staleModel),
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })

  expect(isReasoningBudgetReduced(null, true, rejectedDirective, {
    hasReasoningControl: true,
    previousReasoningObserved: true,
    rejectedDirectives: [rejectedDirective],
  })).toBe(false)
}, 60_000)

it('#1651 R2 Codex P2 reasoningEvidenceFor 严格限同 rootActionId，不跨根复用 A->B->A 陈旧证据', async () => {
  const f1 = importGenerationFixture(cleanup, 1)
  const modelA: ModelProfile = {
    ...model,
    id: 'model-a-cross-root',
    name: '模型 A',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-a',
    baseUrl: 'https://relay-a.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'high',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'high'],
      providerValues: { off: 'off', low: 'low', high: 'high' },
    },
    capabilities: undefined,
  }
  const modelB: ModelProfile = {
    ...model,
    id: 'model-b-cross-root',
    name: '模型 B',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-b',
    baseUrl: 'https://relay-b.invalid/v1',
    maxTokens: 4096,
    capabilities: undefined,
  }
  const owner1 = f1.openOwner('epoch-r2-codex-p2', only(modelA, modelB))
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot1 = blueprintSlot(RUN, f1.chapters)
  f1.current.dispatch = lengthTruncated

  const execA1 = ImportRunRepository.startOrResume(RUN, '根A首次').execution
  const runA1 = beginImport(owner1, slot1, execA1, modelA.id)
  await owner1.executeImportGeneration({ execution: execA1, handle: runA1.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, execA1)

  const execB = ImportRunRepository.startOrResume(RUN, '切模型B').execution
  const runB = beginImport(owner1, slot1, execB, modelB.id)
  await owner1.executeImportGeneration({ execution: execB, handle: runB.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, execB)

  const execA2 = ImportRunRepository.startOrResume(RUN, '切回模型A开空运行').execution
  const runA2Empty = beginImport(owner1, slot1, execA2, modelA.id)
  expect(runA2Empty.handle.rootActionId).not.toBe(runA1.handle.rootActionId)
  expect(runA2Empty.handle.rootActionId).not.toBe(runB.handle.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, execA2)

  modelA.reasoningOverride = 'low'
  const execA3 = ImportRunRepository.startOrResume(RUN, '模型A空根降思考不得跨根重置预算').execution
  const retriedA2 = beginImport(owner1, slot1, execA3, modelA.id)
  expect(retriedA2.handle.rootActionId).toBe(runA2Empty.handle.rootActionId)
}, 60_000)

it('#1651 R2 产品 P2-4 同根按底层模型身份回溯尝试证据，支持先虚调 maxTokens 再关思考的两步排障', async () => {
  const f2 = importGenerationFixture(cleanup, 1)
  const qwen: ModelProfile = {
    ...model,
    id: 'sf-qwen38-two-step',
    name: '硅基 Qwen3.8',
    provider: 'siliconflow',
    protocol: 'openai',
    modelName: 'Qwen/Qwen3.8-27B',
    baseUrl: 'https://api.siliconflow.cn/v1',
    maxTokens: 16_384,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const owner2 = f2.openOwner('epoch-r2-p2-4', only(qwen))
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot2 = blueprintSlot(RUN, f2.chapters)
  f2.current.dispatch = lengthTruncated

  const qExec1 = ImportRunRepository.startOrResume(RUN, 'qwen首轮').execution
  const qRun1 = beginImport(owner2, slot2, qExec1, qwen.id)
  await owner2.executeImportGeneration({ execution: qExec1, handle: qRun1.handle, ordinal: 0, task: blueprintTask })
  const qRun2 = beginImport(owner2, slot2, qExec1, qwen.id, {
    parentRootActionId: qRun1.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner2.executeImportGeneration({ execution: qExec1, handle: qRun2.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, qExec1)

  qwen.maxTokens = 32_768
  const qExec2 = ImportRunRepository.startOrResume(RUN, '先虚调maxTokens开0-attempt').execution
  const qRun3Empty = beginImport(owner2, slot2, qExec2, qwen.id)
  expect(qRun3Empty.handle.rootActionId).toBe(qRun1.handle.rootActionId)
  expect(owner2.readImportGeneration(slot2, qRun3Empty.handle.runId)?.blueprintRetryMode).toBe('compact-single')
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, qExec2)

  qwen.reasoningOverride = 'off'
  f2.spy.mockClear()
  f2.current.dispatch = stop
  expect(readWithPreferred(owner2, slot2, { recoverPendingBlueprintSplit: true, preferredModelId: qwen.id })).toBeNull()
  const qExec3 = ImportRunRepository.startOrResume(RUN, '再关思考解锁').execution
  const qRun4 = beginImport(owner2, slot2, qExec3, qwen.id)
  expect(qRun4.handle.rootActionId).not.toBe(qRun1.handle.rootActionId)
  expect(owner2.readImportGeneration(slot2, qRun4.handle.runId)?.blueprintRetryMode).toBeUndefined()
  await owner2.executeImportGeneration({ execution: qExec3, handle: qRun4.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f2)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-thinking-budget', thinkingBudget: 0 })
}, 60_000)

it('#1651 R3 P1-2 + Codex P1 omittedReasoning 持久落盘：重开项目/重启清空内存后仅改温度或删旧重加仍拒 ROOT_BUDGET_EXHAUSTED', async () => {
  const rejectedDirective = { adapter: 'openai-reasoning-effort' as const, reasoningEffort: 'off' }
  const timeoutGate = {
    ensureReady: vi.fn(async () => ({ kind: 'uncontrolled' as const, reason: 'wait-timeout' as const })),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  }
  const f1 = importGenerationFixture(cleanup, 3, lengthTruncated, timeoutGate)
  const timeoutBase: ModelProfile = {
    ...model,
    id: 'relay-r3-reopen-timeout',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'qwen3-r3-timeout',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 4096,
    temperature: 0.7,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const timeoutModel: ModelProfile = {
    ...timeoutBase,
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
    reasoningMappingProvenance: {
      source: 'probed',
      probedFor: resolveAutoProbeFingerprint(timeoutBase)!,
      probedAt: new Date().toISOString(),
    },
  }
  const owner1 = f1.openOwner('epoch-r3-timeout-1', only(timeoutModel))
  const exec1 = ImportRunRepository.startOrResume(RUN, '超时未控首轮').execution
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f1.chapters)
  const handle123 = beginImport(owner1, slot123, exec1, timeoutModel.id).handle
  await owner1.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner1.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhausted1 = rootBudget(f1, handle123.rootActionId).maxActiveElapsedMs
  f1.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted1, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  fenceProjectSession(f1.db)
  const reopened1 = f1.openOwner('epoch-r3-timeout-2', only(timeoutModel))
  timeoutModel.temperature = 0.4
  const exec2 = ImportRunRepository.startOrResume(RUN, '重开项目后改温度').execution
  const child1Slot = blueprintSlot(RUN, f1.chapters.slice(0, 1))
  expect(() => beginImport(reopened1, child1Slot, exec2, timeoutModel.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const persistedUsage = JSON.parse(
    f1.db.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE run_id=?').pluck().get(handle123.runId) as string,
  ) as { omittedReasoning?: unknown }
  expect(persistedUsage.omittedReasoning).toContainEqual(rejectedDirective)

  timeoutModel.reasoningMapping = {
    adapter: 'openai-thinking-budget',
    supportedEfforts: ['off', 'low'],
    providerValues: { off: 0, low: 1024 },
  }
  timeoutModel.reasoningMappingProvenance = undefined
  const unlocked1 = beginImport(reopened1, child1Slot, exec2, timeoutModel.id)
  expect(unlocked1.handle.rootActionId).not.toBe(handle123.rootActionId)

  const preQuarantined: ModelProfile[] = [{
    ...timeoutBase,
    id: 'relay-r3-prequarantined',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
  }]
  const gateBeforeRestart = createAutoReasoningProbeCoordinator({
    loadModelsForUpdate: () => preQuarantined,
    saveModels: next => { preQuarantined.splice(0, preQuarantined.length, ...next) },
    probe: async () => ({ status: 'uncontrollable', attempts: [] }),
    emit: () => {},
  })
  gateBeforeRestart.quarantineDirective(
    preQuarantined[0]!.id,
    resolveAutoProbeFingerprint(preQuarantined[0]!)!,
    rejectedDirective,
    preQuarantined[0]!.apiKey,
  )
  const f2 = importGenerationFixture(cleanup, 3, lengthTruncated, gateBeforeRestart)
  const owner2 = f2.openOwner('epoch-r3-quarantine-1', id => preQuarantined.find(item => item.id === id) ?? null)
  const qExec1 = ImportRunRepository.startOrResume(RUN, '预隔离首轮').execution
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const qSlot = blueprintSlot(RUN, f2.chapters)
  const qHandle = beginImport(owner2, qSlot, qExec1, preQuarantined[0]!.id).handle
  await owner2.executeImportGeneration({ execution: qExec1, handle: qHandle, ordinal: 0, task: blueprintTask })
  expect(owner2.splitImportBlueprintSlot({ handle: qHandle, execution: qExec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhausted2 = rootBudget(f2, qHandle.rootActionId).maxActiveElapsedMs
  f2.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted2, qHandle.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, qExec1)

  gateBeforeRestart.invalidateConfig(preQuarantined[0]!.id)
  preQuarantined[0]!.temperature = 0.5
  fenceProjectSession(f2.db)
  const reopened2Same = f2.openOwner('epoch-r3-quarantine-2a', only(preQuarantined[0]!))
  const qExec2 = ImportRunRepository.startOrResume(RUN, '重启后改温度与删旧重加').execution
  expect(() => beginImport(reopened2Same, blueprintSlot(RUN, f2.chapters.slice(0, 1)), qExec2, preQuarantined[0]!.id))
    .toThrow('ROOT_BUDGET_EXHAUSTED')

  const readdedClone: ModelProfile = {
    ...preQuarantined[0]!,
    id: 'relay-r3-prequarantined-clone',
  }
  const reopened2Clone = f2.openOwner('epoch-r3-quarantine-2b', only(readdedClone))
  expect(() => beginImport(reopened2Clone, blueprintSlot(RUN, f2.chapters.slice(0, 1)), qExec2, readdedClone.id))
    .toThrow('ROOT_BUDGET_EXHAUSTED')
}, 60_000)

it('#1651 R3 Codex P2 reasoningEvidenceFor 仅查一次根预算，消除多运行 O(N^2) 重复扫描', async () => {
  const f = importGenerationFixture(cleanup, 12)
  await runGlobal(f)
  await runStyle(f)
  const exec = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  let lastRunId = ''
  for (let start = 0; start < 12; start += 3) {
    const batch = f.chapters.slice(start, start + 3)
    const slot = blueprintSlot(RUN, batch)
    const handle = openSlot(f, slot, exec)
    await f.owner.executeImportGeneration({ execution: exec, handle, ordinal: 0, task: blueprintTask })
    commitSlot(f, slot, exec, blueprintEffect(RUN, batch)(handle))
    lastRunId = handle.runId
  }
  const repo = new GenerationRunRepository(() => f.db)
  const lastRun = repo.get(lastRunId)
  const rootRuns = f.db.prepare('SELECT COUNT(*) FROM generation_runs WHERE root_action_id=?').pluck().get(lastRun.rootActionId) as number
  expect(rootRuns).toBeGreaterThanOrEqual(4)

  const imports = new ImportGeneration(f.db, repo, lastRun.binding.projectId, () => true, () => false, only(model))
  const budgetSpy = vi.spyOn(repo, 'budget')
  imports.modelTransition(lastRun, model.id, true)
  expect(budgetSpy).toHaveBeenCalledTimes(1)
}, 60_000)

it('#1651 R3 P1-1 保留旧模型切换同底层无升级/更弱克隆条目：splitLineage 守住 ROOT_BUDGET_EXHAUSTED，未耗尽时允许切换但复用同根且保留 compact-single 与待拆批恢复', async () => {
  const f1 = importGenerationFixture(cleanup, 3)
  const smallOld: ModelProfile = structuredClone(model)
  const identicalClone: ModelProfile = {
    ...smallOld,
    id: 'identical-clone-r3',
    name: '同款低温克隆',
    temperature: 0.3,
    apiKey: 'backup-key-r3',
  }
  const weakerClone: ModelProfile = {
    ...smallOld,
    id: 'weaker-clone-r3',
    name: '更弱克隆',
    maxTokens: 1024,
    capabilities: { ...smallOld.capabilities!, maxOutputTokens: 1024 },
  }
  const upgradedClone: ModelProfile = {
    ...smallOld,
    id: 'upgraded-clone-r3',
    name: '高上限克隆',
    maxTokens: 8192,
    capabilities: { ...smallOld.capabilities!, maxOutputTokens: 8192 },
  }
  const available = only(smallOld, identicalClone, weakerClone, upgradedClone)
  const owner1 = f1.openOwner('epoch-r3-p1-1-split', available)
  await runGlobal(f1)
  await runStyle(f1)
  const exec1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f1.chapters)
  f1.current.dispatch = lengthTruncated
  const handle123 = openSlot(f1, slot123, exec1, owner1)
  await owner1.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner1.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhausted = rootBudget(f1, handle123.rootActionId).maxActiveElapsedMs
  f1.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  const run123 = new GenerationRunRepository(() => f1.db).get(handle123.runId)
  expect(evaluateImportModelTransition({
    previousRun: run123,
    candidateModelId: identicalClone.id,
    allowModelSwitch: true,
    loadModel: available,
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'switched-same-underlying-model', previousModelId: smallOld.id, nextModelId: identicalClone.id })
  expect(evaluateImportModelTransition({
    previousRun: run123,
    candidateModelId: weakerClone.id,
    allowModelSwitch: true,
    loadModel: available,
    previousReasoning: null,
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'switched-same-underlying-model', previousModelId: smallOld.id, nextModelId: weakerClone.id })

  const exec2 = ImportRunRepository.startOrResume(RUN, '保留旧模型切同款与更弱克隆').execution
  const child1Slot = blueprintSlot(RUN, f1.chapters.slice(0, 1))
  expect(() => beginImport(owner1, child1Slot, exec2, identicalClone.id)).toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(() => beginImport(owner1, child1Slot, exec2, weakerClone.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const unlocked = beginImport(owner1, child1Slot, exec2, upgradedClone.id)
  expect(unlocked.handle.rootActionId).not.toBe(handle123.rootActionId)

  const f2 = importGenerationFixture(cleanup, 1)
  const owner2 = f2.openOwner('epoch-r3-p1-1-compact', available)
  const cExec1 = ImportRunRepository.startOrResume(RUN, '单章克隆保留compact').execution
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f2.chapters)
  f2.current.dispatch = lengthTruncated
  const firstSingle = beginImport(owner2, singleSlot, cExec1, smallOld.id)
  await owner2.executeImportGeneration({ execution: cExec1, handle: firstSingle.handle, ordinal: 0, task: blueprintTask })

  expect(readWithPreferred(owner2, singleSlot, { recoverPendingBlueprintSplit: true, preferredModelId: identicalClone.id })?.view.handle.runId)
    .toBe(firstSingle.handle.runId)

  const compactSingle = beginImport(owner2, singleSlot, cExec1, smallOld.id, {
    parentRootActionId: firstSingle.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner2.executeImportGeneration({ execution: cExec1, handle: compactSingle.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, cExec1)

  f2.spy.mockClear()
  f2.current.dispatch = stop
  const cExec2 = ImportRunRepository.startOrResume(RUN, '切备用Key同款克隆').execution
  const switchedSame = beginImport(owner2, singleSlot, cExec2, identicalClone.id)
  expect(switchedSame.handle.rootActionId).toBe(firstSingle.handle.rootActionId)
  expect(owner2.readImportGeneration(singleSlot, switchedSame.handle.runId)?.modelId).toBe(identicalClone.id)
  expect(owner2.readImportGeneration(singleSlot, switchedSame.handle.runId)?.blueprintRetryMode).toBe('compact-single')
  await owner2.executeImportGeneration({ execution: cExec2, handle: switchedSame.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f2)[0]!.model.id).toBe(identicalClone.id)
  expect(providerCalls(f2)[0]!.model.apiKey).toBe('backup-key-r3')
}, 60_000)

it('#1651 R3 P2-1 无兼容性重试的末次 REASONING_REJECTED 不误写 latest，修正映射后可解锁新根', async () => {
  let readinessCalls = 0
  const f1 = importGenerationFixture(cleanup, 3, stop, {
    ensureReady: vi.fn(async leased => {
      readinessCalls += 1
      if (readinessCalls === 1) {
        return { kind: 'uncontrolled' as const, reason: 'wait-timeout' as const }
      }
      return {
        kind: 'verified' as const,
        mapping: leased.reasoningMapping!,
      }
    }),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const relayRejectBase: ModelProfile = {
    ...model,
    id: 'relay-r3-final-reject',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'custom-final-reject',
    baseUrl: 'https://relay.invalid/v1',
    maxTokens: 4096,
    temperature: 0.7,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const relayReject: ModelProfile = {
    ...relayRejectBase,
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
    reasoningMappingProvenance: {
      source: 'probed',
      probedFor: resolveAutoProbeFingerprint(relayRejectBase)!,
      probedAt: new Date().toISOString(),
    },
  }
  const owner1 = f1.openOwner('epoch-r3-p2-1', only(relayReject))
  const exec1 = ImportRunRepository.startOrResume(RUN, '末次拒收耗尽').execution
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f1.chapters)
  f1.current.dispatch = lengthTruncated
  const handle123 = beginImport(owner1, slot123, exec1, relayReject.id).handle
  await owner1.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner1.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })

  const exhausted1 = rootBudget(f1, handle123.rootActionId).maxActiveElapsedMs
  let rejectAttempts = 0
  f1.current.dispatch = async () => {
    rejectAttempts += 1
    f1.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted1, handle123.rootActionId)
    throw new Error('GENERATION_REASONING_REJECTED')
  }
  const child1Slot = blueprintSlot(RUN, f1.chapters.slice(0, 1))
  const child1 = beginImport(owner1, child1Slot, exec1, relayReject.id, { parentRootActionId: handle123.rootActionId })
  const rejectedOutcome = await owner1.executeImportGeneration({ execution: exec1, handle: child1.handle, ordinal: 0, task: blueprintTask })
  expect(rejectedOutcome.outcome.status).toBe('incomplete')
  expect(rejectAttempts).toBe(1)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  const exec2 = ImportRunRepository.startOrResume(RUN, '末次拒收后修映射').execution
  relayReject.temperature = 0.5
  expect(() => beginImport(owner1, child1Slot, exec2, relayReject.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  relayReject.reasoningMapping = {
    adapter: 'openai-thinking-budget',
    supportedEfforts: ['off', 'low'],
    providerValues: { off: 0, low: 1024 },
  }
  relayReject.reasoningMappingProvenance = undefined
  f1.spy.mockClear()
  f1.current.dispatch = stop
  const unlocked = beginImport(owner1, child1Slot, exec2, relayReject.id)
  expect(unlocked.handle.rootActionId).not.toBe(handle123.rootActionId)
  await owner1.executeImportGeneration({ execution: exec2, handle: unlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f1)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-thinking-budget', thinkingBudget: 0 })

  const f2 = importGenerationFixture(cleanup, 1, stop, {
    ensureReady: vi.fn(async () => ({
      kind: 'verified' as const,
      mapping: {
        adapter: 'openai-reasoning-effort' as const,
        supportedEfforts: ['off', 'low'] as const,
        providerValues: { off: 'off', low: 'low' },
      },
    })),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const soleRejectModel: ModelProfile = {
    ...relayReject,
    id: 'relay-r3-sole-reject',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'off', low: 'low' },
    },
  }
  const owner2 = f2.openOwner('epoch-r3-p2-1-sole', only(soleRejectModel))
  const sExec = ImportRunRepository.startOrResume(RUN, '单次即拒收').execution
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const sSlot = blueprintSlot(RUN, f2.chapters)
  const sRunView = beginImport(owner2, sSlot, sExec, soleRejectModel.id)
  const sExhausted = rootBudget(f2, sRunView.handle.rootActionId).maxActiveElapsedMs
  f2.current.dispatch = async () => {
    f2.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(sExhausted, sRunView.handle.rootActionId)
    throw new Error('GENERATION_REASONING_REJECTED')
  }
  await owner2.executeImportGeneration({ execution: sExec, handle: sRunView.handle, ordinal: 0, task: blueprintTask })

  const repo2 = new GenerationRunRepository(() => f2.db)
  const storedSole = repo2.get(sRunView.handle.runId)
  const imports2 = new ImportGeneration(f2.db, repo2, storedSole.binding.projectId, () => true, () => false, only(soleRejectModel))
  soleRejectModel.temperature = 0.4
  expect(imports2.modelTransition(storedSole, soleRejectModel.id, true)).toEqual({ kind: 'unchanged' })

  soleRejectModel.reasoningMapping = {
    adapter: 'openai-thinking-budget',
    supportedEfforts: ['off', 'low'],
    providerValues: { off: 0, low: 1024 },
  }
  expect(imports2.modelTransition(storedSole, soleRejectModel.id, true)).toEqual({
    kind: 'capacity-upgraded',
    modelId: soleRejectModel.id,
    reason: 'reasoning-reduced',
  })
}, 60_000)

it('#1651 R3 P2-2 openai-reasoning-effort 优先匹配标准线值 OPENAI_EFFORT_RANK，再退回 options.effective', () => {
  const mislabeledMapping = {
    adapter: 'openai-reasoning-effort' as const,
    supportedEfforts: ['off', 'low', 'medium', 'high'] as const,
    providerValues: { off: 'off', low: 'high', medium: 'medium', high: 'max' },
  }
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'medium' },
    true,
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'high' },
    { mapping: mislabeledMapping, currentEffective: 'low' },
  )).toBe(false)
  expect(isReasoningBudgetReduced(
    null,
    true,
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'high' },
    { mapping: mislabeledMapping, currentEffective: 'low', hasReasoningControl: true, previousReasoningObserved: true },
  )).toBe(false)
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'high' },
    true,
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
    {
      mapping: {
        adapter: 'openai-reasoning-effort',
        supportedEfforts: ['off', 'low', 'high'],
        providerValues: { off: 'off', low: 'high', high: 'low' },
      },
      currentEffective: 'high',
    },
  )).toBe(true)
  expect(isReasoningBudgetReduced(
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'intensive' },
    true,
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'light' },
    {
      mapping: {
        adapter: 'openai-reasoning-effort',
        supportedEfforts: ['off', 'low', 'high'],
        providerValues: { off: 'off', low: 'light', high: 'intensive' },
      },
      currentEffective: 'low',
    },
  )).toBe(true)
})

it('#1651 R4 P1-1a 同根跨更弱克隆 2048 -> 1024 -> 2048 不得绕过 ROOT_BUDGET_EXHAUSTED，真升至 8192 仍解锁', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const smallOld: ModelProfile = structuredClone(model)
  const weakerClone: ModelProfile = {
    ...smallOld,
    id: 'weaker-clone-r4',
    name: '更弱克隆 R4',
    maxTokens: 1024,
    capabilities: { ...smallOld.capabilities!, maxOutputTokens: 1024 },
  }
  const upgradedClone: ModelProfile = {
    ...smallOld,
    id: 'upgraded-clone-r4',
    name: '升级克隆 R4',
    maxTokens: 8192,
    capabilities: { ...smallOld.capabilities!, maxOutputTokens: 8192 },
  }
  const available = only(smallOld, weakerClone, upgradedClone)
  const owner = f.openOwner('epoch-r4-p1-1a-clone', available)
  await runGlobal(f)
  await runStyle(f)
  const exec1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, exec1, owner)
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  const exec2 = ImportRunRepository.startOrResume(RUN, '切更弱克隆耗尽同根').execution
  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const weakerRun = beginImport(owner, child1Slot, exec2, weakerClone.id)
  expect(weakerRun.handle.rootActionId).toBe(handle123.rootActionId)
  await owner.executeImportGeneration({ execution: exec2, handle: weakerRun.handle, ordinal: 0, task: blueprintTask })
  const exhausted = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec2)

  const exec3 = ImportRunRepository.startOrResume(RUN, '切回原模型不得绕过').execution
  expect(() => beginImport(owner, child1Slot, exec3, smallOld.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  const unlocked = beginImport(owner, child1Slot, exec3, upgradedClone.id)
  expect(unlocked.handle.rootActionId).not.toBe(handle123.rootActionId)
  expect(rootBudget(f, unlocked.handle.rootActionId).maxOutputPerRequest).toBe(8192)
}, 60_000)

it('#1651 R4 P1-1a 同模型 2048 -> 1024(0-attempt) -> 2048 不得清零 compact-single 或换新根，真升至 8192 仍清零解锁', async () => {
  const f = importGenerationFixture(cleanup, 1)
  const smallOld: ModelProfile = structuredClone(model)
  const owner = f.openOwner('epoch-r4-p1-1a-zero', only(smallOld))
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated

  const exec1 = ImportRunRepository.startOrResume(RUN, '单章进入compact').execution
  const firstRun = beginImport(owner, singleSlot, exec1, smallOld.id)
  await owner.executeImportGeneration({ execution: exec1, handle: firstRun.handle, ordinal: 0, task: blueprintTask })
  const compactRun = beginImport(owner, singleSlot, exec1, smallOld.id, {
    parentRootActionId: firstRun.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner.executeImportGeneration({ execution: exec1, handle: compactRun.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  smallOld.maxTokens = 1024
  smallOld.capabilities = { ...smallOld.capabilities!, maxOutputTokens: 1024 }
  const exec2 = ImportRunRepository.startOrResume(RUN, '降配开0-attempt').execution
  const downRun = beginImport(owner, singleSlot, exec2, smallOld.id)
  expect(downRun.handle.rootActionId).toBe(firstRun.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, downRun.handle.runId)?.blueprintRetryMode).toBe('compact-single')
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, exec2)

  smallOld.maxTokens = 2048
  smallOld.capabilities = { ...smallOld.capabilities!, maxOutputTokens: 2048 }
  const exec3 = ImportRunRepository.startOrResume(RUN, '恢复原上限不得清compact').execution
  const restoredRun = beginImport(owner, singleSlot, exec3, smallOld.id)
  expect(restoredRun.handle.rootActionId).toBe(firstRun.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, restoredRun.handle.runId)?.blueprintRetryMode).toBe('compact-single')
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, exec3)

  smallOld.maxTokens = 8192
  smallOld.capabilities = { ...smallOld.capabilities!, maxOutputTokens: 8192 }
  const exec4 = ImportRunRepository.startOrResume(RUN, '真升上限解锁并清compact').execution
  const upgradedRun = beginImport(owner, singleSlot, exec4, smallOld.id)
  expect(upgradedRun.handle.rootActionId).not.toBe(firstRun.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, upgradedRun.handle.runId)?.blueprintRetryMode).toBeUndefined()
  expect(rootBudget(f, upgradedRun.handle.rootActionId).maxOutputPerRequest).toBe(8192)
}, 60_000)

it('#1651 R4 P1-1b 同根同阶段思考档位 low -> high -> low 不得绕过 ROOT_BUDGET_EXHAUSTED，low -> high -> off 正常解锁', async () => {
  const f = importGenerationFixture(cleanup, 3)
  const thinker: ModelProfile = {
    ...model,
    id: 'thinker-oscillate-r4',
    name: '思考折返模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-oscillate',
    baseUrl: 'https://relay-oscillate.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'low',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'medium', 'high'],
      providerValues: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
    },
    capabilities: undefined,
  }
  const owner = f.openOwner('epoch-r4-p1-1b', only(thinker))
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated

  const exec1 = ImportRunRepository.startOrResume(RUN, 'low档拆批').execution
  const handle123 = beginImport(owner, slot123, exec1, thinker.id).handle
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  thinker.reasoningOverride = 'high'
  const exec2 = ImportRunRepository.startOrResume(RUN, '升档high耗尽同根').execution
  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const highRun = beginImport(owner, child1Slot, exec2, thinker.id)
  expect(highRun.handle.rootActionId).toBe(handle123.rootActionId)
  await owner.executeImportGeneration({ execution: exec2, handle: highRun.handle, ordinal: 0, task: blueprintTask })
  const exhausted = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec2)

  thinker.reasoningOverride = 'low'
  const exec3 = ImportRunRepository.startOrResume(RUN, '回落low不得绕过').execution
  expect(() => beginImport(owner, child1Slot, exec3, thinker.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  thinker.reasoningOverride = 'off'
  f.spy.mockClear()
  f.current.dispatch = stop
  const unlocked = beginImport(owner, child1Slot, exec3, thinker.id)
  expect(unlocked.handle.rootActionId).not.toBe(handle123.rootActionId)
  await owner.executeImportGeneration({ execution: exec3, handle: unlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-reasoning-effort', reasoningEffort: 'off' })
}, 60_000)

it('#1651 R4 P1-2 删除旧模型后重加同底层无升级克隆不得清零 compact-single，换更强或不同底层条目仍清零', async () => {
  const f1 = importGenerationFixture(cleanup, 1)
  const smallOld: ModelProfile = structuredClone(model)
  const readdedSame: ModelProfile = {
    ...smallOld,
    id: 'readded-same-compact-r4',
    name: '重加同款 R4',
  }
  let available1 = only(smallOld)
  const owner1 = f1.openOwner('epoch-r4-p1-2-same', id => available1(id))
  f1.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot1 = blueprintSlot(RUN, f1.chapters)
  f1.current.dispatch = lengthTruncated

  const exec1 = ImportRunRepository.startOrResume(RUN, '旧模型进compact').execution
  const first1 = beginImport(owner1, singleSlot1, exec1, smallOld.id)
  await owner1.executeImportGeneration({ execution: exec1, handle: first1.handle, ordinal: 0, task: blueprintTask })
  const compact1 = beginImport(owner1, singleSlot1, exec1, smallOld.id, {
    parentRootActionId: first1.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner1.executeImportGeneration({ execution: exec1, handle: compact1.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  available1 = only(readdedSame)
  const exec2 = ImportRunRepository.startOrResume(RUN, '删旧重加同款保留compact').execution
  const retriedSame = beginImport(owner1, singleSlot1, exec2, readdedSame.id)
  expect(owner1.readImportGeneration(singleSlot1, retriedSame.handle.runId)?.modelId).toBe(readdedSame.id)
  expect(owner1.readImportGeneration(singleSlot1, retriedSame.handle.runId)?.blueprintRetryMode).toBe('compact-single')

  const f2 = importGenerationFixture(cleanup, 1)
  const readdedUpgraded: ModelProfile = {
    ...smallOld,
    id: 'readded-upgraded-compact-r4',
    maxTokens: 8192,
    capabilities: { ...smallOld.capabilities!, maxOutputTokens: 8192 },
  }
  let available2 = only(smallOld)
  const owner2 = f2.openOwner('epoch-r4-p1-2-upgraded', id => available2(id))
  f2.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot2 = blueprintSlot(RUN, f2.chapters)
  f2.current.dispatch = lengthTruncated

  const execU1 = ImportRunRepository.startOrResume(RUN, '旧模型进compact待升级').execution
  const first2 = beginImport(owner2, singleSlot2, execU1, smallOld.id)
  await owner2.executeImportGeneration({ execution: execU1, handle: first2.handle, ordinal: 0, task: blueprintTask })
  const compact2 = beginImport(owner2, singleSlot2, execU1, smallOld.id, {
    parentRootActionId: first2.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner2.executeImportGeneration({ execution: execU1, handle: compact2.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, execU1)

  available2 = only(readdedUpgraded)
  const execU2 = ImportRunRepository.startOrResume(RUN, '删旧重加高上限清compact').execution
  const retriedUpgraded = beginImport(owner2, singleSlot2, execU2, readdedUpgraded.id)
  expect(retriedUpgraded.handle.rootActionId).not.toBe(first2.handle.rootActionId)
  expect(owner2.readImportGeneration(singleSlot2, retriedUpgraded.handle.runId)?.blueprintRetryMode).toBeUndefined()
}, 60_000)

it('#1651 R4 Codex P2 + r5115234209 候选同底层克隆模型已被内存隔离的低思考指令不得解锁新根，换未隔离映射仍解锁', async () => {
  const quarantinedDirective = { adapter: 'openai-reasoning-effort' as const, reasoningEffort: 'off' }
  const modelABase: ModelProfile = {
    ...model,
    id: 'clone-a-quarantine-r4',
    name: '原模型 A',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-clone-r4',
    baseUrl: 'https://relay-clone-r4.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'high',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'high'],
      providerValues: { off: 'off', low: 'low', high: 'high' },
    },
    capabilities: undefined,
  }
  const cloneB: ModelProfile = {
    ...modelABase,
    id: 'clone-b-quarantine-r4',
    name: '已隔离克隆 B',
    reasoningOverride: 'off',
  }
  const models: ModelProfile[] = [modelABase, cloneB]
  const gate = createAutoReasoningProbeCoordinator({
    loadModelsForUpdate: () => models,
    saveModels: next => { models.splice(0, models.length, ...next) },
    probe: async () => ({ status: 'uncontrollable', attempts: [] }),
    emit: () => {},
  })
  gate.quarantineDirective(
    cloneB.id,
    resolveAutoProbeFingerprint(cloneB)!,
    quarantinedDirective,
    cloneB.apiKey,
  )

  const f = importGenerationFixture(cleanup, 3, lengthTruncated, gate)
  const owner = f.openOwner('epoch-r4-candidate-quarantine', id => models.find(item => item.id === id) ?? null)
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f.chapters)
  const exec1 = ImportRunRepository.startOrResume(RUN, '模型A高思考拆批耗尽').execution
  const handle123 = beginImport(owner, slot123, exec1, modelABase.id).handle
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhausted = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  const exec2 = ImportRunRepository.startOrResume(RUN, '切已隔离克隆B不得解锁').execution
  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  expect(() => beginImport(owner, child1Slot, exec2, cloneB.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  models[1]!.reasoningMapping = {
    adapter: 'openai-thinking-budget',
    supportedEfforts: ['off', 'low', 'high'],
    providerValues: { off: 0, low: 1024, high: 4096 },
  }
  f.spy.mockClear()
  f.current.dispatch = stop
  const unlocked = beginImport(owner, child1Slot, exec2, cloneB.id)
  expect(unlocked.handle.rootActionId).not.toBe(handle123.rootActionId)
  await owner.executeImportGeneration({ execution: exec2, handle: unlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.model.id).toBe(cloneB.id)
  expect(providerCalls(f)[0]!.plan.options.reasoning).toEqual({ adapter: 'openai-thinking-budget', thinkingBudget: 0 })
}, 60_000)

it('#1651 R5 P1-1 损坏回执不得被 readRunAttemptReasoning 静默吞掉，非 split 解锁路径与 modelTransition 必须 fail-closed 抛 GENERATION_LEDGER_UNREADABLE', async () => {
  const f = importGenerationFixture(cleanup, 1)
  const thinker: ModelProfile = {
    ...model,
    id: 'thinker-corrupt-receipt-r5',
    name: '损坏回执思考模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-corrupt-r5',
    baseUrl: 'https://relay-corrupt-r5.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'low',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'medium', 'high'],
      providerValues: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
    },
    capabilities: undefined,
  }
  const large = makeLargeModel({ id: 'large-after-corrupt-r5' })
  const owner = f.openOwner('epoch-r5-p1-1', only(thinker, large))
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated

  const exec1 = ImportRunRepository.startOrResume(RUN, '首轮low截断').execution
  const firstRun = beginImport(owner, singleSlot, exec1, thinker.id)
  await owner.executeImportGeneration({ execution: exec1, handle: firstRun.handle, ordinal: 0, task: blueprintTask })

  thinker.reasoningOverride = 'high'
  const compactRun = beginImport(owner, singleSlot, exec1, thinker.id, {
    parentRootActionId: firstRun.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  expect(compactRun.handle.rootActionId).toBe(firstRun.handle.rootActionId)
  await owner.executeImportGeneration({ execution: exec1, handle: compactRun.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  const firstArtifactId = f.db.prepare('SELECT artifact_id FROM generation_artifacts WHERE run_id=?')
    .pluck().get(firstRun.handle.runId) as string
  f.db.prepare("UPDATE generation_artifacts SET artifact_json=json_set(artifact_json,'$.text','篡改损坏回执') WHERE artifact_id=?")
    .run(firstArtifactId)

  thinker.reasoningOverride = 'low'
  const repo = new GenerationRunRepository(() => f.db)
  const storedCompact = repo.get(compactRun.handle.runId)
  const imports = new ImportGeneration(f.db, repo, storedCompact.binding.projectId, () => true, () => false, only(thinker, large))
  expect(() => imports.modelTransition(storedCompact, thinker.id, true)).toThrow('GENERATION_LEDGER_UNREADABLE')

  const exec2 = ImportRunRepository.startOrResume(RUN, '损坏账本不得解锁').execution
  expect(() => beginImport(owner, singleSlot, exec2, thinker.id)).toThrow('GENERATION_LEDGER_UNREADABLE')
  expect(() => beginImport(owner, singleSlot, exec2, large.id)).toThrow('GENERATION_LEDGER_UNREADABLE')
}, 60_000)

it('#1651 R5 P2-1 isReasoningBudgetReduced 对未知能力 null 在无 hasReasoningControl 且无实测思考 token 时失败封闭', () => {
  const offDirective = { adapter: 'openai-reasoning-effort' as const, reasoningEffort: 'off' }
  expect(isReasoningBudgetReduced(null, null, offDirective)).toBe(false)
  expect(isReasoningBudgetReduced(null, null, offDirective, { hasReasoningControl: false })).toBe(false)
  expect(isReasoningBudgetReduced(null, null, offDirective, { hasReasoningControl: true })).toBe(true)
  expect(isReasoningBudgetReduced(null, null, offDirective, { hasReasoningControl: false, previousReasoningTokens: 64 })).toBe(true)
  expect(isReasoningBudgetReduced(null, true, offDirective)).toBe(true)
  expect(isReasoningBudgetReduced(null, false, offDirective, { hasReasoningControl: true })).toBe(false)
  expect(isReasoningBudgetReduced(null, false, offDirective, { hasReasoningControl: false, previousReasoningTokens: 64 })).toBe(true)
})

it('#1651 R5 P2-2 非 REASONING_REJECTED 的 supersededByCompatibilityRetry 尝试不写入 rejectedDirectives 且仍不计入已执行基线', async () => {
  const f = importGenerationFixture(cleanup, 3, stop, {
    ensureReady: vi.fn(async () => ({
      kind: 'verified' as const,
      mapping: {
        adapter: 'openai-reasoning-effort' as const,
        supportedEfforts: ['off', 'low', 'high'] as const,
        providerValues: { off: 'off', low: 'low', high: 'high' },
      },
    })),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const thinker: ModelProfile = {
    ...model,
    id: 'thinker-superseded-non-reject-r5',
    name: '非拒收兼容替代模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-superseded-r5',
    baseUrl: 'https://relay-superseded-r5.invalid/v1',
    maxTokens: 4096,
    temperature: 0.7,
    reasoningOverride: 'auto',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'high'],
      providerValues: { off: 'off', low: 'low', high: 'high' },
    },
    capabilities: undefined,
  }
  const owner = f.openOwner('epoch-r5-p2-2', only(thinker))
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, f.chapters)

  let callCount = 0
  f.current.dispatch = async (request, options) => {
    callCount += 1
    if (callCount === 1) throw new Error('GENERATION_REASONING_REJECTED')
    return lengthTruncated(request, options)
  }
  const exec1 = ImportRunRepository.startOrResume(RUN, '兼容替代执行器').execution
  const handle123 = beginImport(owner, slot123, exec1, thinker.id).handle
  await owner.executeImportGeneration({ execution: exec1, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(callCount).toBe(2)
  expect(owner.splitImportBlueprintSlot({ handle: handle123, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })

  const supersededAttemptId = f.db.prepare(
    "SELECT attempt_id FROM generation_attempts WHERE run_id=? AND json_extract(attempt_json,'$.supersededByCompatibilityRetry') = 1",
  ).pluck().get(handle123.runId) as string
  expect(supersededAttemptId).toBeTruthy()
  f.db.prepare(
    "UPDATE generation_attempts SET usage_receipt_json=json_set(usage_receipt_json,'$.result.failureCode','GENERATION_CONTEXT_LENGTH_EXCEEDED') WHERE attempt_id=?",
  ).run(supersededAttemptId)
  f.db.prepare(
    "UPDATE generation_attempts SET usage_receipt_json=json_remove(usage_receipt_json,'$.omittedReasoning') WHERE run_id=? AND attempt_id<>?",
  ).run(handle123.runId, supersededAttemptId)

  const exhausted = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted, handle123.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  thinker.temperature = 0.5
  const exec2 = ImportRunRepository.startOrResume(RUN, '非拒收替代后允许关思考解锁').execution
  f.spy.mockClear()
  f.current.dispatch = stop
  const unlocked = beginImport(owner, child1Slot, exec2, thinker.id)
  expect(unlocked.handle.rootActionId).not.toBe(handle123.rootActionId)
  await owner.executeImportGeneration({ execution: exec2, handle: unlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.plan.options.reasoning).toEqual({
    adapter: 'openai-reasoning-effort',
    reasoningEffort: 'off',
  })

  const fOnlySuperseded = importGenerationFixture(cleanup, 1)
  const soloModel: ModelProfile = { ...thinker, id: 'solo-superseded-r5', reasoningOverride: 'high' }
  const soloOwner = fOnlySuperseded.openOwner('epoch-r5-p2-2-solo', only(soloModel))
  fOnlySuperseded.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const soloSlot = blueprintSlot(RUN, fOnlySuperseded.chapters)
  fOnlySuperseded.current.dispatch = lengthTruncated
  const soloExec = ImportRunRepository.startOrResume(RUN, '仅含非拒收替代尝试').execution
  const soloRun = beginImport(soloOwner, soloSlot, soloExec, soloModel.id)
  await soloOwner.executeImportGeneration({ execution: soloExec, handle: soloRun.handle, ordinal: 0, task: blueprintTask })
  const soloAttemptId = fOnlySuperseded.db.prepare('SELECT attempt_id FROM generation_attempts WHERE run_id=?')
    .pluck().get(soloRun.handle.runId) as string
  fOnlySuperseded.db.prepare(
    "UPDATE generation_attempts SET attempt_json=json_set(attempt_json,'$.supersededByCompatibilityRetry',json('true')), usage_receipt_json=json_set(usage_receipt_json,'$.result.failureCode','GENERATION_CONTEXT_LENGTH_EXCEEDED') WHERE attempt_id=?",
  ).run(soloAttemptId)

  soloModel.reasoningOverride = 'off'
  const soloRepo = new GenerationRunRepository(() => fOnlySuperseded.db)
  const soloStored = soloRepo.get(soloRun.handle.runId)
  const soloImports = new ImportGeneration(fOnlySuperseded.db, soloRepo, soloStored.binding.projectId, () => true, () => false, only(soloModel))
  expect(soloImports.modelTransition(soloStored, soloModel.id, true)).toEqual({ kind: 'unchanged' })
}, 60_000)

it('#1651 CodeRabbit r5115578717 cancelled-before-dispatch 尝试不计入已执行思考基线，同时保留拒收证据与损坏账本校验', async () => {
  let readinessMode: 'fail' | 'verified' = 'fail'
  const mapping = {
    adapter: 'openai-reasoning-effort' as const,
    supportedEfforts: ['off', 'low', 'high'] as const,
    providerValues: { off: 'off', low: 'low', high: 'high' },
  }
  const fWithCancelled = importGenerationFixture(cleanup, 3, stop, {
    ensureReady: vi.fn(async () => (
      readinessMode === 'fail'
        ? { kind: 'failed' as const, failureCode: 'GENERATION_PROVIDER_AUTH_FAILED' as const }
        : { kind: 'verified' as const, mapping }
    )),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const thinker: ModelProfile = {
    ...model,
    id: 'thinker-cancelled-before-dispatch-r6',
    name: '派发前取消思考模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-cancelled-r6',
    baseUrl: 'https://relay-cancelled-r6.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'off',
    reasoningMapping: { ...mapping, supportedEfforts: [...mapping.supportedEfforts] },
    capabilities: undefined,
  }
  const owner = fWithCancelled.openOwner('epoch-r6-cancelled-before-dispatch', only(thinker))
  fWithCancelled.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const slot123 = blueprintSlot(RUN, fWithCancelled.chapters)

  const exec1 = ImportRunRepository.startOrResume(RUN, '派发前取消执行器').execution
  const cancelledRun = beginImport(owner, slot123, exec1, thinker.id)
  const preDispatchFailure = await owner.executeImportGeneration({
    execution: exec1,
    handle: cancelledRun.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(preDispatchFailure.outcome.status).toBe('incomplete')
  expect(providerCalls(fWithCancelled)).toHaveLength(0)
  const cancelledStatus = fWithCancelled.db.prepare(
    "SELECT json_extract(attempt_json,'$.status') FROM generation_attempts WHERE run_id=?",
  ).pluck().get(cancelledRun.handle.runId)
  expect(cancelledStatus).toBe('cancelled-before-dispatch')

  readinessMode = 'verified'
  thinker.reasoningOverride = 'high'
  fWithCancelled.current.dispatch = lengthTruncated
  const highRun = beginImport(owner, slot123, exec1, thinker.id)
  expect(highRun.handle.rootActionId).toBe(cancelledRun.handle.rootActionId)
  await owner.executeImportGeneration({ execution: exec1, handle: highRun.handle, ordinal: 0, task: blueprintTask })
  expect(owner.splitImportBlueprintSlot({ handle: highRun.handle, execution: exec1 })).toEqual({ retired: true, splitAt: 1 })
  const exhausted = rootBudget(fWithCancelled, highRun.handle.rootActionId).maxActiveElapsedMs
  fWithCancelled.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhausted, highRun.handle.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, exec1)

  thinker.reasoningOverride = 'off'
  fWithCancelled.spy.mockClear()
  fWithCancelled.current.dispatch = stop
  const exec2 = ImportRunRepository.startOrResume(RUN, '切回off解锁新根').execution
  const child1Slot = blueprintSlot(RUN, fWithCancelled.chapters.slice(0, 1))
  const unlocked = beginImport(owner, child1Slot, exec2, thinker.id)
  expect(unlocked.handle.rootActionId).not.toBe(highRun.handle.rootActionId)
  await owner.executeImportGeneration({ execution: exec2, handle: unlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(fWithCancelled)[0]!.plan.options.reasoning).toEqual({
    adapter: 'openai-reasoning-effort',
    reasoningEffort: 'off',
  })

  const fControl = importGenerationFixture(cleanup, 3, lengthTruncated)
  const controlThinker: ModelProfile = {
    ...thinker,
    id: 'thinker-cancelled-control-r6',
    reasoningOverride: 'high',
  }
  const controlOwner = fControl.openOwner('epoch-r6-control', only(controlThinker))
  fControl.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const controlSlot123 = blueprintSlot(RUN, fControl.chapters)
  const controlExec1 = ImportRunRepository.startOrResume(RUN, '无取消对照组').execution
  const controlHighRun = beginImport(controlOwner, controlSlot123, controlExec1, controlThinker.id)
  await controlOwner.executeImportGeneration({ execution: controlExec1, handle: controlHighRun.handle, ordinal: 0, task: blueprintTask })
  expect(controlOwner.splitImportBlueprintSlot({ handle: controlHighRun.handle, execution: controlExec1 })).toEqual({ retired: true, splitAt: 1 })
  const controlExhausted = rootBudget(fControl, controlHighRun.handle.rootActionId).maxActiveElapsedMs
  fControl.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(controlExhausted, controlHighRun.handle.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, controlExec1)

  controlThinker.reasoningOverride = 'off'
  const controlExec2 = ImportRunRepository.startOrResume(RUN, '对照组切off解锁').execution
  const controlChild1 = blueprintSlot(RUN, fControl.chapters.slice(0, 1))
  const controlUnlocked = beginImport(controlOwner, controlChild1, controlExec2, controlThinker.id)
  expect(controlUnlocked.handle.rootActionId).not.toBe(controlHighRun.handle.rootActionId)

  let omittedGateMode: 'fail' | 'verified' = 'fail'
  const offDirective = { adapter: 'openai-reasoning-effort' as const, reasoningEffort: 'off' }
  const fOmitted = importGenerationFixture(cleanup, 3, stop, {
    ensureReady: vi.fn(async () => (
      omittedGateMode === 'fail'
        ? { kind: 'failed' as const, failureCode: 'GENERATION_PROVIDER_AUTH_FAILED' as const }
        : { kind: 'verified' as const, mapping }
    )),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
    rejectedDirectives: () => (omittedGateMode === 'fail' ? [offDirective] : []),
  })
  const omittedThinker: ModelProfile = {
    ...thinker,
    id: 'thinker-cancelled-omitted-r6',
    reasoningOverride: 'off',
  }
  const omittedOwner = fOmitted.openOwner('epoch-r6-omitted', only(omittedThinker))
  fOmitted.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const omittedSlot123 = blueprintSlot(RUN, fOmitted.chapters)
  const oExec1 = ImportRunRepository.startOrResume(RUN, '派发前取消带拒收证据').execution
  const oCancelled = beginImport(omittedOwner, omittedSlot123, oExec1, omittedThinker.id)
  await omittedOwner.executeImportGeneration({ execution: oExec1, handle: oCancelled.handle, ordinal: 0, task: blueprintTask })

  omittedGateMode = 'verified'
  omittedThinker.reasoningOverride = 'high'
  fOmitted.current.dispatch = lengthTruncated
  const oHigh = beginImport(omittedOwner, omittedSlot123, oExec1, omittedThinker.id)
  expect(oHigh.handle.rootActionId).toBe(oCancelled.handle.rootActionId)
  await omittedOwner.executeImportGeneration({ execution: oExec1, handle: oHigh.handle, ordinal: 0, task: blueprintTask })
  expect(omittedOwner.splitImportBlueprintSlot({ handle: oHigh.handle, execution: oExec1 })).toEqual({ retired: true, splitAt: 1 })
  const oExhausted = rootBudget(fOmitted, oHigh.handle.rootActionId).maxActiveElapsedMs
  fOmitted.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(oExhausted, oHigh.handle.rootActionId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, oExec1)

  omittedThinker.reasoningOverride = 'off'
  const oExec2 = ImportRunRepository.startOrResume(RUN, '保留拒收证据校验').execution
  const oChild1 = blueprintSlot(RUN, fOmitted.chapters.slice(0, 1))
  expect(() => beginImport(omittedOwner, oChild1, oExec2, omittedThinker.id)).toThrow('ROOT_BUDGET_EXHAUSTED')

  omittedThinker.reasoningOverride = 'low'
  const oLowUnlocked = beginImport(omittedOwner, oChild1, oExec2, omittedThinker.id)
  expect(oLowUnlocked.handle.rootActionId).not.toBe(oHigh.handle.rootActionId)

  const cancelledArtifactId = fWithCancelled.db.prepare('SELECT artifact_id FROM generation_artifacts WHERE run_id=?')
    .pluck().get(cancelledRun.handle.runId) as string
  fWithCancelled.db.prepare("UPDATE generation_artifacts SET artifact_json=json_set(artifact_json,'$.text','篡改取消前产物') WHERE artifact_id=?")
    .run(cancelledArtifactId)
  const corruptRepo = new GenerationRunRepository(() => fWithCancelled.db)
  const corruptStored = corruptRepo.get(highRun.handle.runId)
  const corruptImports = new ImportGeneration(fWithCancelled.db, corruptRepo, corruptStored.binding.projectId, () => true, () => false, only(thinker))
  expect(() => corruptImports.modelTransition(corruptStored, thinker.id, true)).toThrow('GENERATION_LEDGER_UNREADABLE')

  const fSoloCancelled = importGenerationFixture(cleanup, 1, stop, {
    ensureReady: vi.fn(async () => ({ kind: 'failed' as const, failureCode: 'GENERATION_PROVIDER_AUTH_FAILED' as const })),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const soloThinker: ModelProfile = { ...thinker, id: 'thinker-solo-cancelled-r6', reasoningOverride: 'high' }
  const soloOwner = fSoloCancelled.openOwner('epoch-r6-solo-cancelled', only(soloThinker))
  fSoloCancelled.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const soloSlot = blueprintSlot(RUN, fSoloCancelled.chapters)
  const soloExec = ImportRunRepository.startOrResume(RUN, '仅含派发前取消尝试').execution
  const soloRun = beginImport(soloOwner, soloSlot, soloExec, soloThinker.id)
  await soloOwner.executeImportGeneration({ execution: soloExec, handle: soloRun.handle, ordinal: 0, task: blueprintTask })
  soloThinker.reasoningOverride = 'off'
  const soloRepo = new GenerationRunRepository(() => fSoloCancelled.db)
  const soloStored = soloRepo.get(soloRun.handle.runId)
  const soloImports = new ImportGeneration(fSoloCancelled.db, soloRepo, soloStored.binding.projectId, () => true, () => false, only(soloThinker))
  expect(soloImports.modelTransition(soloStored, soloThinker.id, true)).toEqual({ kind: 'unchanged' })
}, 60_000)

it('#1651 CodeRabbit r5115578719 有预算蓝图 length 槽位先 read 再 begin 支持新模型与同 ID 升级，并保留完整 stop 零网络重放', async () => {
  const fNewModel = importGenerationFixture(cleanup, 1)
  const oldModel: ModelProfile = structuredClone(model)
  const large = makeLargeModel({ id: 'large-pending-length-r6' })
  const ownerNew = fNewModel.openOwner('epoch-r6-pending-length-new', only(oldModel, large))
  fNewModel.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlotNew = blueprintSlot(RUN, fNewModel.chapters)
  fNewModel.current.dispatch = lengthTruncated

  const nExec1 = ImportRunRepository.startOrResume(RUN, '单章length换新模型').execution
  const firstNew = beginImport(ownerNew, singleSlotNew, nExec1, oldModel.id)
  await ownerNew.executeImportGeneration({ execution: nExec1, handle: firstNew.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, nExec1)

  expect(readWithPreferred(ownerNew, singleSlotNew, { recoverPendingBlueprintSplit: true, preferredModelId: oldModel.id })?.view.handle.runId)
    .toBe(firstNew.handle.runId)
  expect(readWithPreferred(ownerNew, singleSlotNew, { recoverPendingBlueprintSplit: true, preferredModelId: large.id }))
    .toBeNull()

  fNewModel.spy.mockClear()
  fNewModel.current.dispatch = stop
  const nExec2 = ImportRunRepository.startOrResume(RUN, '换新模型直接begin开新根').execution
  const switchedNew = beginImport(ownerNew, singleSlotNew, nExec2, large.id)
  expect(switchedNew.handle.runId).not.toBe(firstNew.handle.runId)
  expect(switchedNew.handle.rootActionId).not.toBe(firstNew.handle.rootActionId)
  expect(rootBudget(fNewModel, switchedNew.handle.rootActionId).maxOutputPerRequest).toBe(8192)
  await ownerNew.executeImportGeneration({ execution: nExec2, handle: switchedNew.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(fNewModel)).toHaveLength(1)
  expect(providerCalls(fNewModel)[0]!.model.id).toBe(large.id)

  const fSameIdMax = importGenerationFixture(cleanup, 3)
  const mutableModel: ModelProfile = structuredClone(model)
  const owner1 = fSameIdMax.openOwner('epoch-r6-pending-length-max', only(mutableModel))
  fSameIdMax.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const multiSlot = blueprintSlot(RUN, fSameIdMax.chapters)
  fSameIdMax.current.dispatch = lengthTruncated

  const exec1 = ImportRunRepository.startOrResume(RUN, '多章length待恢复').execution
  const firstRun1 = beginImport(owner1, multiSlot, exec1, mutableModel.id)
  await owner1.executeImportGeneration({ execution: exec1, handle: firstRun1.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  expect(readWithPreferred(owner1, multiSlot, { recoverPendingBlueprintSplit: true, preferredModelId: mutableModel.id })?.view.handle.runId)
    .toBe(firstRun1.handle.runId)

  mutableModel.maxTokens = 8192
  mutableModel.capabilities = { ...mutableModel.capabilities!, maxOutputTokens: 8192 }
  expect(readWithPreferred(owner1, multiSlot, { recoverPendingBlueprintSplit: true, preferredModelId: mutableModel.id }))
    .toBeNull()

  fSameIdMax.spy.mockClear()
  fSameIdMax.current.dispatch = stop
  const exec2 = ImportRunRepository.startOrResume(RUN, '同ID调大上限开新根').execution
  const upgradedSameId = beginImport(owner1, multiSlot, exec2, mutableModel.id)
  expect(upgradedSameId.handle.runId).not.toBe(firstRun1.handle.runId)
  expect(upgradedSameId.handle.rootActionId).not.toBe(firstRun1.handle.rootActionId)
  expect(rootBudget(fSameIdMax, upgradedSameId.handle.rootActionId).maxOutputPerRequest).toBe(8192)
  await owner1.executeImportGeneration({ execution: exec2, handle: upgradedSameId.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(fSameIdMax)).toHaveLength(1)
  expect(providerCalls(fSameIdMax)[0]!.plan.options.maxTokens).toBe(8192)

  const fSameRev = importGenerationFixture(cleanup, 1)
  const relayAuto: ModelProfile = {
    ...model,
    id: 'relay-pending-length-same-rev-r6',
    name: '不变revision降思考模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'qwen3-32b',
    baseUrl: 'https://relay-same-rev-r6.invalid/v1',
    maxTokens: 8192,
    reasoningOverride: 'auto',
    capabilities: undefined,
  }
  const owner2 = fSameRev.openOwner('epoch-r6-pending-length-same-rev', only(relayAuto))
  fSameRev.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot2 = blueprintSlot(RUN, fSameRev.chapters)
  fSameRev.current.dispatch = lengthTruncated

  const rExec1 = ImportRunRepository.startOrResume(RUN, '同revision单章length').execution
  const firstRun2 = beginImport(owner2, singleSlot2, rExec1, relayAuto.id)
  await owner2.executeImportGeneration({ execution: rExec1, handle: firstRun2.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, rExec1)

  expect(readWithPreferred(owner2, singleSlot2, { recoverPendingBlueprintSplit: true, preferredModelId: relayAuto.id })?.view.handle.runId)
    .toBe(firstRun2.handle.runId)

  relayAuto.reasoningAutoProbe = {
    version: 2,
    status: 'probed',
    mapping: {
      adapter: 'openai-thinking-budget',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 0, low: 1024 },
    },
    probedFor: resolveAutoProbeFingerprint(relayAuto)!,
    probedAt: new Date().toISOString(),
  }
  expect(readWithPreferred(owner2, singleSlot2, { recoverPendingBlueprintSplit: true, preferredModelId: relayAuto.id }))
    .toBeNull()

  fSameRev.spy.mockClear()
  fSameRev.current.dispatch = stop
  const rExec2 = ImportRunRepository.startOrResume(RUN, '同revision降思考开新根').execution
  const upgradedSameRev = beginImport(owner2, singleSlot2, rExec2, relayAuto.id)
  expect(upgradedSameRev.handle.runId).not.toBe(firstRun2.handle.runId)
  expect(upgradedSameRev.handle.rootActionId).not.toBe(firstRun2.handle.rootActionId)
  await owner2.executeImportGeneration({ execution: rExec2, handle: upgradedSameRev.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(fSameRev)[0]!.plan.options.reasoning).toEqual({
    adapter: 'openai-thinking-budget',
    thinkingBudget: 0,
  })

  const fStopControl = importGenerationFixture(cleanup, 1)
  const stopOld: ModelProfile = structuredClone(model)
  const stopLarge = makeLargeModel({ id: 'large-stop-control-r6' })
  const owner3 = fStopControl.openOwner('epoch-r6-stop-replay-control', only(stopOld, stopLarge))
  fStopControl.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot3 = blueprintSlot(RUN, fStopControl.chapters)
  fStopControl.current.dispatch = stop

  const sExec1 = ImportRunRepository.startOrResume(RUN, '完整stop未提交对照').execution
  const completedRun = beginImport(owner3, singleSlot3, sExec1, stopOld.id)
  const completedExec = await owner3.executeImportGeneration({
    execution: sExec1,
    handle: completedRun.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(completedExec.outcome.status).toBe('completed')

  fStopControl.spy.mockClear()
  expect(readWithPreferred(owner3, singleSlot3, { recoverPendingBlueprintSplit: true, preferredModelId: stopLarge.id })?.view.handle.runId)
    .toBe(completedRun.handle.runId)
  expect(() => beginImport(owner3, singleSlot3, sExec1, stopLarge.id)).toThrow('GENERATION_IMPORT_MODEL_CHANGED')
  expect(beginImport(owner3, singleSlot3, sExec1, stopOld.id).handle.runId).toBe(completedRun.handle.runId)
  const replayed = await owner3.executeImportGeneration({
    execution: sExec1,
    handle: completedRun.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(replayed.outcome.status).toBe('completed')
  expect(fStopControl.spy).not.toHaveBeenCalled()
}, 60_000)

it('#1651 R7 P2-1 同根 global 阶段的 REASONING_REJECTED 不污染未派发 blueprints 的观察基线与阶段，但仍保留跨阶段拒收黑名单', async () => {
  const f = importGenerationFixture(cleanup, 1, stop, {
    ensureReady: vi.fn(async () => ({
      kind: 'verified' as const,
      mapping: {
        adapter: 'openai-reasoning-effort' as const,
        supportedEfforts: ['off', 'low', 'medium', 'high'] as const,
        providerValues: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
      },
    })),
    quarantineDirective: vi.fn(),
    invalidateNegativeCache: vi.fn(),
  })
  const thinker: ModelProfile = {
    ...model,
    id: 'thinker-r7-cross-stage-reject',
    name: '跨阶段拒收隔离思考模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-r7-cross-stage',
    baseUrl: 'https://relay-r7-stage.invalid/v1',
    maxTokens: 4096,
    temperature: 0.7,
    reasoningOverride: 'low',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'medium', 'high'],
      providerValues: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
    },
    capabilities: {
      contextWindowTokens: 65536,
      maxOutputTokens: 4096,
      reasoning: true,
      structuredOutput: true,
      usage: true,
    },
  }
  const owner = f.openOwner('epoch-r7-cross-stage-reject', only(thinker))
  const exec1 = ImportRunRepository.startOrResume(RUN, '跨阶段拒收执行器').execution

  let globalCalls = 0
  f.current.dispatch = async (request, options) => {
    globalCalls += 1
    if (globalCalls === 1) throw new Error('GENERATION_REASONING_REJECTED')
    return stop(request, options)
  }
  const globalSlot: ImportGenerationSlot = { runId: RUN, stage: 'global', batchId: 'done' }
  const globalRun = beginImport(owner, globalSlot, exec1, thinker.id)
  const globalDone = await owner.executeImportGeneration({
    execution: exec1,
    handle: globalRun.handle,
    ordinal: 0,
    task: {
      purpose: 'import-global',
      output: 'structured-data',
      reasoningStage: 'planning',
      messages: [{ role: 'user', content: '全局设定' }],
    },
  })
  expect(globalDone.outcome.status).toBe('completed')
  expect(globalCalls).toBe(2)
  commitSlot(f, globalSlot, exec1, globalEffect(f, RUN)(globalRun.handle), owner)
  ImportRunRepository.advanceStage(RUN, 'global', 'style', exec1)

  f.current.dispatch = stop
  const styleSlot: ImportGenerationSlot = { runId: RUN, stage: 'style', batchId: 'done' }
  const styleRun = beginImport(owner, styleSlot, exec1, thinker.id, {
    parentRootActionId: globalRun.handle.rootActionId,
  })
  await owner.executeImportGeneration({
    execution: exec1,
    handle: styleRun.handle,
    ordinal: 0,
    task: {
      purpose: 'import-style',
      output: 'visible-text',
      reasoningStage: 'review',
      messages: [{ role: 'user', content: '文风分析' }],
    },
  })
  commitSlot(f, styleSlot, exec1, styleEffect(styleRun.handle), owner)
  ImportRunRepository.advanceStage(RUN, 'style', 'blueprints', exec1)

  thinker.reasoningOverride = 'high'
  const singleSlot = blueprintSlot(RUN, f.chapters)
  const bpRun = beginImport(owner, singleSlot, exec1, thinker.id, {
    parentRootActionId: globalRun.handle.rootActionId,
  })
  expect(bpRun.handle.rootActionId).toBe(globalRun.handle.rootActionId)
  expect(f.db.prepare('SELECT COUNT(*) FROM generation_attempts WHERE run_id=?').pluck().get(bpRun.handle.runId)).toBe(0)

  const repo = new GenerationRunRepository(() => f.db)
  const storedBp = repo.get(bpRun.handle.runId)
  const imports = new ImportGeneration(f.db, repo, storedBp.binding.projectId, () => true, () => false, only(thinker))

  thinker.temperature = 0.5
  thinker.reasoningOverride = 'off'
  expect(imports.modelTransition(storedBp, thinker.id, true)).toEqual({ kind: 'unchanged' })
  const sameRootRetry = beginImport(owner, singleSlot, exec1, thinker.id)
  expect(sameRootRetry.handle.rootActionId).toBe(globalRun.handle.rootActionId)

  f.db.prepare("UPDATE project_core SET creative_strategy='fluent-drafting' WHERE id='main'").run()
  thinker.reasoningOverride = 'auto'
  expect(imports.modelTransition(repo.get(sameRootRetry.handle.runId), thinker.id, true)).toEqual({ kind: 'unchanged' })

  thinker.temperature = 0.7
  thinker.reasoningOverride = 'high'
  const bpHighRun = beginImport(owner, singleSlot, exec1, thinker.id)
  expect(bpHighRun.handle.rootActionId).toBe(globalRun.handle.rootActionId)
  f.current.dispatch = lengthTruncated
  await owner.executeImportGeneration({ execution: exec1, handle: bpHighRun.handle, ordinal: 0, task: blueprintTask })

  const storedBpHigh = repo.get(bpHighRun.handle.runId)
  thinker.reasoningOverride = 'low'
  expect(imports.modelTransition(storedBpHigh, thinker.id, true)).toEqual({ kind: 'unchanged' })

  thinker.reasoningOverride = 'off'
  expect(imports.modelTransition(storedBpHigh, thinker.id, true)).toEqual({
    kind: 'capacity-upgraded',
    modelId: thinker.id,
    reason: 'reasoning-reduced',
  })
}, 60_000)

it('#1651 R7 P2-2 持久化账本中损坏的 reasoning 或 omittedReasoning 指令 fail-closed 抛 GENERATION_LEDGER_UNREADABLE，不崩溃也不放行', async () => {
  const f = importGenerationFixture(cleanup, 1)
  const thinker: ModelProfile = {
    ...model,
    id: 'thinker-r7-corrupt-directive',
    name: '损坏指令思考模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'thinker-r7-corrupt',
    baseUrl: 'https://relay-r7-corrupt.invalid/v1',
    maxTokens: 4096,
    reasoningOverride: 'high',
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low', 'medium', 'high'],
      providerValues: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
    },
    capabilities: {
      contextWindowTokens: 65536,
      maxOutputTokens: 4096,
      reasoning: true,
      structuredOutput: true,
      usage: true,
    },
  }
  const large = makeLargeModel({ id: 'large-r7-corrupt-directive' })
  const owner = f.openOwner('epoch-r7-corrupt-directive', only(thinker, large))
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated

  const exec1 = ImportRunRepository.startOrResume(RUN, '损坏指令测试执行器').execution
  const firstRun = beginImport(owner, singleSlot, exec1, thinker.id)
  await owner.executeImportGeneration({ execution: exec1, handle: firstRun.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  const attemptId = f.db.prepare('SELECT attempt_id FROM generation_attempts WHERE run_id=?')
    .pluck().get(firstRun.handle.runId) as string
  const originalUsageJson = f.db.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?')
    .pluck().get(attemptId) as string
  const originalUsage = JSON.parse(originalUsageJson) as Record<string, unknown>

  const repo = new GenerationRunRepository(() => f.db)
  const storedRun = repo.get(firstRun.handle.runId)
  const imports = new ImportGeneration(f.db, repo, storedRun.binding.projectId, () => true, () => false, only(thinker, large))

  const exec2 = ImportRunRepository.startOrResume(RUN, '损坏指令续跑').execution
  thinker.reasoningOverride = 'off'

  const setUsage = (patch: Record<string, unknown>) => {
    const next = { ...originalUsage, ...patch }
    f.db.prepare('UPDATE generation_attempts SET usage_receipt_json=? WHERE attempt_id=?')
      .run(JSON.stringify(next), attemptId)
  }

  const corruptReasoningCases: unknown[] = [
    { adapter: 'openai-reasoning-effort' },
    { adapter: 'openai-reasoning-effort', reasoningEffort: '   ' },
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'high!' },
    { adapter: 'openai-reasoning-effort', reasoningEffort: ' high' },
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'high ' },
    { adapter: 'openai-reasoning-effort', reasoningEffort: ' high ' },
    { adapter: 'openai-reasoning-effort', reasoningEffort: '1high' },
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'a'.repeat(65) },
    { adapter: 'unknown-adapter', reasoningEffort: 'high' },
    { adapter: 'openai-thinking-budget', thinkingBudget: -1 },
    { adapter: 'gemini-thinking-level', thinkingLevel: 'ultra' },
    { adapter: 'siliconflow-v4-thinking', reasoningEffort: 'low' },
    { adapter: 'deepseek-v4-thinking', thinking: 'disabled', reasoningEffort: 'high' },
    'invalid-scalar',
  ]
  for (const badReasoning of corruptReasoningCases) {
    setUsage({ reasoning: badReasoning })
    expect(() => imports.modelTransition(storedRun, thinker.id, true)).toThrow('GENERATION_LEDGER_UNREADABLE')
    expect(() => beginImport(owner, singleSlot, exec2, thinker.id)).toThrow('GENERATION_LEDGER_UNREADABLE')
    expect(() => beginImport(owner, singleSlot, exec2, large.id)).toThrow('GENERATION_LEDGER_UNREADABLE')
  }

  const corruptOmittedCases: unknown[] = [
    [{ adapter: 'openai-reasoning-effort' }],
    [{ adapter: 'openai-reasoning-effort', reasoningEffort: 'high!' }],
    [{ adapter: 'openai-reasoning-effort', reasoningEffort: ' high ' }],
    [{ adapter: 'unknown-adapter' }],
    'not-an-array',
    null,
  ]
  for (const badOmitted of corruptOmittedCases) {
    setUsage({ omittedReasoning: badOmitted })
    expect(() => imports.modelTransition(storedRun, thinker.id, true)).toThrow('GENERATION_LEDGER_UNREADABLE')
    expect(() => beginImport(owner, singleSlot, exec2, thinker.id)).toThrow('GENERATION_LEDGER_UNREADABLE')
  }

  f.db.prepare('UPDATE generation_attempts SET usage_receipt_json=? WHERE attempt_id=?')
    .run(originalUsageJson, attemptId)
  expect(imports.modelTransition(storedRun, thinker.id, true)).toEqual({
    kind: 'capacity-upgraded',
    modelId: thinker.id,
    reason: 'reasoning-reduced',
  })
}, 60_000)

it('#1651 R8 P1 deepseek-v4-thinking 未指定 reasoningEffort 按映射/有效档解析且未知时失败封闭，同时保留 enabled->disabled 降档', async () => {
  const highDirective = { adapter: 'deepseek-v4-thinking' as const, thinking: 'enabled' as const, reasoningEffort: 'high' as const }
  const unspecifiedEnabled = { adapter: 'deepseek-v4-thinking' as const, thinking: 'enabled' as const }
  const disabledDirective = { adapter: 'deepseek-v4-thinking' as const, thinking: 'disabled' as const }
  const lowDirective = { adapter: 'deepseek-v4-thinking' as const, thinking: 'enabled' as const, reasoningEffort: 'low' as const }
  const highEnabledMapping = {
    adapter: 'deepseek-v4-thinking' as const,
    supportedEfforts: ['off', 'high'] as const,
    providerValues: { off: 'disabled', high: 'enabled' },
  }
  const maxEnabledMapping = {
    adapter: 'deepseek-v4-thinking' as const,
    supportedEfforts: ['off', 'max'] as const,
    providerValues: { off: 'disabled', max: 'enabled' },
  }
  const ambiguousEnabledMapping = {
    adapter: 'deepseek-v4-thinking' as const,
    supportedEfforts: ['off', 'low', 'high'] as const,
    providerValues: { off: 'disabled', low: 'enabled', high: 'enabled' },
  }
  const lowEnabledMapping = {
    adapter: 'deepseek-v4-thinking' as const,
    supportedEfforts: ['off', 'low', 'high'] as const,
    providerValues: { off: 'disabled', low: 'enabled', high: 'high' },
  }

  expect(isReasoningBudgetReduced(highDirective, true, unspecifiedEnabled)).toBe(false)
  expect(isReasoningBudgetReduced(highDirective, true, unspecifiedEnabled, {
    mapping: highEnabledMapping,
    currentEffective: 'high',
  })).toBe(false)
  expect(isReasoningBudgetReduced(highDirective, true, unspecifiedEnabled, {
    mapping: maxEnabledMapping,
    currentEffective: 'max',
  })).toBe(false)
  expect(isReasoningBudgetReduced(highDirective, true, unspecifiedEnabled, {
    mapping: ambiguousEnabledMapping,
    currentEffective: 'low',
  })).toBe(false)
  expect(isReasoningBudgetReduced(highDirective, true, unspecifiedEnabled, {
    mapping: lowEnabledMapping,
    currentEffective: 'low',
  })).toBe(true)
  expect(isReasoningBudgetReduced(unspecifiedEnabled, true, disabledDirective)).toBe(true)
  expect(isReasoningBudgetReduced(unspecifiedEnabled, true, disabledDirective, {
    mapping: highEnabledMapping,
    currentEffective: 'off',
  })).toBe(true)
  expect(isReasoningBudgetReduced(unspecifiedEnabled, true, lowDirective)).toBe(false)
  expect(isReasoningBudgetReduced(unspecifiedEnabled, true, lowDirective, {
    mapping: {
      adapter: 'deepseek-v4-thinking',
      supportedEfforts: ['off', 'low', 'high'],
      providerValues: { off: 'disabled', low: 'low', high: 'enabled' },
    },
  })).toBe(true)

  const f = importGenerationFixture(cleanup, 1)
  const deepseek: ModelProfile = {
    ...model,
    id: 'ds-v4-r8-unspecified',
    name: 'DeepSeek V4 R8',
    provider: 'deepseek',
    protocol: 'openai',
    modelName: 'deepseek-v4-flash',
    baseUrl: 'https://api.deepseek.com',
    maxTokens: 16_384,
    reasoningOverride: 'high',
    capabilities: undefined,
  }
  const owner = f.openOwner('epoch-r8-deepseek-unspecified', only(deepseek))
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const singleSlot = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated

  const exec1 = ImportRunRepository.startOrResume(RUN, 'ds-r8-执行器').execution
  const firstRun = beginImport(owner, singleSlot, exec1, deepseek.id)
  await owner.executeImportGeneration({ execution: exec1, handle: firstRun.handle, ordinal: 0, task: blueprintTask })
  const compactRun = beginImport(owner, singleSlot, exec1, deepseek.id, {
    parentRootActionId: firstRun.handle.rootActionId,
    importBlueprintRetryMode: 'compact-single',
  })
  await owner.executeImportGeneration({ execution: exec1, handle: compactRun.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)

  deepseek.reasoningMapping = { ...highEnabledMapping, supportedEfforts: [...highEnabledMapping.supportedEfforts] }
  deepseek.reasoningOverride = 'high'
  const exec2 = ImportRunRepository.startOrResume(RUN, 'ds-r8-切未指定enabled仍不解锁').execution
  const stillLocked = beginImport(owner, singleSlot, exec2, deepseek.id)
  expect(stillLocked.handle.rootActionId).toBe(firstRun.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, stillLocked.handle.runId)?.blueprintRetryMode).toBe('compact-single')
  await owner.executeImportGeneration({ execution: exec2, handle: stillLocked.handle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec2)

  deepseek.reasoningOverride = 'off'
  f.spy.mockClear()
  f.current.dispatch = stop
  const exec3 = ImportRunRepository.startOrResume(RUN, 'ds-r8-切disabled解锁').execution
  const unlocked = beginImport(owner, singleSlot, exec3, deepseek.id)
  expect(unlocked.handle.rootActionId).not.toBe(firstRun.handle.rootActionId)
  expect(owner.readImportGeneration(singleSlot, unlocked.handle.runId)?.blueprintRetryMode).toBeUndefined()
  await owner.executeImportGeneration({ execution: exec3, handle: unlocked.handle, ordinal: 0, task: blueprintTask })
  expect(providerCalls(f)[0]!.plan.options.reasoning).toEqual(disabledDirective)
}, 60_000)

it('#1651 OCR #19 退役最新运行（blueprints-cleared / legacy-batch-resized）解锁时仍校验账本可读性与非预算阻断码', async () => {
  const small: ModelProfile = structuredClone(model)
  const large = makeLargeModel({ id: 'retired-unlock-large' })

  const fBlocked = importGenerationFixture(cleanup, 1)
  const ownerBlocked = fBlocked.openOwner('epoch-ocr19-blocked', only(small, large))
  await runGlobal(fBlocked)
  await runStyle(fBlocked)
  const exec1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot1 = blueprintSlot(RUN, fBlocked.chapters)
  fBlocked.current.dispatch = lengthTruncated
  const bpRun = openSlot(fBlocked, slot1, exec1, ownerBlocked)
  await ownerBlocked.executeImportGeneration({ execution: exec1, handle: bpRun, ordinal: 0, task: blueprintTask })
  fBlocked.db.prepare(
    `UPDATE generation_runs SET binding_json=json_remove(json_set(binding_json,'$."$importRetirement"','blueprints-cleared'),'$."$importSplitAt"') WHERE run_id=?`,
  ).run(bpRun.runId)
  fBlocked.db.prepare('UPDATE generation_roots SET blocked_code=? WHERE root_action_id=?').run(
    'GENERATION_STORAGE_FAILED',
    bpRun.rootActionId,
  )
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec1)
  const exec2 = ImportRunRepository.startOrResume(RUN, 'ocr19-换模型解锁').execution
  expect(() => beginImport(ownerBlocked, slot1, exec2, large.id)).toThrow('GENERATION_STORAGE_FAILED')

  const fCorrupt = importGenerationFixture(cleanup, 1)
  const ownerCorrupt = fCorrupt.openOwner('epoch-ocr19-corrupt', only(small, large))
  await runGlobal(fCorrupt)
  await runStyle(fCorrupt)
  const exec3 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot2 = blueprintSlot(RUN, fCorrupt.chapters)
  fCorrupt.current.dispatch = lengthTruncated
  const bpRun2 = openSlot(fCorrupt, slot2, exec3, ownerCorrupt)
  await ownerCorrupt.executeImportGeneration({ execution: exec3, handle: bpRun2, ordinal: 0, task: blueprintTask })
  fCorrupt.db.prepare(
    `UPDATE generation_runs SET binding_json=json_set(binding_json,'$."$importRetirement"','legacy-batch-resized') WHERE run_id=?`,
  ).run(bpRun2.runId)
  fCorrupt.db.prepare(
    `UPDATE generation_attempts SET usage_receipt_json='{bad' WHERE run_id=?`,
  ).run(bpRun2.runId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, exec3)
  const exec4 = ImportRunRepository.startOrResume(RUN, 'ocr19-换模型解锁损坏').execution
  expect(() => beginImport(ownerCorrupt, slot2, exec4, large.id)).toThrow('GENERATION_LEDGER_UNREADABLE')
}, 60_000)

it('#1651 OCR #6 previous-model-removed 在 ImportGeneration.admit 边界直接拒绝缺失或空替换模型 ID', async () => {
  const f = importGenerationFixture(cleanup, 1)
  const embeddingOnly: ModelProfile = {
    ...makeLargeModel({ id: 'ocr6-embed-only' }),
    purposes: ['embedding'],
  }
  await runGlobal(f)
  await runStyle(f)
  const exec1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, exec1)
  const exec2 = ImportRunRepository.startOrResume(RUN, 'ocr6-删旧续跑').execution
  const slot = blueprintSlot(RUN, f.chapters)
  const repo = new GenerationRunRepository(() => f.db)
  const latestRunId = f.db.prepare('SELECT run_id FROM generation_runs ORDER BY rowid DESC LIMIT 1').pluck().get() as string
  const projectId = repo.get(latestRunId).binding.projectId

  const importsNull = new ImportGeneration(f.db, repo, projectId, () => true, () => true, () => null)
  const baseSelection = {
    ...stageSelection.blueprints,
    uiActionNonce: 'ocr6-nonce',
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    importSlot: slot,
    importExecution: { owner: exec2.owner, epoch: exec2.epoch },
  }

  expect(() => importsNull.admit({
    ...baseSelection,
    modelId: 'missing-replacement',
  } as BeginGenerationRequest)).toThrow('MODEL_NOT_FOUND')

  expect(() => importsNull.admit({
    ...baseSelection,
    modelId: '   ',
  } as BeginGenerationRequest)).toThrow('MODEL_NOT_FOUND')

  const withoutModelId = JSON.parse(JSON.stringify(baseSelection)) as BeginGenerationRequest
  expect(() => importsNull.admit(withoutModelId)).toThrow('MODEL_NOT_FOUND')

  const importsEmbed = new ImportGeneration(f.db, repo, projectId, () => true, () => true, only(embeddingOnly))
  expect(() => importsEmbed.admit({
    ...baseSelection,
    modelId: embeddingOnly.id,
  } as BeginGenerationRequest)).toThrow('GENERATION_MODEL_MISSING')
}, 60_000)

it('#1651 OCR #5 userMaxOutputTokens 为 null 时 evaluateImportModelTransition 保守返回 unchanged', async () => {
  const f = importGenerationFixture(cleanup, 1)
  const thinker: ModelProfile = {
    ...model,
    id: 'ocr5-thinker',
    provider: 'deepseek',
    protocol: 'openai',
    modelName: 'deepseek-v4-flash',
    baseUrl: 'https://api.deepseek.com',
    maxTokens: 4096,
    reasoningOverride: 'high',
    capabilities: {
      contextWindowTokens: 131_072,
      maxOutputTokens: 4096,
      reasoning: true,
      structuredOutput: true,
      usage: true,
    },
  }
  const owner = f.openOwner('epoch-ocr5', only(thinker))
  f.db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run(RUN)
  const exec = ImportRunRepository.startOrResume(RUN, 'ocr5-基线').execution
  const slot = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated
  const run = beginImport(owner, slot, exec, thinker.id)
  await owner.executeImportGeneration({ execution: exec, handle: run.handle, ordinal: 0, task: blueprintTask })

  const stored = new GenerationRunRepository(() => f.db).get(run.handle.runId)
  const invalidBudgetModel: ModelProfile = {
    ...thinker,
    maxTokens: 0,
    reasoningOverride: 'off',
    capabilities: { ...thinker.capabilities!, maxOutputTokens: 0 },
  }
  expect(evaluateImportModelTransition({
    previousRun: stored,
    candidateModelId: invalidBudgetModel.id,
    allowModelSwitch: true,
    loadModel: only(invalidBudgetModel),
    previousReasoning: { adapter: 'deepseek-v4-thinking', thinking: 'enabled', reasoningEffort: 'high' },
    reasoningStage: 'extraction',
  })).toEqual({ kind: 'unchanged' })
}, 60_000)

it('#1651 OCR #18 单章 length 同模型在线与崩溃重附均直接进入 compact-single，零白烧普通契约调用', async () => {
  const originalLLM = useLLMStore.getState()
  const originalProject = useProjectStore.getState().currentProject
  cleanup.push(() => {
    vi.unstubAllGlobals()
    useLLMStore.setState(originalLLM)
    useProjectStore.setState({ currentProject: originalProject })
  })

  const makeBlueprintReply = () => JSON.stringify({
    blueprints: [{
      chapterNumber: 1,
      title: '第1章',
      role: 'setup',
      purpose: '推进主线',
      keyEvents: '主角在旧港发现异常信号',
      characters: ['林岚'],
      relationships: [],
      suspenseHook: '灯塔熄灭',
    }],
  })

  const wireBridge = (
    owner: ImportGenerationFixture['owner'],
    slot: ImportGenerationSlot,
    execution: ImportRunExecutionLease,
    activeModel: ModelProfile,
    projectId: string,
    epoch: string,
    prompts: string[],
  ) => {
    useLLMStore.setState({ models: [activeModel], defaultModelId: activeModel.id, stageModelIds: {} })
    useProjectStore.setState({
      currentProject: {
        id: projectId,
        name: 'ocr18',
        path: 'C:/ocr18',
        sessionLease: epoch,
      } as NonNullable<ReturnType<typeof useProjectStore.getState>['currentProject']>,
    })
    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string, request: unknown) => {
          if (channel === 'import-generation:read') {
            const req = request as {
              slot: ImportGenerationSlot
              runId?: string
              recoverPendingBlueprintSplit?: boolean
              preferredModelId?: string
            }
            return owner.readImportGeneration(req.slot, req.runId, {
              ...(req.recoverPendingBlueprintSplit ? { recoverPendingBlueprintSplit: true } : {}),
              ...(typeof req.preferredModelId === 'string' ? { preferredModelId: req.preferredModelId } : {}),
            })
          }
          if (channel === 'generation:begin') {
            return owner.begin(request as BeginGenerationRequest)
          }
          if (channel === 'generation:read') {
            return owner.read(request as Parameters<ImportGenerationFixture['owner']['read']>[0])
          }
          if (channel === 'import-generation:execute') {
            const req = request as Parameters<ImportGenerationFixture['owner']['executeImportGeneration']>[0]
            prompts.push(req.task.messages.map(m => m.content).join('\n'))
            return owner.executeImportGeneration(req)
          }
          if (channel === 'db:blueprint-character-sync-get') {
            return { status: 'completed', completionReceipt: { operationId: 'sync-ocr18', status: 'committed' } }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })
    const context: WorkflowContext = {
      runId: 'workflow-ocr18',
      cancelled: false,
      projectPath: 'C:/ocr18',
      projectSession: {
        projectId,
        leaseId: epoch,
        projectPath: 'C:/ocr18',
      },
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {},
      data: {
        importRunPurpose: 'reference',
        importGenerationSlot: slot,
        importRunExecution: { owner: execution.owner, epoch: execution.epoch },
      },
    }
    return context
  }

  const fOnline = importGenerationFixture(cleanup, 1)
  const activeModel: ModelProfile = structuredClone(model)
  const ownerOnline = fOnline.openOwner('epoch-ocr18-online', only(activeModel))
  await runGlobal(fOnline)
  await runStyle(fOnline)
  const execOnline = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slotOnline = blueprintSlot(RUN, fOnline.chapters)
  const onlinePrompts: string[] = []
  let onlineCalls = 0
  fOnline.current.dispatch = async (_request, options) => {
    onlineCalls += 1
    if (onlineCalls === 1) {
      options.onVisible({ kind: 'delta', text: '{"blueprints":[{"chapterNumber":1' })
      return { finishReason: 'length', usage: null }
    }
    options.onVisible({ kind: 'delta', text: makeBlueprintReply() })
    return { finishReason: 'stop', usage: null }
  }
  const makeCommitReceipt = (operationId: string) => vi.fn(async (payload: BlueprintRangeCommitRequest) => ({
    operationId,
    idempotent: false,
    startChapter: payload.startChapter,
    endChapter: payload.endChapter,
    snapshot: payload.blueprints.map(blueprint => ({ ...blueprint })),
    characterSyncOperation: { operationId: 'sync-ocr18', status: 'already-satisfied' },
  }) as unknown as BlueprintRangeCommitReceipt)
  const commitOnline = makeCommitReceipt('op-online')
  const onlineLatestId = fOnline.db.prepare('SELECT run_id FROM generation_runs ORDER BY rowid DESC LIMIT 1').pluck().get() as string
  const onlineProjectId = new GenerationRunRepository(() => fOnline.db).get(onlineLatestId).binding.projectId
  await new InferBlueprintsPerChapterCommand(undefined, commitOnline, false, true).execute({
    step: {},
    context: wireBridge(ownerOnline, slotOnline, execOnline, activeModel, onlineProjectId, 'epoch-ocr18-online', onlinePrompts),
    callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
  })
  expect(onlineCalls).toBe(2)
  expect(onlinePrompts[0]).not.toContain('【精简输出要求】')
  expect(onlinePrompts[1]).toContain('【精简输出要求】')
  expect(commitOnline).toHaveBeenCalledOnce()

  const fResume = importGenerationFixture(cleanup, 1)
  const ownerResume = fResume.openOwner('epoch-ocr18-resume', only(activeModel))
  await runGlobal(fResume)
  await runStyle(fResume)
  const execResume1 = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slotResume = blueprintSlot(RUN, fResume.chapters)
  fResume.current.dispatch = lengthTruncated
  const preCrashHandle = openSlot(fResume, slotResume, execResume1, ownerResume)
  await ownerResume.executeImportGeneration({ execution: execResume1, handle: preCrashHandle, ordinal: 0, task: blueprintTask })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'OUTPUT_TOO_LONG' }, execResume1)
  const execResume2 = ImportRunRepository.startOrResume(RUN, 'ocr18-崩溃续跑').execution

  const resumePrompts: string[] = []
  let resumeCalls = 0
  let dispatchedResumePrompt = ''
  fResume.current.dispatch = async (_request, options) => {
    resumeCalls += 1
    dispatchedResumePrompt = resumePrompts.at(-1) ?? ''
    options.onVisible({ kind: 'delta', text: makeBlueprintReply() })
    return { finishReason: 'stop', usage: null }
  }
  const commitResume = makeCommitReceipt('op-resume')
  const resumeLatestId = fResume.db.prepare('SELECT run_id FROM generation_runs ORDER BY rowid DESC LIMIT 1').pluck().get() as string
  const resumeProjectId = new GenerationRunRepository(() => fResume.db).get(resumeLatestId).binding.projectId
  await new InferBlueprintsPerChapterCommand(undefined, commitResume, false, true).execute({
    step: {},
    context: wireBridge(ownerResume, slotResume, execResume2, activeModel, resumeProjectId, 'epoch-ocr18-resume', resumePrompts),
    callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
  })
  expect(resumeCalls).toBe(1)
  expect(resumePrompts).toHaveLength(2)
  expect(dispatchedResumePrompt).toContain('【精简输出要求】')
  expect(commitResume).toHaveBeenCalledOnce()
}, 60_000)
