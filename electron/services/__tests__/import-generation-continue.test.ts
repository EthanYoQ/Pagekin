import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { IMPORT_RUN_BLUEPRINT_BATCH_SIZE, type ImportRunChapterSnapshot, type ImportRunExecutionLease } from '../../../src/shared/import-run'
import { ImportRunOrchestrator, type ImportRunOrchestratorDependencies } from '../../../src/services/workflows/import-run-orchestrator'
import { shown } from '../../../src/i18n/__tests__/shown-locale'
import { fenceProjectSession } from '../../database'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import { BlueprintRepository } from '../../repositories/blueprint-repository'
import { verifyM04ImportEffectLedger } from '../../migrations/m04-import-effect-ledger'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import { blueprintEffect, blueprintSlot, commitSlot, generateSlot, importGenerationFixture, model, openSlot, rootBudget, runBlueprints, runGlobal, runStyle, stop, type ImportGenerationFixture } from './import-generation-fixture'

vi.mock('../../database', async importOriginal => ({ ...await importOriginal<typeof import('../../database')>(), getProjectDb: vi.fn(), getCurrentProjectPath: vi.fn() }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.restoreAllMocks() })

const RUN = '长篇导入'
const BATCH = IMPORT_RUN_BLUEPRINT_BATCH_SIZE
const TOTAL = BATCH * 2
const hang: GenerationRunServiceDependencies['dispatch'] = (_request, options) => new Promise((_resolve, reject) => {
  options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
})

async function interruptedAtSecondBatch(f: ImportGenerationFixture, dispatch = hang) {
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  f.current.dispatch = dispatch
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot = blueprintSlot(RUN, f.chapters.slice(BATCH))
  const { handle, receipt } = generateSlot(f, slot, execution)
  await vi.waitFor(() => expect(f.db.prepare("SELECT COUNT(*) FROM generation_attempts WHERE json_extract(attempt_json,'$.status')='dispatch-marked'").pluck().get()).toBe(1))
  return { execution, slot, handle, receipt }
}

async function continueAndFinish(f: ImportGenerationFixture, owner = f.owner) {
  f.current.dispatch = stop
  await runBlueprints(f, f.chapters.slice(BATCH), RUN, owner, '继续导入的执行者')
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
  expect(f.db.prepare('SELECT title FROM blueprints WHERE chapter_number=?').pluck().get(TOTAL)).toBe(`推演${TOTAL}`)
  expect(f.spy).toHaveBeenCalledTimes(5)
}

it.each(['关窗口', '杀进程'] as const)('导入请求途中%s后重新打开作品，「继续导入」接着跑完，已提交的批次不重做', async how => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { receipt } = await interruptedAtSecondBatch(f)
  receipt.catch(() => undefined)
  if (how === '关窗口') f.owner.suspendForProjectClose()
  fenceProjectSession(f.db)
  await continueAndFinish(f, f.openOwner('epoch-2'))
}, 60_000)

it('请求途中活动时长用完、根被阻断后，「继续导入」接着跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  const rootActionId = f.db.prepare('SELECT root_action_id FROM generation_roots').pluck().get() as string
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(rootBudget(f, rootActionId).maxActiveElapsedMs - 200, rootActionId)
  f.current.dispatch = hang
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const { receipt } = generateSlot(f, blueprintSlot(RUN, f.chapters.slice(BATCH)), execution)
  expect((await receipt).outcome).toMatchObject({ status: 'incomplete', receipt: { failureCode: 'ROOT_BUDGET_EXHAUSTED' } })
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, execution)
  await continueAndFinish(f)
}, 60_000)

it('两次请求之间活动时长已用完时，「继续导入」接着跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  const rootActionId = f.db.prepare('SELECT root_action_id FROM generation_roots').pluck().get() as string
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(rootBudget(f, rootActionId).maxActiveElapsedMs, rootActionId)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const { receipt } = generateSlot(f, blueprintSlot(RUN, f.chapters.slice(BATCH)), execution, f.owner, rootActionId)
  await expect(receipt).rejects.toThrow('ROOT_BUDGET_EXHAUSTED')
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, execution)
  f.spy.mockClear()
  f.current.dispatch = stop
  await runBlueprints(f, f.chapters.slice(BATCH), RUN, f.owner, '继续导入的执行者')
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
  expect(f.spy).toHaveBeenCalledTimes(1)
}, 60_000)

it('导入中点取消后，「继续导入」接着跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { execution, handle, receipt } = await interruptedAtSecondBatch(f)
  ImportRunRepository.requestCancel(RUN, execution)
  f.owner.cancel(handle)
  expect((await receipt).outcome.status).not.toBe('completed')
  ImportRunRepository.cancelAtBoundary(RUN, execution)
  await continueAndFinish(f)
}, 60_000)

it('导入中点取消后，这一批剩下的开槽和请求都报取消码，不发请求', async () => {
  const f = importGenerationFixture(cleanup, BATCH * 3)
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const opened = openSlot(f, blueprintSlot(RUN, f.chapters.slice(BATCH, BATCH * 2)), execution)
  ImportRunRepository.requestCancel(RUN, execution)
  f.spy.mockClear()

  await expect(f.owner.executeImportGeneration({ execution, handle: opened, ordinal: 0,
    task: { purpose: 'import-blueprints', output: 'structured-data', messages: [{ role: 'user', content: '推演参考小说' }] } })).rejects.toThrow('GENERATION_ACTION_CANCELLED')
  expect(() => openSlot(f, blueprintSlot(RUN, f.chapters.slice(BATCH * 2)), execution)).toThrow('GENERATION_ACTION_CANCELLED')
  expect(f.spy).not.toHaveBeenCalled()
}, 60_000)

it('请求确实还在发出时再点「继续导入」：拒绝，原请求结束后照常提交', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  let release!: () => void
  const { execution, slot, handle, receipt } = await interruptedAtSecondBatch(f, (_request, options) => new Promise(resolve => {
    release = () => { options.onVisible({ kind: 'delta', text: '{"合成":"结果"}' }); resolve({ finishReason: 'stop', usage: null }) }
  }))
  expect(() => ImportRunRepository.startOrResume(RUN, '另一个执行者')).toThrow('IMPORT_RUN_EXECUTOR_BUSY')
  release()
  expect((await receipt).outcome.status).toBe('completed')
  commitSlot(f, slot, execution, blueprintEffect(RUN, f.chapters.slice(BATCH))(handle))
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
}, 60_000)

it('中断那一批的生成记录读不出时只重做这一批，「继续导入」照样跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { receipt } = await interruptedAtSecondBatch(f)
  receipt.catch(() => undefined)
  fenceProjectSession(f.db)
  const owner = f.openOwner('epoch-2')
  f.db.prepare("UPDATE generation_attempts SET usage_receipt_json='{}' WHERE json_extract(attempt_json,'$.status')='unknown'").run()
  await continueAndFinish(f, owner)
}, 60_000)

async function completedSecondBatch(f: ImportGenerationFixture) {
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const { handle, receipt } = generateSlot(f, blueprintSlot(RUN, f.chapters.slice(BATCH)), execution)
  const outcome = (await receipt).outcome
  expect(outcome.status).toBe('completed')
  return { execution, handle, artifactId: outcome.receipt.visibleArtifact.artifactId }
}

it('模型正常结束但输出没通过校验（渲染端丢弃了候选），「继续导入」重新请求这一批并跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { execution, handle, artifactId } = await completedSecondBatch(f)
  f.owner.discardCandidate(handle, artifactId)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, execution)
  await continueAndFinish(f)
}, 60_000)

it('模型正常结束、还没提交时进程退出：「继续导入」复用这次结果，不再发请求', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await completedSecondBatch(f)
  fenceProjectSession(f.db)
  f.current.dispatch = stop
  await runBlueprints(f, f.chapters.slice(BATCH), RUN, f.openOwner('epoch-2'), '继续导入的执行者')
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
  expect(f.spy).toHaveBeenCalledTimes(4)
}, 60_000)

it('模型正常结束、还没提交时进程退出，之后这次输出的正文被改动：「继续导入」不复用它，为这一批重新请求并跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { artifactId } = await completedSecondBatch(f)
  fenceProjectSession(f.db)
  f.db.prepare("UPDATE generation_artifacts SET artifact_json=json_set(artifact_json,'$.text','篡改') WHERE artifact_id=?").run(artifactId)
  await continueAndFinish(f, f.openOwner('epoch-2'))
}, 60_000)

