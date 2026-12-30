import { afterEach, expect, it, vi } from 'vitest'
import { readMainGenerationPolicy } from '../main-generation-plan'
import { GenerationRunRepository } from '../../repositories/generation-run-repository'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import type { BeginGenerationRequest } from '../../../src/shared/generation-owner-contract'
import { planBlueprintGenerationCost } from '../../../src/services/workflows/blueprint-batch-policy'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import { generateSlot, globalEffect, commitSlot, importGenerationFixture, model, rootBudget, runBlueprints, runGlobal, runStyle, stageSelection, stop } from './import-generation-fixture'

vi.mock('../../database', async importOriginal => ({ ...await importOriginal<typeof import('../../database')>(), getProjectDb: vi.fn(), getCurrentProjectPath: vi.fn() }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.restoreAllMocks() })

function expectedImportRootBudget(chapterCount: number) {
  const requests = 2 * 32 + planBlueprintGenerationCost(chapterCount).recoveryCallBound
  return { maxPhysicalRequests: requests, maxActiveElapsedMs: 3_600_000 / 32 * requests }
}

const fixture = (chapterCount: number, dispatch: GenerationRunServiceDependencies['dispatch'] = stop) => importGenerationFixture(cleanup, chapterCount, dispatch)

it('160 章参考小说导入：global、style 与全部 54 批蓝图共用的根按整个导入运行的工作量定额，一次跑完', async () => {
  const f = fixture(160)
  const global = await runGlobal(f)
  const style = await runStyle(f)
  const blueprints = await runBlueprints(f, f.chapters)
  expect(new Set([global, style, ...blueprints].map(handle => (handle as { rootActionId: string }).rootActionId)).size).toBe(1)
  expect(f.spy).toHaveBeenCalledTimes(56)
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(160)
  const budget = rootBudget(f, (global as { rootActionId: string }).rootActionId)
  expect(budget).toMatchObject(expectedImportRootBudget(160))
  const binding = JSON.parse(f.db.prepare('SELECT binding_json FROM generation_runs ORDER BY rowid LIMIT 1').pluck().get() as string)
  expect(readMainGenerationPolicy(binding.sourceManifest.policy).budget).toEqual(budget)
}, 120_000)

it.each(['style', 'blueprints'] as const)('重新开始后第一个 slot 落在 %s 阶段时，新根仍按整个导入运行的工作量定额并能跑完', async stage => {
  const f = fixture(170)
  const oldRoot = (await runGlobal(f) as { rootActionId: string }).rootActionId
  if (stage === 'blueprints') {
    await runStyle(f)
    await runBlueprints(f, f.chapters.slice(0, 150))
    f.db.prepare("UPDATE blueprints SET user_guidance='作者补充：信件来自灯塔', notes='作者批注' WHERE chapter_number=3").run()
  }
  f.db.prepare("UPDATE import_runs SET status='failed' WHERE id='长篇导入'").run()
  const restarted = ImportRunRepository.restart('长篇导入', '重新开始')
  expect(restarted.stage).toBe(stage)
  if (stage === 'style') await runStyle(f, '重新开始')
  const handles = await runBlueprints(f, f.chapters, '重新开始')
  const newRoot = (handles[0] as { rootActionId: string }).rootActionId
  expect(newRoot).not.toBe(oldRoot)
  expect(rootBudget(f, newRoot)).toMatchObject(expectedImportRootBudget(170))
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(170)
  expect(f.db.prepare('SELECT title FROM blueprints WHERE chapter_number=150').pluck().get()).toBe('推演150')
  if (stage === 'blueprints') expect(f.db.prepare('SELECT user_guidance,notes FROM blueprints WHERE chapter_number=3').get()).toEqual({ user_guidance: '作者补充：信件来自灯塔', notes: '作者批注' })
}, 180_000)

