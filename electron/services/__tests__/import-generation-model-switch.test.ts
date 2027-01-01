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
import { isReasoningBudgetReduced } from '../import-generation-model'
import {
  blueprintEffect,
  blueprintSlot,
  commitSlot,
  importGenerationFixture,
  model,
  openSlot,
  rootBudget,
  runGlobal,
  runStyle,
  stageSelection,
  stop,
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