it('同一工作流里两次请求之间额度用完：刚开的这一批仍读得到上下文，请求时报额度用完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  const rootActionId = f.db.prepare('SELECT root_action_id FROM generation_roots').pluck().get() as string
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(rootBudget(f, rootActionId).maxActiveElapsedMs, rootActionId)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot = blueprintSlot(RUN, f.chapters.slice(BATCH))
  const { handle, receipt } = generateSlot(f, slot, execution, f.owner, rootActionId)
  await expect(receipt).rejects.toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(f.owner.readImportGeneration(slot, handle.runId)?.view.handle.runId).toBe(handle.runId)
}, 60_000)

it('最后一次允许的请求已合法结束、还没提交时进程退出：根额度已用完，「继续导入」重放这次结果并提交，不再发请求', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { handle } = await completedSecondBatch(f)
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(rootBudget(f, handle.rootActionId).maxActiveElapsedMs, handle.rootActionId)
  fenceProjectSession(f.db)
  f.current.dispatch = stop
  await runBlueprints(f, f.chapters.slice(BATCH), RUN, f.openOwner('epoch-2'), '继续导入的执行者')
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
  expect(f.spy).toHaveBeenCalledTimes(4)
}, 60_000)

it('重放的结果还不够、这一批要再发请求而根额度已用完：这次报额度用完，再点「继续导入」为这一批重开并跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { handle } = await completedSecondBatch(f)
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(rootBudget(f, handle.rootActionId).maxActiveElapsedMs, handle.rootActionId)
  fenceProjectSession(f.db)
  const owner = f.openOwner('epoch-2')
  const execution = ImportRunRepository.startOrResume(RUN, '继续导入的执行者').execution
  const slot = blueprintSlot(RUN, f.chapters.slice(BATCH))
  const task = { purpose: 'import-blueprints', output: 'structured-data' as const, messages: [{ role: 'user' as const, content: '推演参考小说' }] }
  const replayed = openSlot(f, slot, execution, owner)
  expect(replayed.runId).toBe(handle.runId)
  expect((await owner.executeImportGeneration({ execution, handle: replayed, ordinal: 0, task })).outcome.status).toBe('completed')
  await expect(owner.executeImportGeneration({ execution, handle: replayed, ordinal: 1, task })).rejects.toThrow('ROOT_BUDGET_EXHAUSTED')
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, execution)
  await continueAndFinish(f, owner)
}, 60_000)

const blank: GenerationRunServiceDependencies['dispatch'] = async () => ({ finishReason: 'stop', usage: null })
const blueprintTask = { purpose: 'import-blueprints', output: 'structured-data' as const, messages: [{ role: 'user' as const, content: '推演参考小说' }] }

async function secondBatchAttempts(f: ImportGenerationFixture, dispatches: GenerationRunServiceDependencies['dispatch'][]) {
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot = blueprintSlot(RUN, f.chapters.slice(BATCH))
  const handle = openSlot(f, slot, execution)
  for (const [ordinal, dispatch] of dispatches.entries()) {
    f.current.dispatch = dispatch
    expect((await f.owner.executeImportGeneration({ execution, handle, ordinal, task: blueprintTask })).outcome.status).toBe('completed')
  }
  return { execution, slot, handle }
}

it('一批的首次回复是空白、拆成两半后都合法：这一批照常提交', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { execution, slot, handle } = await secondBatchAttempts(f, [blank, stop, stop])
  commitSlot(f, slot, execution, blueprintEffect(RUN, f.chapters.slice(BATCH))(handle))
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
}, 60_000)

it('空白回复后拆出的前一半已合法结束、进程退出：「继续导入」重放已有结果，只补发后一半的请求', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const { slot } = await secondBatchAttempts(f, [blank, stop])
  fenceProjectSession(f.db)
  const owner = f.openOwner('epoch-2')
  f.spy.mockClear()
  f.current.dispatch = stop
  const execution = ImportRunRepository.startOrResume(RUN, '继续导入的执行者').execution
  let handle = openSlot(f, slot, execution, owner)
  for (const ordinal of [0, 1, 2]) handle = (await owner.executeImportGeneration({ execution, handle, ordinal, task: blueprintTask })).run.handle
  commitSlot(f, slot, execution, blueprintEffect(RUN, f.chapters.slice(BATCH))(handle), owner)
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
  expect(f.spy).toHaveBeenCalledTimes(1)
}, 60_000)

it('这一批只收到空白回复就中断了：「继续导入」不复用这次运行，为这一批重新请求并跑完', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await secondBatchAttempts(f, [blank])
  fenceProjectSession(f.db)
  f.spy.mockClear()
  f.current.dispatch = stop
  await runBlueprints(f, f.chapters.slice(BATCH), RUN, f.openOwner('epoch-2'), '继续导入的执行者')
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
  expect(f.spy).toHaveBeenCalledTimes(1)
}, 60_000)

const EFFECT_TABLES = ['blueprints', 'import_run_receipts', 'import_effect_ledger', 'blueprint_commit_operations', 'blueprint_character_sync_operations', 'import_run_chapters']
const effects = (f: ImportGenerationFixture) => Object.fromEntries(EFFECT_TABLES.map(table => [table, f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
const blueprintChapters = (f: ImportGenerationFixture) => f.db.prepare('SELECT chapter_number FROM blueprints ORDER BY chapter_number').pluck().all()

async function clearedWhileSecondBatchInFlight(f: ImportGenerationFixture) {
  let land!: () => void
  const old = await interruptedAtSecondBatch(f, (_request, options) => new Promise(resolve => {
    land = () => { options.onVisible({ kind: 'delta', text: '{"合成":"结果"}' }); resolve({ finishReason: 'stop', usage: null }) }
  }))
  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  BlueprintRepository.clearAll()
  expect(blueprintChapters(f)).toEqual([])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
  const late = old.receipt.then(() => undefined, () => undefined)
  return { ...old, land: () => { land(); return late } }
}

async function continueAfterClear(f: ImportGenerationFixture) {
  f.current.dispatch = stop
  const execution = ImportRunRepository.startOrResume(RUN, '继续导入的执行者').execution
  const kept = blueprintSlot(RUN, f.chapters.slice(0, BATCH))
  ImportRunRepository.commitEffectReceipt(RUN, 'blueprints', kept.batchId, execution, Date.now(), f.owner.assertImportGenerationSources)
  const slot = blueprintSlot(RUN, f.chapters.slice(BATCH))
  const { handle, receipt } = generateSlot(f, slot, execution)
  expect((await receipt).outcome.status).toBe('completed')
  commitSlot(f, slot, execution, blueprintEffect(RUN, f.chapters.slice(BATCH))(handle))
  expect(blueprintChapters(f)).toEqual(f.chapters.map(chapter => chapter.number))
  return { execution, handle }
}

it('#1008 旧批次请求还在途时清空全部蓝图：「继续导入」照样导完全部章节，旧请求晚到的结果不写入', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const old = await clearedWhileSecondBatchInFlight(f)

  const resumed = await continueAfterClear(f)
  const before = effects(f)
  await old.land()

  const oldEffect = blueprintEffect(RUN, f.chapters.slice(BATCH))(old.handle)
  expect(() => commitSlot(f, old.slot, old.execution, oldEffect)).toThrow('IMPORT_RUN_EXECUTION_STALE')
  expect(() => commitSlot(f, old.slot, resumed.execution, oldEffect)).toThrow('IMPORT_RUN_RECEIPT_CONFLICT')
  expect(effects(f)).toEqual(before)
}, 60_000)

it('#1008 清空后旧请求先结束、再点「继续导入」：晚到的结果不写入，新导入不和旧批次共用预算', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const old = await clearedWhileSecondBatchInFlight(f)
  await old.land()
  const before = effects(f)

  const oldEffect = { runId: RUN, stage: 'blueprints' as const, batchId: old.slot.batchId, ...blueprintEffect(RUN, f.chapters.slice(BATCH))(old.handle) }
  const prepareOld = (execution: typeof old.execution) => () => ImportRunRepository.prepareEffectReceipt(oldEffect, execution, Date.now(), f.owner.assertImportGenerationSources)
  expect(prepareOld(old.execution)).toThrow('IMPORT_RUN_EXECUTION_STALE')
  expect(prepareOld(ImportRunRepository.startOrResume(RUN, '继续导入的执行者').execution)).toThrow('GENERATION_IMPORT_EFFECT_STALE')
  expect(effects(f)).toEqual(before)
  const resumed = await continueAfterClear(f)

  expect(resumed.handle.rootActionId).not.toBe(old.handle.rootActionId)
}, 60_000)

it('#1008 清空后指名沿用旧根：拒绝，不在已退役的根下开新运行', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const old = await clearedWhileSecondBatchInFlight(f)
  const execution = ImportRunRepository.startOrResume(RUN, '继续导入的执行者').execution
  const runs = f.db.prepare('SELECT COUNT(*) FROM generation_runs').pluck().get()

  expect(() => openSlot(f, old.slot, execution, f.owner, old.handle.rootActionId)).toThrow('GENERATION_IMPORT_ROOT_CHANGED')
  expect(f.db.prepare('SELECT COUNT(*) FROM generation_runs').pluck().get()).toBe(runs)
  await old.land()
}, 60_000)