it('请求进行中活动时长用完时，导入回执把 ROOT_BUDGET_EXHAUSTED 交给渲染端', async () => {
  const f = fixture(1, async (_request, options) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 3000)
      options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
    })
    return { finishReason: 'stop', usage: null }
  })
  const execution = ImportRunRepository.startOrResume('长篇导入', '合成执行器').execution
  const slot = { runId: '长篇导入', stage: 'global' as const, batchId: 'done' }
  const { handle } = f.owner.begin({ ...stageSelection.global, uiActionNonce: '首次导入', modelId: model.id, selectedDraftIds: [], selectedFinalizedDraftIds: [], importSlot: slot, importExecution: { owner: execution.owner, epoch: execution.epoch } } as BeginGenerationRequest)
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(rootBudget(f, handle.rootActionId).maxActiveElapsedMs - 200, handle.rootActionId)
  const receipt = await f.owner.executeImportGeneration({ execution, handle, ordinal: 0, task: { purpose: 'import-global', output: 'structured-data', messages: [{ role: 'user', content: '推演参考小说' }] } })
  expect(f.db.prepare('SELECT blocked_code FROM generation_roots WHERE root_action_id=?').pluck().get(handle.rootActionId)).toBe('ROOT_BUDGET_EXHAUSTED')
  expect(receipt.outcome).toMatchObject({ status: 'incomplete', finishReason: 'error', receipt: { failureCode: 'ROOT_BUDGET_EXHAUSTED' } })
})

it('根时长耗尽时，仍在推理的导入请求能收尾并提交已生成的结果', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture(1, async (request, options) => {
      options.onReasoning?.('还有进展')
      await vi.advanceTimersByTimeAsync(2000)
      return stop(request, options)
    })
    const execution = ImportRunRepository.startOrResume('长篇导入', '合成执行器').execution
    const slot = { runId: '长篇导入', stage: 'global' as const, batchId: 'done' }
    const { handle } = f.owner.begin({ ...stageSelection.global, uiActionNonce: '首次导入', modelId: model.id, selectedDraftIds: [], selectedFinalizedDraftIds: [], importSlot: slot, importExecution: { owner: execution.owner, epoch: execution.epoch } } as BeginGenerationRequest)
    const limit = rootBudget(f, handle.rootActionId).maxActiveElapsedMs
    f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(limit - 1000, handle.rootActionId)
    const receipt = await f.owner.executeImportGeneration({ execution, handle, ordinal: 0, task: { purpose: 'import-global', output: 'structured-data', messages: [{ role: 'user', content: '推演参考小说' }] } })
    expect(receipt.outcome.status).toBe('completed')
    expect(new GenerationRunRepository(() => f.db).budget(handle.rootActionId).activeElapsedMs).toBeGreaterThan(limit)
    commitSlot(f, slot, execution, globalEffect(f, slot.runId)(handle))
  } finally {
    vi.useRealTimers()
  }
})

it('keeps one import ordinal and commits the result after a budgeted compatibility retry', async () => {
  const gate = {
    ensureReady: vi.fn(async () => ({ kind: 'verified', mapping: {
      adapter: 'openai-reasoning-effort', supportedEfforts: ['low'], providerValues: { low: 'low' },
    } } as const)),
    quarantineDirective: vi.fn(), invalidateNegativeCache: vi.fn(),
  }
  const dispatch = vi.fn(stop).mockRejectedValueOnce(new Error('GENERATION_REASONING_REJECTED'))
  const f = importGenerationFixture(cleanup, 3, dispatch, gate)
  const slot = { runId: '长篇导入', stage: 'global', batchId: 'done' } as const
  const execution = ImportRunRepository.startOrResume(slot.runId, '合成执行器').execution
  const { handle, receipt } = generateSlot(f, slot, execution)
  expect((await receipt).outcome.status).toBe('completed')
  expect((await generateSlot(f, slot, execution).receipt).outcome.status).toBe('completed')
  expect(dispatch).toHaveBeenCalledTimes(2)
  expect(gate.quarantineDirective).toHaveBeenCalledOnce()
  expect(gate.ensureReady).toHaveBeenCalledOnce()
  const next = await f.owner.executeImportGeneration({ handle, ordinal: 1, execution, task: {
    purpose: 'import-global', output: 'structured-data', messages: [{ role: 'user', content: '下一条' }],
  } })
  expect(next.run.ledger?.physicalRequests).toBe(3)
  commitSlot(f, slot, execution, globalEffect(f, slot.runId)(handle))
})