const SOURCE_CHANGES = [
  ['角色名单（project_core.characters_arch）', (f: ImportGenerationFixture) => {
    const before = f.db.prepare("SELECT characters_arch FROM project_core WHERE id='main'").pluck().get() as string | null
    f.db.prepare("UPDATE project_core SET characters_arch=? WHERE id='main'").run('已批准导入角色：林岚（主角）')
    return () => { f.db.prepare("UPDATE project_core SET characters_arch=? WHERE id='main'").run(before) }
  }],
  ['作品设定（project_core.global_guidance）', (f: ImportGenerationFixture) => {
    const before = f.db.prepare("SELECT global_guidance FROM project_core WHERE id='main'").pluck().get() as string | null
    f.db.prepare("UPDATE project_core SET global_guidance=? WHERE id='main'").run('更克制、偏悬疑叙事')
    return () => { f.db.prepare("UPDATE project_core SET global_guidance=? WHERE id='main'").run(before) }
  }],
  ['模型参数（temperature）', () => {
    const before = model.temperature
    model.temperature = 0.25
    const restore = () => { model.temperature = before }
    cleanup.push(restore)
    return restore
  }],
] as const

it.each(SOURCE_CHANGES)('#1135 未提交批次完成期间%s改变：旧输出拒绝写入，「继续导入」只重跑这一批并提交，且回退来源后旧句柄仍不可提交', async (label, mutateSource) => {
  const f = importGenerationFixture(cleanup, TOTAL)
  const secondBatch = f.chapters.slice(BATCH)
  const slot = blueprintSlot(RUN, secondBatch)
  const { execution, handle: oldHandle } = await completedSecondBatch(f)

  const revert = mutateSource(f)
  const prepareOld = (lease: typeof execution) => () => ImportRunRepository.prepareEffectReceipt(
    { runId: RUN, stage: 'blueprints', batchId: slot.batchId, ...blueprintEffect(RUN, secondBatch)(oldHandle) },
    lease, Date.now(), f.owner.assertImportGenerationSources,
  )
  expect(prepareOld(execution)).toThrow(label.startsWith('模型') ? 'GENERATION_IMPORT_EFFECT_MODEL_CHANGED' : 'GENERATION_IMPORT_EFFECT_SOURCE_CHANGED')
  expect(ImportRunRepository.getEffectReceipt(RUN, 'blueprints', slot.batchId)).toBeNull()
  expect(blueprintChapters(f)).toEqual([1, 2, 3])
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'GENERATION_IMPORT_EFFECT_SOURCE_CHANGED' }, execution)

  f.spy.mockClear()
  f.current.dispatch = stop
  const resumedExecution = ImportRunRepository.startOrResume(RUN, '继续导入的执行者').execution
  expect(f.owner.readImportGeneration(slot)).toBeNull()
  const newHandle = openSlot(f, slot, resumedExecution)
  expect(newHandle.runId).not.toBe(oldHandle.runId)

  revert()
  expect(prepareOld(resumedExecution)).toThrow('GENERATION_IMPORT_EFFECT_STALE')
  expect(ImportRunRepository.getEffectReceipt(RUN, 'blueprints', slot.batchId)).toBeNull()

  mutateSource(f)
  expect((await f.owner.executeImportGeneration({ execution: resumedExecution, handle: newHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, slot, resumedExecution, blueprintEffect(RUN, secondBatch)(newHandle))
  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(blueprintChapters(f)).toEqual(f.chapters.map(chapter => chapter.number))
  expect(f.db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get()).toBe(TOTAL)
}, 60_000)

it.each(SOURCE_CHANGES)('#1135 0 次请求的未提交批次在%s改变后，「继续导入」重开新运行只跑这一批且旧句柄不可再用', async (_label, mutateSource) => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, BATCH))
  const secondBatch = f.chapters.slice(BATCH)
  const slot = blueprintSlot(RUN, secondBatch)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const oldHandle = openSlot(f, slot, execution)

  mutateSource(f)
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'GENERATION_IMPORT_EFFECT_SOURCE_CHANGED' }, execution)

  f.spy.mockClear()
  f.current.dispatch = stop
  const resumedExecution = ImportRunRepository.startOrResume(RUN, '继续导入的执行者').execution
  expect(f.owner.readImportGeneration(slot)).toBeNull()
  const newHandle = openSlot(f, slot, resumedExecution)
  expect(newHandle.runId).not.toBe(oldHandle.runId)

  await expect(f.owner.executeImportGeneration({ execution: resumedExecution, handle: oldHandle, ordinal: 0, task: blueprintTask }))
    .rejects.toThrow('GENERATION_IMPORT_EFFECT_STALE')

  expect((await f.owner.executeImportGeneration({ execution: resumedExecution, handle: newHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, slot, resumedExecution, blueprintEffect(RUN, secondBatch)(newHandle))
  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(blueprintChapters(f)).toEqual(f.chapters.map(chapter => chapter.number))
}, 60_000)

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right, 'en-US'))
      .map(([key, entry]) => [key, canonicalizeJson(entry)]),
  )
}

function seedLegacyFiveChapterReceipt(
  f: ImportGenerationFixture,
  batch: readonly (typeof f.chapters)[number][],
  handle: ReturnType<typeof openSlot>,
  state: 'prepared' | 'committed',
) {
  const slot = blueprintSlot(RUN, batch)
  const effect = blueprintEffect(RUN, batch)(handle)
  const payloadJson = JSON.stringify(canonicalizeJson(effect.payload))
  const actualPayloadHash = createHash('sha256').update(payloadJson, 'utf8').digest('hex')
  let effectReceiptJson: string | null = null
  if (state === 'committed') {
    const committed = BlueprintRepository.commitRange(
      effect.payload as unknown as Parameters<typeof BlueprintRepository.commitRange>[0],
      undefined,
      undefined,
      'fill-empty',
    )
    effectReceiptJson = JSON.stringify(committed)
  }
  f.db.prepare(`
    INSERT INTO import_run_receipts (
      run_id, schema_version, effect_namespace, effect_key, stage, batch_id, kind, state, payload_json, payload_hash, effect_receipt_json
    ) VALUES (?, 1, ?, ?, 'blueprints', ?, 'chapter-blueprint-range', ?, ?, ?, ?)
  `).run(
    RUN,
    `import:reference:${RUN}`,
    effect.effectKey,
    slot.batchId,
    state,
    payloadJson,
    actualPayloadHash,
    effectReceiptJson,
  )
  f.db.prepare(`
    INSERT INTO import_effect_ledger (
      run_id, stage, batch_id, effect_namespace, effect_key, state, evidence_kind, diagnostic_code
    ) VALUES (?, 'blueprints', ?, ?, ?, ?, 'receipt', ?)
  `).run(
    RUN,
    slot.batchId,
    `import:reference:${RUN}`,
    effect.effectKey,
    state === 'committed' ? 'complete' : 'partial',
    state === 'committed' ? '' : 'EFFECT_PREPARED_NOT_COMMITTED',
  )
  return slot
}