it('暂停后重开导入，累计等待超过旧上限仍可完成下一次请求', async () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const f = fixture(3, async (request, options) => {
    now += 106_000
    return stop(request, options)
  })
  const slot = { runId: '长篇导入', stage: 'global', batchId: 'done' } as const
  const execution = ImportRunRepository.startOrResume(slot.runId, '合成执行器').execution
  const { handle, receipt } = generateSlot(f, slot, execution)
  expect((await receipt).outcome.status).toBe('completed')
  const task = { purpose: 'import-global', output: 'structured-data' as const, messages: [{ role: 'user' as const, content: '下一条' }] }
  for (const ordinal of [1, 2]) {
    expect((await f.owner.executeImportGeneration({ handle, ordinal, execution, task })).outcome.status).toBe('completed')
  }
  f.owner.pause(handle)
  const reopened = f.openOwner('epoch-2')
  const resumed = await reopened.resume(handle)
  const result = await reopened.executeImportGeneration({ handle: resumed.handle, ordinal: 3, execution, task })
  expect(result.outcome.status).toBe('completed')
  const budget = new GenerationRunRepository(() => f.db).budget(handle.rootActionId)
  expect(budget.attempts.map(attempt => attempt.preAnswerMs)).toEqual([106_000, 106_000, 106_000, 106_000])
})

it.each([false, true])('导入计时失败不截断生成，快照失败时保留完整尾部，快照失败=%s', async snapshotFails => {
  const savedPrefix = ' '.repeat(4096)
  const f = fixture(1, async (_request, options) => {
    options.onVisible({ kind: 'delta', text: savedPrefix })
    options.onVisible({ kind: 'delta', text: '\r\n' })
    if (snapshotFails) vi.spyOn(GenerationRunRepository.prototype, 'snapshot').mockImplementation(() => { throw new Error('快照写入失败') })
    options.onReasoning?.('思'.repeat(7000))
    options.onVisible({ kind: 'delta', text: '原始首段。' })
    options.onVisible({ kind: 'delta', text: '后续正文。' })
    return { finishReason: 'stop', usage: null }
  })
  f.db.exec("CREATE TRIGGER fail_timing BEFORE UPDATE OF attempt_json ON generation_attempts WHEN json_extract(new.attempt_json,'$.preAnswerMs') IS NOT NULL BEGIN SELECT RAISE(ABORT,'计时写入失败'); END")
  const slot = { runId: '长篇导入', stage: 'global', batchId: 'done' } as const
  const execution = ImportRunRepository.startOrResume(slot.runId, '合成执行器').execution
  const { handle, receipt } = generateSlot(f, slot, execution)
  const tail = '\r\n原始首段。后续正文。'
  const content = snapshotFails ? savedPrefix : savedPrefix + tail
  const result = await receipt
  expect(result.outcome).toMatchObject(snapshotFails
    ? { status: 'incomplete', content, receipt: { failureCode: 'GENERATION_STORAGE_FAILED' } }
    : { status: 'completed', content })
  const view = f.owner.readImportGeneration(slot, handle.runId)!.view
  expect(view.ledger?.blockedCode).toBe(snapshotFails ? 'GENERATION_STORAGE_FAILED' : null)
  expect(view.candidates![0].text).toBe(content)
  if (snapshotFails) {
    expect(view.unsavedTails).toMatchObject([{ text: tail }])
    expect(() => f.owner.suspendForProjectClose()).toThrow('GENERATION_UNSAVED_TAIL_PRESENT')
    f.owner.discardCandidate(handle, view.candidates![0].artifactId)
  } else {
    expect(view.unsavedTails).toEqual([])
  }
  expect(() => f.owner.suspendForProjectClose()).not.toThrow()
})

it('已接受导入正文后快照失败，仍保留可取回的尾部并阻止关闭', async () => {
  const f = fixture(1, async (_request, options) => {
    options.onVisible({ kind: 'delta', text: '已接收的导入正文。' })
    return { finishReason: 'stop', usage: null }
  })
  vi.spyOn(GenerationRunRepository.prototype, 'snapshot').mockImplementation(() => { throw new Error('快照写入失败') })
  const slot = { runId: '长篇导入', stage: 'global', batchId: 'done' } as const
  const execution = ImportRunRepository.startOrResume(slot.runId, '合成执行器').execution
  const { handle, receipt } = generateSlot(f, slot, execution)
  const result = await receipt
  expect(result.outcome.status).toBe('incomplete')
  const candidate = result.run.candidates![0]
  expect(result.run.unsavedTails).toEqual([{ attemptId: candidate.attemptId, artifactId: candidate.artifactId,
    durableRevision: 0, text: '已接收的导入正文。', failureCode: 'GENERATION_STORAGE_FAILED' }])
  expect(() => f.owner.suspendForProjectClose()).toThrow('GENERATION_UNSAVED_TAIL_PRESENT')
  expect(f.owner.discardCandidate(handle, candidate.artifactId).unsavedTails).toEqual([])
  expect(() => f.owner.suspendForProjectClose()).not.toThrow()
})