it('5 章→3 章升级兼容 ①：历史已 committed 的 5 章蓝图收据原样重放，剩余章节按 3 章新批次续跑完成', async () => {
  const f = importGenerationFixture(cleanup, 8)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const legacyBatch = f.chapters.slice(0, 5)
  const { handle, receipt } = generateSlot(f, blueprintSlot(RUN, legacyBatch), execution)
  expect((await receipt).outcome.status).toBe('completed')
  const legacySlot = seedLegacyFiveChapterReceipt(f, legacyBatch, handle, 'committed')

  fenceProjectSession(f.db)
  const owner = f.openOwner('epoch-upgrade-1')
  f.spy.mockClear()
  const resumed = ImportRunRepository.startOrResume(RUN, '升级后继续', Date.now(), undefined, (h, s) => owner.assertImportGenerationSources(h, s, true)).execution
  const replayed = ImportRunRepository.commitEffectReceipt(RUN, 'blueprints', legacySlot.batchId, resumed, Date.now(), (h, s) => owner.assertImportGenerationSources(h, s, true))
  expect(replayed.receipt.state).toBe('committed')

  const remaining = f.chapters.slice(5)
  const nextSlot = blueprintSlot(RUN, remaining)
  const nextGen = generateSlot(f, nextSlot, resumed, owner)
  expect((await nextGen.receipt).outcome.status).toBe('completed')
  commitSlot(f, nextSlot, resumed, blueprintEffect(RUN, remaining)(nextGen.handle), owner)
  ImportRunRepository.advanceStage(RUN, 'blueprints', 'refresh', resumed)

  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(blueprintChapters(f)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('5 章→3 章升级兼容 ②：历史有效 prepared 的 5 章蓝图收据在升级后直接重放提交不重调模型，剩余章节按 3 章切批', async () => {
  const f = importGenerationFixture(cleanup, 8)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const legacyBatch = f.chapters.slice(0, 5)
  const { handle, receipt } = generateSlot(f, blueprintSlot(RUN, legacyBatch), execution)
  expect((await receipt).outcome.status).toBe('completed')
  const legacySlot = seedLegacyFiveChapterReceipt(f, legacyBatch, handle, 'prepared')

  fenceProjectSession(f.db)
  const owner = f.openOwner('epoch-upgrade-2')
  f.spy.mockClear()
  const started = ImportRunRepository.startOrResume(RUN, '升级后继续', Date.now(), undefined, (h, s) => owner.assertImportGenerationSources(h, s, true))
  expect(started.run.preparedBlueprintBatches).toEqual([legacySlot.batchId])

  const committed = ImportRunRepository.commitEffectReceipt(RUN, 'blueprints', legacySlot.batchId, started.execution, Date.now(), (h, s) => owner.assertImportGenerationSources(h, s, true))
  expect(committed.receipt.state).toBe('committed')
  expect(f.spy).not.toHaveBeenCalled()

  const remaining = f.chapters.slice(5)
  const nextSlot = blueprintSlot(RUN, remaining)
  const nextGen = generateSlot(f, nextSlot, started.execution, owner)
  expect((await nextGen.receipt).outcome.status).toBe('completed')
  commitSlot(f, nextSlot, started.execution, blueprintEffect(RUN, remaining)(nextGen.handle), owner)
  ImportRunRepository.advanceStage(RUN, 'blueprints', 'refresh', started.execution)

  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(blueprintChapters(f)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it.each([
  ['未 prepared 的 5 章旧槽位', false],
  ['因设定变更失效被丢弃 prepared 收据的 5 章旧槽位', true],
] as const)('5 章→3 章升级兼容 ③：%s在 startOrResume 时自动退役，按 3 章重切续跑不报 GENERATION_IMPORT_PREVIOUS_EFFECT_REQUIRED', async (_label, wasPrepared) => {
  const f = importGenerationFixture(cleanup, 5)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const legacyBatch = f.chapters.slice(0, 5)
  const { handle: legacyHandle, receipt } = generateSlot(f, blueprintSlot(RUN, legacyBatch), execution)
  expect((await receipt).outcome.status).toBe('completed')
  if (wasPrepared) {
    seedLegacyFiveChapterReceipt(f, legacyBatch, legacyHandle, 'prepared')
    f.db.prepare("UPDATE project_core SET global_guidance='升级后作者改过设定' WHERE id='main'").run()
  }

  fenceProjectSession(f.db)
  const owner = f.openOwner('epoch-upgrade-3')
  f.spy.mockClear()
  const started = ImportRunRepository.startOrResume(RUN, '升级后继续', Date.now(), undefined, (h, s) => owner.assertImportGenerationSources(h, s, true))
  expect(started.run.preparedBlueprintBatches).toBeUndefined()
  expect(
    f.db.prepare(`SELECT json_extract(binding_json,'$."$importRetirement"') FROM generation_runs WHERE run_id=?`).pluck().get(legacyHandle.runId),
  ).toBe('legacy-batch-resized')

  for (const batch of [f.chapters.slice(0, 3), f.chapters.slice(3, 5)]) {
    const slot = blueprintSlot(RUN, batch)
    const gen = generateSlot(f, slot, started.execution, owner)
    expect((await gen.receipt).outcome.status).toBe('completed')
    commitSlot(f, slot, started.execution, blueprintEffect(RUN, batch)(gen.handle), owner)
  }
  ImportRunRepository.advanceStage(RUN, 'blueprints', 'refresh', started.execution)

  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(blueprintChapters(f)).toEqual([1, 2, 3, 4, 5])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

const lengthTruncated: GenerationRunServiceDependencies['dispatch'] = async (_request, options) => {
  options.onVisible({ kind: 'delta', text: '{"blueprints":[' })
  return { finishReason: 'length', usage: null }
}

it('#1622 多章蓝图批次遇 length 截断时，合规退役该多章槽位并保留同根预算与模型，按更小批次拆批续跑全部落库且不触发重复计费', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, execution)
  const first = await f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 0, task: blueprintTask })
  expect(first.outcome.finishReason).toBe('length')

  await expect(f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 1, task: blueprintTask }))
    .rejects.toThrow('GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE')
  expect(() => openSlot(f, blueprintSlot(RUN, f.chapters.slice(0, 1)), execution))
    .toThrow('GENERATION_IMPORT_PREVIOUS_EFFECT_REQUIRED')

  expect(f.owner.splitImportBlueprintSlot({ handle: handle123, execution })).toEqual({ retired: true, splitAt: 1 })
  expect(
    f.db.prepare(`SELECT json_extract(binding_json,'$."$importRetirement"') FROM generation_runs WHERE run_id=?`).pluck().get(handle123.runId),
  ).toBe('blueprint-batch-split')
  await expect(f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 1, task: blueprintTask }))
    .rejects.toThrow('GENERATION_IMPORT_EFFECT_STALE')
  expect(() => ImportRunRepository.prepareEffectReceipt(
    { runId: RUN, stage: 'blueprints', batchId: slot123.batchId, ...blueprintEffect(RUN, f.chapters)(handle123) },
    execution, Date.now(), f.owner.assertImportGenerationSources,
  )).toThrow('GENERATION_IMPORT_EFFECT_STALE')

  f.current.dispatch = stop
  const slot1 = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const handle1 = openSlot(f, slot1, execution, f.owner, handle123.rootActionId)
  expect(handle1.rootActionId).toBe(handle123.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle1, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, slot1, execution, blueprintEffect(RUN, f.chapters.slice(0, 1))(handle1))

  const slot23 = blueprintSlot(RUN, f.chapters.slice(1, 3))
  f.current.dispatch = lengthTruncated
  const handle23 = openSlot(f, slot23, execution, f.owner, handle123.rootActionId)
  expect(handle23.rootActionId).toBe(handle123.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle23, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(f.owner.splitImportBlueprintSlot({ handle: handle23, execution })).toEqual({ retired: true, splitAt: 1 })

  fenceProjectSession(f.db)
  const resumedOwner = f.openOwner('epoch-split-resume')
  f.spy.mockClear()
  f.current.dispatch = stop
  const resumedExecution = ImportRunRepository.startOrResume(RUN, '续跑执行器').execution
  for (const single of [f.chapters.slice(1, 2), f.chapters.slice(2, 3)]) {
    const slot = blueprintSlot(RUN, single)
    const handle = openSlot(f, slot, resumedExecution, resumedOwner)
    expect(handle.rootActionId).toBe(handle123.rootActionId)
    expect((await resumedOwner.executeImportGeneration({ execution: resumedExecution, handle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
    commitSlot(f, slot, resumedExecution, blueprintEffect(RUN, single)(handle), resumedOwner)
  }

  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(blueprintChapters(f)).toEqual([1, 2, 3])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 splitImportBlueprintSlot 严格校验前置条件：单章、非蓝图阶段、未截断或有失败码均拒绝；清空蓝图仍切断旧根', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  const globalHandle = await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution

  expect(() => f.owner.splitImportBlueprintSlot({ handle: globalHandle, execution })).toThrow('GENERATION_IMPORT_STAGE_INVALID')

  const singleSlot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  f.current.dispatch = lengthTruncated
  const singleHandle = openSlot(f, singleSlot, execution)
  await f.owner.executeImportGeneration({ execution, handle: singleHandle, ordinal: 0, task: blueprintTask })
  expect(() => f.owner.splitImportBlueprintSlot({ handle: singleHandle, execution })).toThrow('GENERATION_IMPORT_SPLIT_NOT_ALLOWED')

  f.current.dispatch = stop
  const singleRetry = openSlot(f, singleSlot, execution, f.owner, singleHandle.rootActionId)
  expect(singleRetry.runId).not.toBe(singleHandle.runId)
  expect(singleRetry.rootActionId).toBe(singleHandle.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution, handle: singleRetry, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, singleSlot, execution, blueprintEffect(RUN, f.chapters.slice(0, 1))(singleRetry))

  const multiSlot = blueprintSlot(RUN, f.chapters.slice(1, 3))
  const unattemptedHandle = openSlot(f, multiSlot, execution, f.owner, singleHandle.rootActionId)
  expect(() => f.owner.splitImportBlueprintSlot({ handle: unattemptedHandle, execution })).toThrow('GENERATION_IMPORT_SPLIT_NOT_ALLOWED')

  f.current.dispatch = stop
  await f.owner.executeImportGeneration({ execution, handle: unattemptedHandle, ordinal: 0, task: blueprintTask })
  expect(() => f.owner.splitImportBlueprintSlot({ handle: unattemptedHandle, execution })).toThrow('GENERATION_IMPORT_SPLIT_NOT_ALLOWED')

  const rootActionId = singleHandle.rootActionId
  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  BlueprintRepository.clearAll()
  const afterClearExecution = ImportRunRepository.startOrResume(RUN, '清空后续跑').execution
  const freshSlot = blueprintSlot(RUN, f.chapters)
  f.current.dispatch = lengthTruncated
  const freshHandle = openSlot(f, freshSlot, afterClearExecution)
  expect(freshHandle.rootActionId).not.toBe(rootActionId)
  await f.owner.executeImportGeneration({ execution: afterClearExecution, handle: freshHandle, ordinal: 0, task: blueprintTask })
  expect(f.owner.splitImportBlueprintSlot({ handle: freshHandle, execution: afterClearExecution })).toEqual({ retired: true, splitAt: 1 })

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  BlueprintRepository.clearAll()
  const postSplitClearExecution = ImportRunRepository.startOrResume(RUN, '拆后清空续跑').execution
  const postClearHandle = openSlot(f, freshSlot, postSplitClearExecution)
  expect(postClearHandle.rootActionId).not.toBe(freshHandle.rootActionId)
}, 60_000)

it('#1622 单章遇 length 截断后在同槽位开新 retryOf 运行完成紧凑重试，提交前崩溃重开直接重放零重复计费', async () => {
  const f = importGenerationFixture(cleanup, 1)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const firstHandle = openSlot(f, slot, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: firstHandle, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(f.owner.readImportGeneration(slot)).toBeNull()

  f.current.dispatch = stop
  const retryHandle = openSlot(f, slot, execution, f.owner, firstHandle.rootActionId)
  expect(retryHandle.runId).not.toBe(firstHandle.runId)
  expect(retryHandle.rootActionId).toBe(firstHandle.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution, handle: retryHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')

  fenceProjectSession(f.db)
  const reopenedOwner = f.openOwner('epoch-single-compact-resume')
  f.spy.mockClear()
  const resumedExecution = ImportRunRepository.startOrResume(RUN, '续跑执行器').execution
  const recovered = reopenedOwner.readImportGeneration(slot)
  expect(recovered?.view.handle.runId).toBe(retryHandle.runId)
  const replayed = await reopenedOwner.executeImportGeneration({ execution: resumedExecution, handle: recovered!.view.handle, ordinal: 0, task: blueprintTask })
  expect(replayed.outcome.status).toBe('completed')
  commitSlot(f, slot, resumedExecution, blueprintEffect(RUN, f.chapters)(recovered!.view.handle), reopenedOwner)

  expect(f.spy).not.toHaveBeenCalled()
  expect(blueprintChapters(f)).toEqual([1])
}, 60_000)

function createRealBlueprintOrchestrator(
  f: ImportGenerationFixture,
  owner: ReturnType<ImportGenerationFixture['openOwner']>,
  onInferBatch: (
    chapters: ImportRunChapterSnapshot[],
    batchId: string,
    execution: ImportRunExecutionLease,
    commit: (payload: unknown) => Promise<unknown>,
  ) => Promise<void>,
): ImportRunOrchestrator {
  let latestExecution: ImportRunExecutionLease = { owner: '', epoch: 0, expiresAt: 0 }
  const deps: ImportRunOrchestratorDependencies = {
    interfaceLocale: shown('zh-CN'),
    getRun: async runId => ImportRunRepository.get(runId),
    startOrResume: async (runId, execOwner) => {
      const started = ImportRunRepository.startOrResume(runId, execOwner, Date.now(), undefined, owner.assertImportGenerationSources)
      latestExecution = started.execution
      return started
    },
    renewExecution: async (runId, execution) => {
      const renewed = ImportRunRepository.renewExecution(runId, execution)
      latestExecution = renewed
      return renewed
    },
    getEffectReceipt: async (runId, stage, batchId) => ImportRunRepository.getEffectReceipt(runId, stage, batchId),
    prepareEffectReceipt: async (request, execution) => ImportRunRepository.prepareEffectReceipt(request, execution, Date.now(), owner.assertImportGenerationSources),
    commitEffectReceipt: async (runId, stage, batchId, execution) => ImportRunRepository.commitEffectReceipt(runId, stage, batchId, execution, Date.now(), owner.assertImportGenerationSources),
    replayCommittedEffect: async () => undefined,
    listChapters: async (runId, after, limit) => ImportRunRepository.listChapterBatch(runId, { afterChapterNumber: after, limit }),
    importReference: async () => undefined,
    inferGlobal: async () => undefined,
    analyzeStyle: async () => undefined,
    inferBlueprints: async (chapters, batchId, _run, commit) => onInferBatch(chapters, batchId, latestExecution, commit),
    listBlueprintChapterNumbers: async () => new Set<number>(blueprintChapters(f) as number[]),
    isAuthorDraftReplaced: async () => false,
    refresh: async () => undefined,
    completeBatch: async (runId, stage, batchId, execution) => ImportRunRepository.completeBatch(runId, stage, batchId, execution),
    advanceStage: async (runId, completedStage, nextStage, execution) => ImportRunRepository.advanceStage(runId, completedStage, nextStage, execution),
    fail: async (runId, stage, failure, execution) => ImportRunRepository.fail(runId, stage, failure, execution),
    cancelAtBoundary: async (runId, execution) => ImportRunRepository.cancelAtBoundary(runId, execution),
    complete: async (runId, execution) => ImportRunRepository.complete(runId, execution),
  }
  return new ImportRunOrchestrator(deps)
}

it('#1622 退役多章槽位后在子批开启前及子批开启未落盘前崩溃续跑，经编排器重建拆批边界绝不重派父批也不报 PREVIOUS_EFFECT_REQUIRED', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await runGlobal(f)
  await runStyle(f)

  const initialExecution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters.slice(0, 3))
  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, initialExecution)
  expect((await f.owner.executeImportGeneration({ execution: initialExecution, handle: handle123, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(f.owner.splitImportBlueprintSlot({ handle: handle123, execution: initialExecution })).toEqual({ retired: true, splitAt: 1 })
  expect(() => openSlot(f, slot123, initialExecution)).toThrow('GENERATION_IMPORT_SLOT_SPLIT')
  expect(f.owner.readImportGeneration(slot123)).toBeNull()

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  fenceProjectSession(f.db)
  const ownerAfterSplitCrash = f.openOwner('epoch-after-split-crash')
  f.spy.mockClear()
  f.current.dispatch = stop
  const batchesRun1: number[][] = []
  let child1HandleId = ''
  const orchestrator1 = createRealBlueprintOrchestrator(f, ownerAfterSplitCrash, async (chapters, batchId, execution) => {
    batchesRun1.push(chapters.map(chapter => chapter.number))
    const slot = { runId: RUN, stage: 'blueprints' as const, batchId }
    const handle = openSlot(f, slot, execution, ownerAfterSplitCrash)
    child1HandleId = handle.runId
    const res = await ownerAfterSplitCrash.executeImportGeneration({ execution, handle, ordinal: 0, task: blueprintTask })
    expect(res.outcome.status).toBe('completed')
    throw new Error('SIMULATED_CRASH_BEFORE_CHILD1_RECEIPT')
  })
  await expect(orchestrator1.executeStage(
    RUN,
    'blueprints',
    '拆后首次续跑',
    { cancelled: false },
    { log: () => undefined, setProgress: () => undefined, appendText: () => undefined },
  )).rejects.toThrow('SIMULATED_CRASH_BEFORE_CHILD1_RECEIPT')
  expect(batchesRun1).toEqual([[1]])
  expect(f.spy).toHaveBeenCalledTimes(1)

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  fenceProjectSession(f.db)
  const ownerAfterChildOpenCrash = f.openOwner('epoch-after-child1-open-crash')
  f.spy.mockClear()
  const batchesRun2: number[][] = []
  const orchestrator2 = createRealBlueprintOrchestrator(f, ownerAfterChildOpenCrash, async (chapters, batchId, execution, commit) => {
    batchesRun2.push(chapters.map(chapter => chapter.number))
    const slot = { runId: RUN, stage: 'blueprints' as const, batchId }
    const existing = ownerAfterChildOpenCrash.readImportGeneration(slot)
    const handle = existing ? existing.view.handle : openSlot(f, slot, execution, ownerAfterChildOpenCrash)
    if (chapters.length === 1 && chapters[0]!.number === 1) {
      expect(handle.runId).toBe(child1HandleId)
    }
    const res = await ownerAfterChildOpenCrash.executeImportGeneration({ execution, handle, ordinal: 0, task: blueprintTask })
    expect(res.outcome.status).toBe('completed')
    await commit(blueprintEffect(RUN, chapters)(handle).payload)
  })
  await orchestrator2.executeStage(
    RUN,
    'blueprints',
    '子批未落盘崩溃续跑',
    { cancelled: false },
    { log: () => undefined, setProgress: () => undefined, appendText: () => undefined },
  )

  expect(batchesRun2).toEqual([[1], [2, 3], [4, 5, 6]])
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(blueprintChapters(f)).toEqual([1, 2, 3, 4, 5, 6])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 多章槽位已有历史失败运行再 retryOf 遇 length 截断时，split 原子退役整条重试链且子槽位正常准入完成', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = async () => ({ finishReason: 'error', usage: null })
  const firstRun = openSlot(f, slot123, execution)
  const firstAttempt = await f.owner.executeImportGeneration({ execution, handle: firstRun, ordinal: 0, task: blueprintTask })
  expect(firstAttempt.outcome.finishReason).toBe('error')

  f.current.dispatch = lengthTruncated
  const retryRun = openSlot(f, slot123, execution, f.owner, firstRun.rootActionId)
  expect(retryRun.runId).not.toBe(firstRun.runId)
  const secondAttempt = await f.owner.executeImportGeneration({ execution, handle: retryRun, ordinal: 0, task: blueprintTask })
  expect(secondAttempt.outcome.finishReason).toBe('length')

  expect(f.owner.splitImportBlueprintSlot({ handle: retryRun, execution })).toEqual({ retired: true, splitAt: 1 })
  expect(
    f.db.prepare(`SELECT json_extract(binding_json,'$."$importRetirement"') FROM generation_runs WHERE run_id=?`).pluck().get(firstRun.runId),
  ).toBe('blueprint-batch-split')
  expect(
    f.db.prepare(`SELECT json_extract(binding_json,'$."$importRetirement"') FROM generation_runs WHERE run_id=?`).pluck().get(retryRun.runId),
  ).toBe('blueprint-batch-split')

  f.current.dispatch = stop
  for (const sub of [f.chapters.slice(0, 1), f.chapters.slice(1, 3)]) {
    const subSlot = blueprintSlot(RUN, sub)
    const subHandle = openSlot(f, subSlot, execution, f.owner, retryRun.rootActionId)
    expect(subHandle.rootActionId).toBe(retryRun.rootActionId)
    expect((await f.owner.executeImportGeneration({ execution, handle: subHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
    commitSlot(f, subSlot, execution, blueprintEffect(RUN, sub)(subHandle))
  }
  expect(blueprintChapters(f)).toEqual([1, 2, 3])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 多章拆批谱系下根预算已耗尽时，禁止另开新根绕过预算上限', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')

  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)
  expect(() => f.owner.splitImportBlueprintSlot({ handle: handle123, execution })).toThrow('ROOT_BUDGET_EXHAUSTED')

  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=0 WHERE root_action_id=?').run(handle123.rootActionId)
  expect(f.owner.splitImportBlueprintSlot({ handle: handle123, execution })).toEqual({ retired: true, splitAt: 1 })

  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)
  const child1 = blueprintSlot(RUN, f.chapters.slice(0, 1))
  expect(() => openSlot(f, child1, execution)).toThrow('ROOT_BUDGET_EXHAUSTED')

  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=0 WHERE root_action_id=?').run(handle123.rootActionId)
  const usedRequests = f.db.prepare('SELECT COUNT(*) FROM generation_attempts WHERE root_action_id=?').pluck().get(handle123.rootActionId) as number
  f.db.prepare("UPDATE generation_roots SET budget_json=json_set(budget_json,'$.maxPhysicalRequests',?) WHERE root_action_id=?").run(usedRequests, handle123.rootActionId)
  expect(() => openSlot(f, child1, execution)).toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(f.db.prepare('SELECT COUNT(*) FROM generation_roots').pluck().get()).toBe(1)
}, 60_000)

it('#1622 单章槽位开启 compact-single 替代运行后在首条请求落盘前崩溃重开，恢复读取仍保留 compact-single 模式且拒绝非法模式', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const multiSlot = blueprintSlot(RUN, f.chapters)
  const singleSlot = blueprintSlot(RUN, f.chapters.slice(0, 1))

  expect(() => f.owner.begin({
    operation: 'import-blueprints',
    uiActionNonce: 'compact-before-first',
    modelId: model.id,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    promptKeys: ['infer_single_chapter_blueprint'],
    skillStages: ['planning'],
    output: 'structured-data',
    importSlot: singleSlot,
    importExecution: { owner: execution.owner, epoch: execution.epoch },
    importBlueprintRetryMode: 'compact-single',
  })).toThrow('GENERATION_IMPORT_STAGE_INVALID')

  expect(() => f.owner.begin({
    operation: 'import-blueprints',
    uiActionNonce: 'compact-on-multi',
    modelId: model.id,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    promptKeys: ['infer_single_chapter_blueprint'],
    skillStages: ['planning'],
    output: 'structured-data',
    importSlot: multiSlot,
    importExecution: { owner: execution.owner, epoch: execution.epoch },
    importBlueprintRetryMode: 'compact-single',
  })).toThrow('GENERATION_IMPORT_STAGE_INVALID')

  f.current.dispatch = lengthTruncated
  const initialHandle = openSlot(f, singleSlot, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: initialHandle, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')

  const compactView = f.owner.begin({
    operation: 'import-blueprints',
    uiActionNonce: 'compact-retry-after-length',
    modelId: model.id,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    promptKeys: ['infer_single_chapter_blueprint'],
    skillStages: ['planning'],
    output: 'structured-data',
    parentRootActionId: initialHandle.rootActionId,
    importSlot: singleSlot,
    importExecution: { owner: execution.owner, epoch: execution.epoch },
    importBlueprintRetryMode: 'compact-single',
  })
  expect(compactView.handle.runId).not.toBe(initialHandle.runId)
  expect(compactView.handle.rootActionId).toBe(initialHandle.rootActionId)
  expect(ImportRunRepository.get(RUN)?.activeBlueprintBatch).toBeUndefined()

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  fenceProjectSession(f.db)
  const reopenedOwner = f.openOwner('epoch-after-compact-advance-crash')

  const recovered = reopenedOwner.readImportGeneration(singleSlot)
  expect(recovered?.view.handle.runId).toBe(compactView.handle.runId)
  expect(recovered?.blueprintRetryMode).toBe('compact-single')

  const resumed = ImportRunRepository.startOrResume(RUN, '崩溃后续跑')
  expect(resumed.run.activeBlueprintBatch).toBe(singleSlot.batchId)
  const resumedExecution = resumed.execution
  f.current.dispatch = stop
  const completed = await reopenedOwner.executeImportGeneration({
    execution: resumedExecution,
    handle: recovered!.view.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(completed.outcome.status).toBe('completed')
  commitSlot(f, singleSlot, resumedExecution, blueprintEffect(RUN, f.chapters.slice(0, 1))(completed.run.handle))
  expect(blueprintChapters(f)).toEqual([1])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 compact-single 运行因传输失败变为可重试时，同模型替代运行继承 compact-single；清空蓝图后不再继承', async () => {
  const f = importGenerationFixture(cleanup, 1)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const initialHandle = openSlot(f, singleSlot, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: initialHandle, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')

  const compactView = f.owner.begin({
    operation: 'import-blueprints',
    uiActionNonce: 'compact-retry-before-transport-failure',
    modelId: model.id,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    promptKeys: ['infer_single_chapter_blueprint'],
    skillStages: ['planning'],
    output: 'structured-data',
    parentRootActionId: initialHandle.rootActionId,
    importSlot: singleSlot,
    importExecution: { owner: execution.owner, epoch: execution.epoch },
    importBlueprintRetryMode: 'compact-single',
  })
  f.current.dispatch = async () => ({ finishReason: 'error', usage: null })
  expect((await f.owner.executeImportGeneration({ execution, handle: compactView.handle, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('error')
  expect(f.owner.readImportGeneration(singleSlot)).toBeNull()

  const successor = openSlot(f, singleSlot, execution, f.owner, compactView.handle.rootActionId)
  expect(successor.runId).not.toBe(compactView.handle.runId)
  expect(f.owner.readImportGeneration(singleSlot, successor.runId)?.blueprintRetryMode).toBe('compact-single')

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  BlueprintRepository.clearAll()
  const afterClearExecution = ImportRunRepository.startOrResume(RUN, '清空后续跑').execution
  const freshAfterClear = openSlot(f, singleSlot, afterClearExecution)
  expect(f.owner.readImportGeneration(singleSlot, freshAfterClear.runId)?.blueprintRetryMode).toBeUndefined()
}, 60_000)

it('#1622 多章批次 length 回执落盘后、调用 split 前崩溃重开，零网络重放原回执并执行拆批，不重派超大父批', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  fenceProjectSession(f.db)
  const reopenedOwner = f.openOwner('epoch-crash-before-split')
  f.spy.mockClear()
  f.current.dispatch = stop

  const resumed = ImportRunRepository.startOrResume(RUN, '崩溃后续跑')
  expect(resumed.run.activeBlueprintBatch).toBe(slot123.batchId)
  expect(reopenedOwner.readImportGeneration(slot123)).toBeNull()
  const recovered = reopenedOwner.readImportGeneration(slot123, undefined, { recoverPendingBlueprintSplit: true })
  expect(recovered?.view.handle.runId).toBe(handle123.runId)

  const replayed = await reopenedOwner.executeImportGeneration({
    execution: resumed.execution,
    handle: recovered!.view.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(replayed.outcome.finishReason).toBe('length')
  expect(f.spy).not.toHaveBeenCalled()

  expect(reopenedOwner.splitImportBlueprintSlot({ handle: recovered!.view.handle, execution: resumed.execution }))
    .toEqual({ retired: true, splitAt: 1 })
  expect(reopenedOwner.readImportGeneration(slot123, undefined, { recoverPendingBlueprintSplit: true })).toBeNull()

  for (const sub of [f.chapters.slice(0, 1), f.chapters.slice(1, 3)]) {
    const subSlot = blueprintSlot(RUN, sub)
    const subHandle = openSlot(f, subSlot, resumed.execution, reopenedOwner, handle123.rootActionId)
    expect(subHandle.rootActionId).toBe(handle123.rootActionId)
    expect((await reopenedOwner.executeImportGeneration({ execution: resumed.execution, handle: subHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
    commitSlot(f, subSlot, resumed.execution, blueprintEffect(RUN, sub)(subHandle), reopenedOwner)
  }
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(blueprintChapters(f)).toEqual([1, 2, 3])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 拆批首子批提交后耗尽原根预算：同工作流次子批沿用原根报 ROOT_BUDGET_EXHAUSTED，失败后显式继续导入另起新根完成剩余章', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(f.owner.splitImportBlueprintSlot({ handle: handle123, execution })).toEqual({ retired: true, splitAt: 1 })

  f.current.dispatch = stop
  const slot1 = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const handle1 = openSlot(f, slot1, execution, f.owner, handle123.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle1, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, slot1, execution, blueprintEffect(RUN, f.chapters.slice(0, 1))(handle1))

  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)

  f.spy.mockClear()
  const slot23 = blueprintSlot(RUN, f.chapters.slice(1, 3))
  const sameWorkflowChild2 = openSlot(f, slot23, execution, f.owner, handle123.rootActionId)
  expect(sameWorkflowChild2.rootActionId).toBe(handle123.rootActionId)
  await expect(f.owner.executeImportGeneration({ execution, handle: sameWorkflowChild2, ordinal: 0, task: blueprintTask }))
    .rejects.toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(f.spy).not.toHaveBeenCalled()
  expect(f.db.prepare('SELECT COUNT(*) FROM generation_roots').pluck().get()).toBe(1)

  ImportRunRepository.fail(RUN, 'blueprints', { code: 'IMPORT_RUN_FAILED' }, execution)
  const freshResume = ImportRunRepository.startOrResume(RUN, '用户显式继续导入')
  expect(freshResume.run.activeBlueprintBatch).toBe(slot23.batchId)
  const freshChild2 = openSlot(f, slot23, freshResume.execution)
  expect(freshChild2.rootActionId).not.toBe(handle123.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution: freshResume.execution, handle: freshChild2, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, slot23, freshResume.execution, blueprintEffect(RUN, f.chapters.slice(1, 3))(freshChild2))

  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(blueprintChapters(f)).toEqual([1, 2, 3])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 已提交 1–3 章后拆批 4–6 章并崩溃续跑：重放已提交批次不丢失拆批与活跃批次，绝不重派已退役 4–6 槽位', async () => {
  const f = importGenerationFixture(cleanup, TOTAL)
  await runGlobal(f)
  await runStyle(f)
  await runBlueprints(f, f.chapters.slice(0, 3))

  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot456 = blueprintSlot(RUN, f.chapters.slice(3, 6))
  f.current.dispatch = lengthTruncated
  const handle456 = openSlot(f, slot456, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle456, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(f.owner.splitImportBlueprintSlot({ handle: handle456, execution })).toEqual({ retired: true, splitAt: 1 })

  const slot4 = blueprintSlot(RUN, f.chapters.slice(3, 4))
  f.current.dispatch = stop
  const handle4 = openSlot(f, slot4, execution, f.owner, handle456.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle4, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  fenceProjectSession(f.db)
  const resumedOwner = f.openOwner('epoch-replay-preserves-split')
  f.spy.mockClear()
  const inferredBatches: number[][] = []
  const orchestrator = createRealBlueprintOrchestrator(f, resumedOwner, async (chapters, batchId, lease, commit) => {
    inferredBatches.push(chapters.map(chapter => chapter.number))
    const slot = { runId: RUN, stage: 'blueprints' as const, batchId }
    const existing = resumedOwner.readImportGeneration(slot, undefined, { recoverPendingBlueprintSplit: true })
    const handle = existing ? existing.view.handle : openSlot(f, slot, lease, resumedOwner)
    if (chapters.length === 1 && chapters[0]!.number === 4) {
      expect(handle.runId).toBe(handle4.runId)
    }
    const result = await resumedOwner.executeImportGeneration({ execution: lease, handle, ordinal: 0, task: blueprintTask })
    expect(result.outcome.status).toBe('completed')
    await commit(blueprintEffect(RUN, chapters)(handle).payload)
  })

  await orchestrator.executeStage(
    RUN,
    'blueprints',
    '重放后保留拆批',
    { cancelled: false },
    { log: () => undefined, setProgress: () => undefined, appendText: () => undefined },
  )

  expect(inferredBatches).toEqual([[4], [5, 6]])
  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(blueprintChapters(f)).toEqual([1, 2, 3, 4, 5, 6])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 多章 length 耗尽根预算后 split 报 ROOT_BUDGET_EXHAUSTED：用户显式继续导入不再死锁重放旧拆批，另开新根跑完', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  const usedRequests = f.db.prepare('SELECT COUNT(*) FROM generation_attempts WHERE root_action_id=?').pluck().get(handle123.rootActionId) as number
  f.db.prepare("UPDATE generation_roots SET budget_json=json_set(budget_json,'$.maxPhysicalRequests',?) WHERE root_action_id=?").run(usedRequests, handle123.rootActionId)
  f.db.prepare("UPDATE generation_runs SET binding_json=json_set(binding_json,'$.sourceManifest.policy.budget.maxPhysicalRequests',?) WHERE root_action_id=?").run(usedRequests, handle123.rootActionId)

  expect(() => f.owner.splitImportBlueprintSlot({ handle: handle123, execution })).toThrow('ROOT_BUDGET_EXHAUSTED')
  ImportRunRepository.fail(RUN, 'blueprints', { code: 'ROOT_BUDGET_EXHAUSTED' }, execution)

  f.spy.mockClear()
  f.current.dispatch = stop
  const resumed = ImportRunRepository.startOrResume(RUN, '用户显式继续导入')
  expect(f.owner.readImportGeneration(slot123, undefined, { recoverPendingBlueprintSplit: true })).toBeNull()

  const freshHandle = openSlot(f, slot123, resumed.execution)
  expect(freshHandle.rootActionId).not.toBe(handle123.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution: resumed.execution, handle: freshHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, slot123, resumed.execution, blueprintEffect(RUN, f.chapters)(freshHandle))

  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(blueprintChapters(f)).toEqual([1, 2, 3])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 单章 length 回执落盘后、开启 compact-single 前崩溃重开：零网络重放并推进到 compact-single，已耗尽的 compact-single 或诊断回退不死锁', async () => {
  const f = importGenerationFixture(cleanup, 1)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const initialHandle = openSlot(f, singleSlot, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: initialHandle, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')

  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  fenceProjectSession(f.db)
  const reopenedOwner = f.openOwner('epoch-single-length-before-compact')
  f.spy.mockClear()
  f.current.dispatch = lengthTruncated

  const resumed = ImportRunRepository.startOrResume(RUN, '崩溃后续跑')
  expect(reopenedOwner.readImportGeneration(singleSlot)).toBeNull()
  const recovered = reopenedOwner.readImportGeneration(singleSlot, undefined, { recoverPendingBlueprintSplit: true })
  expect(recovered?.view.handle.runId).toBe(initialHandle.runId)
  expect(recovered?.blueprintRetryMode).toBeUndefined()

  const replayed = await reopenedOwner.executeImportGeneration({
    execution: resumed.execution,
    handle: recovered!.view.handle,
    ordinal: 0,
    task: blueprintTask,
  })
  expect(replayed.outcome.finishReason).toBe('length')
  expect(f.spy).not.toHaveBeenCalled()

  const compactView = reopenedOwner.begin({
    operation: 'import-blueprints',
    uiActionNonce: 'compact-after-replayed-length',
    modelId: model.id,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    promptKeys: ['infer_single_chapter_blueprint'],
    skillStages: ['planning'],
    output: 'structured-data',
    parentRootActionId: initialHandle.rootActionId,
    importSlot: singleSlot,
    importExecution: { owner: resumed.execution.owner, epoch: resumed.execution.epoch },
    importBlueprintRetryMode: 'compact-single',
  })
  expect(compactView.handle.rootActionId).toBe(initialHandle.rootActionId)
  expect((await reopenedOwner.executeImportGeneration({ execution: resumed.execution, handle: compactView.handle, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(reopenedOwner.readImportGeneration(singleSlot, undefined, { recoverPendingBlueprintSplit: true })).toBeNull()

  f.current.dispatch = stop
  const freshCompactRetry = openSlot(f, singleSlot, resumed.execution, reopenedOwner, compactView.handle.rootActionId)
  expect(reopenedOwner.readImportGeneration(singleSlot, freshCompactRetry.runId)?.blueprintRetryMode).toBe('compact-single')
  expect((await reopenedOwner.executeImportGeneration({ execution: resumed.execution, handle: freshCompactRetry, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  commitSlot(f, singleSlot, resumed.execution, blueprintEffect(RUN, f.chapters)(freshCompactRetry), reopenedOwner)

  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(blueprintChapters(f)).toEqual([1])
  expect(verifyM04ImportEffectLedger(f.db)).toBe(true)
}, 60_000)

it('#1622 单章首请求 stop 后次请求遇 length：语法修复允许零网络恢复，诊断回退已耗尽则不重放死锁', async () => {
  const f = importGenerationFixture(cleanup, 1)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const singleSlot = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = stop
  const repairHandle = openSlot(f, singleSlot, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: repairHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  f.current.dispatch = lengthTruncated
  expect((await f.owner.executeImportGeneration({
    execution,
    handle: repairHandle,
    ordinal: 1,
    task: { ...blueprintTask, purpose: 'import-chapter-blueprints:structured-syntax-repair' },
  })).outcome.finishReason).toBe('length')
  expect(f.owner.readImportGeneration(singleSlot, undefined, { recoverPendingBlueprintSplit: true })?.view.handle.runId).toBe(repairHandle.runId)

  f.current.dispatch = stop
  const diagnosticHandle = openSlot(f, singleSlot, execution, f.owner, repairHandle.rootActionId)
  expect((await f.owner.executeImportGeneration({ execution, handle: diagnosticHandle, ordinal: 0, task: blueprintTask })).outcome.status).toBe('completed')
  f.current.dispatch = lengthTruncated
  expect((await f.owner.executeImportGeneration({ execution, handle: diagnosticHandle, ordinal: 1, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(f.owner.readImportGeneration(singleSlot, undefined, { recoverPendingBlueprintSplit: true })).toBeNull()
}, 60_000)

it('#1622 拆批后首子批已开启并在提交前耗尽原根预算：未携带 parentRootActionId 仍拒绝另开新根', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = lengthTruncated
  const handle123 = openSlot(f, slot123, execution)
  expect((await f.owner.executeImportGeneration({ execution, handle: handle123, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('length')
  expect(f.owner.splitImportBlueprintSlot({ handle: handle123, execution })).toEqual({ retired: true, splitAt: 1 })

  const child1Slot = blueprintSlot(RUN, f.chapters.slice(0, 1))
  const child1Handle = openSlot(f, child1Slot, execution, f.owner, handle123.rootActionId)
  expect(child1Handle.rootActionId).toBe(handle123.rootActionId)
  f.current.dispatch = async () => ({ finishReason: 'error', usage: null })
  expect((await f.owner.executeImportGeneration({ execution, handle: child1Handle, ordinal: 0, task: blueprintTask })).outcome.finishReason).toBe('error')

  const exhaustedElapsed = rootBudget(f, handle123.rootActionId).maxActiveElapsedMs
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(exhaustedElapsed, handle123.rootActionId)

  expect(() => openSlot(f, child1Slot, execution)).toThrow('ROOT_BUDGET_EXHAUSTED')
  f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=0, action_json=json_set(action_json,\'$.status\',\'cancelled\') WHERE root_action_id=?').run(handle123.rootActionId)
  expect(() => openSlot(f, child1Slot, execution)).toThrow('ROOT_BUDGET_EXHAUSTED')
  expect(f.db.prepare('SELECT COUNT(*) FROM generation_roots').pluck().get()).toBe(1)
}, 60_000)

it('#1622 拆批退役链统一持久化 $importSplitAt，兼容旧版仅主运行含边界且主运行缺失时 fail-closed 报 GENERATION_LEDGER_UNREADABLE', async () => {
  const f = importGenerationFixture(cleanup, BATCH)
  await runGlobal(f)
  await runStyle(f)
  const execution = ImportRunRepository.startOrResume(RUN, '合成执行器').execution
  const slot123 = blueprintSlot(RUN, f.chapters)

  f.current.dispatch = async () => ({ finishReason: 'error', usage: null })
  const firstRun = openSlot(f, slot123, execution)
  await f.owner.executeImportGeneration({ execution, handle: firstRun, ordinal: 0, task: blueprintTask })

  f.current.dispatch = lengthTruncated
  const retryRun = openSlot(f, slot123, execution, f.owner, firstRun.rootActionId)
  await f.owner.executeImportGeneration({ execution, handle: retryRun, ordinal: 0, task: blueprintTask })
  expect(f.owner.splitImportBlueprintSlot({ handle: retryRun, execution })).toEqual({ retired: true, splitAt: 1 })

  expect(
    f.db.prepare(`SELECT json_extract(binding_json,'$."$importSplitAt"') FROM generation_runs WHERE run_id=?`).pluck().get(firstRun.runId),
  ).toBe(1)
  expect(
    f.db.prepare(`SELECT json_extract(binding_json,'$."$importSplitAt"') FROM generation_runs WHERE run_id=?`).pluck().get(retryRun.runId),
  ).toBe(1)

  f.db.prepare(`UPDATE generation_runs SET binding_json=json_remove(binding_json,'$."$importSplitAt"') WHERE run_id=?`).run(firstRun.runId)
  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  const legacyResumed = ImportRunRepository.startOrResume(RUN, '旧版仅主运行含边界兼容检查')
  expect(legacyResumed.run.splitBlueprintBatches?.[slot123.batchId]).toBe(1)

  f.db.prepare(`UPDATE generation_runs SET binding_json=json_set(binding_json,'$."$importSplitAt"',1) WHERE run_id=?`).run(firstRun.runId)
  f.db.prepare(`UPDATE generation_runs SET binding_json=json_remove(binding_json,'$."$importSplitAt"') WHERE run_id=?`).run(retryRun.runId)
  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  expect(() => ImportRunRepository.startOrResume(RUN, '主运行缺失边界检查')).toThrow('GENERATION_LEDGER_UNREADABLE')

  f.db.prepare(`UPDATE generation_runs SET binding_json=json_set(binding_json,'$."$importSplitAt"',2) WHERE run_id=?`).run(retryRun.runId)
  f.db.prepare('UPDATE import_runs SET lease_expires_at=0 WHERE id=?').run(RUN)
  expect(() => ImportRunRepository.startOrResume(RUN, '链内边界冲突检查')).toThrow('GENERATION_LEDGER_UNREADABLE')
}, 60_000)
