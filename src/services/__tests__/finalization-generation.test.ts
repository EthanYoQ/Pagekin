import { afterEach, expect, it, vi } from 'vitest'
import { runFinalizationGeneration } from '../finalization-generation'
const session = { projectId: '项目', leaseId: '会话', projectPath: 'C:/合成定稿' }
const source = { finalizationId: '定稿', draftId: 1, chapterNumber: 1, contentHash: 'a'.repeat(64) }
const slot = { source, stepKey: 'chapter_notes' as const }
const handle = { projectId: '项目', epoch: '原会话', rootActionId: '原根', runId: '原运行' }
const candidate = { ...handle, artifactId: '原候选', revision: 3, textHash: 'b'.repeat(64), text: '原要点', status: 'completed', compositionEligible: true }
const view = { handle, artifacts: [candidate], status: 'completed', ledger: { physicalRequests: 1 } }
const stored = { view, attemptCount: 1, modelId: '原模型', context: { slot }, sourceStatus: 'current' }
const effect = { success: true, stepKey: 'chapter_notes', chapterNotes: '原要点', factCount: 1, blueprintUpdated: true }
afterEach(() => vi.unstubAllGlobals())
function setup(invoke: ReturnType<typeof vi.fn>) { vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } }); return { session, slot, modelId: vi.fn(() => '新模型'), cancelled: () => false } }
it('已 ACK effect 只读回放，不解析模型或重做正式写入', async () => {
 const invoke = vi.fn(async () => ({ ...stored, sourceStatus: 'conflict', effect }))
 const options = setup(invoke)
 await expect(runFinalizationGeneration(options)).resolves.toEqual(effect)
 expect(options.modelId).not.toHaveBeenCalled()
 expect(invoke.mock.calls).toHaveLength(1)
})
it('原完整候选仅提交原 artifact，不重建 task/model/预算', async () => {
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read' || channel === 'finalization-generation:begin') return stored
  expect(channel).toBe('finalization-generation:commit')
  expect(request).toEqual({ handle, artifact: { artifactId: candidate.artifactId, revision: 3, textHash: candidate.textHash } })
  return effect
 })
 const options = setup(invoke)
 await expect(runFinalizationGeneration(options)).resolves.toEqual(effect)
 expect(options.modelId).not.toHaveBeenCalled()
})
it.each(['unknown', 'failed'])('%s 原角色候选不可重发或提交', async status => {
 const characterSlot = { ...slot, stepKey: 'character_cards' as const }
 const invoke = vi.fn(async () => ({ ...stored, context: { slot: characterSlot }, view: { ...view, artifacts: [{ ...candidate, status, compositionEligible: false }] } }))
 await expect(runFinalizationGeneration({ ...setup(invoke), slot: characterSlot })).rejects.toThrow('FINALIZATION_GENERATION_ARTIFACT_REQUIRED')
 expect(invoke).toHaveBeenCalledTimes(2)
})
it('旧角色坏 JSON stop 候选交由 main 有界修复，仅提交最后有效候选', async () => {
 const characterSlot = { ...slot, stepKey: 'character_cards' as const }
 const repaired = { ...candidate, artifactId: '修复候选', text: '{"updates":[]}', textHash: 'c'.repeat(64) }
 const characterEffect = { success: true, stepKey: 'character_cards' }
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read' || channel === 'finalization-generation:begin') return { ...stored, context: { slot: characterSlot }, view: { ...view, artifacts: [{ ...candidate, text: '{bad' }] } }
  if (channel === 'finalization-generation:execute') return { run: { ...view, artifacts: [candidate, repaired] }, outcome: { status: 'completed', finishReason: 'stop', receipt: { visibleArtifact: { artifactId: repaired.artifactId, revision: repaired.revision, textHash: repaired.textHash } } } }
  expect(channel).toBe('finalization-generation:commit')
  expect(request).toEqual({ handle, artifact: { artifactId: repaired.artifactId, revision: repaired.revision, textHash: repaired.textHash } })
  return characterEffect
 })
 const options = { ...setup(invoke), slot: characterSlot }
 await expect(runFinalizationGeneration(options)).resolves.toEqual(characterEffect)
 expect(options.modelId).not.toHaveBeenCalled()
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['finalization-generation:read', 'finalization-generation:begin', 'finalization-generation:execute', 'finalization-generation:commit'])
})
it.each([false, true])('重新准入缺失或取消的 slot 后执行，历史取消=%s 时均透传最新模型', async cancelled => {
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read') return cancelled ? { ...stored, view: { ...view, status: 'cancelled' } } : null
  if (channel === 'finalization-generation:begin') { expect(request).toEqual({ slot, modelId: '新模型' }); return { ...stored, attemptCount: 0, view: { ...view, artifacts: [], ledger: { physicalRequests: 9 } } } }
  if (channel === 'finalization-generation:execute') { expect(request).toEqual({ handle }); return { run: view, outcome: { status: 'completed', finishReason: 'stop', receipt: { visibleArtifact: { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash } } } } }
  if (channel === 'finalization-generation:commit') return effect
  throw new Error(channel)
 })
 await expect(runFinalizationGeneration(setup(invoke))).resolves.toEqual(effect)
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['finalization-generation:read', 'finalization-generation:begin', 'finalization-generation:execute', 'finalization-generation:commit'])
})
it('内容被拦截后再次进入仍说明是拦截，不重新请求，也不换成「没拿到结果」', async () => {
 let blocked = false
 const invoke = vi.fn(async (channel: string) => {
  if (channel === 'finalization-generation:read') return blocked ? { ...stored, view: { ...view, artifacts: [] }, latestAttempt: { attemptId: '甲', inFlight: false, finishReason: 'content_filter', failureCode: null } } : null
  if (channel === 'finalization-generation:begin') return blocked
   ? { ...stored, view: { ...view, artifacts: [{ ...candidate, text: '', status: 'incomplete', compositionEligible: false }] }, latestAttempt: { attemptId: '甲', inFlight: false, finishReason: 'content_filter', failureCode: null } }
   : { ...stored, attemptCount: 0, view: { ...view, artifacts: [] } }
  if (channel === 'finalization-generation:execute') { blocked = true; return { run: { ...view, artifacts: [] }, outcome: { status: 'incomplete', finishReason: 'content_filter', receipt: {} } } }
  throw new Error(channel)
 })
 const options = setup(invoke)
 await expect(runFinalizationGeneration(options)).rejects.toThrow('FINALIZATION_GENERATION_CONTENT_FILTERED')
 await expect(runFinalizationGeneration(options)).rejects.toThrow('FINALIZATION_GENERATION_CONTENT_FILTERED')
 expect(invoke.mock.calls.filter(([channel]) => channel === 'finalization-generation:execute')).toHaveLength(1)
})
it('取消晚到 begin 会取消原 main run，不执行', async () => {
 let cancelled = false
 const invoke = vi.fn(async (channel: string) => {
  if (channel === 'finalization-generation:read') return null
  if (channel === 'finalization-generation:begin') { cancelled = true; return stored }
  if (channel === 'finalization-generation:cancel') return view
  throw new Error(channel)
 })
 await expect(runFinalizationGeneration({ ...setup(invoke), cancelled: () => cancelled })).rejects.toThrow('GENERATION_WORKFLOW_CANCELLED')
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['finalization-generation:read', 'finalization-generation:begin', 'finalization-generation:cancel'])
})
it('执行期间取消失败只记一次，并抛出原取消错误', async () => {
 vi.useFakeTimers()
 const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
 try {
  let cancelled = false
  const failure = new Error('取消请求失败')
  const invoke = vi.fn(async (channel: string) => {
   if (channel === 'finalization-generation:read') return null
   if (channel === 'finalization-generation:begin') return { ...stored, attemptCount: 0, view: { ...view, artifacts: [] } }
   if (channel === 'finalization-generation:cancel') throw failure
   if (channel === 'finalization-generation:execute') {
    cancelled = true
    await new Promise(resolve => setTimeout(resolve, 400))
    return { run: view }
   }
   throw new Error(channel)
  })
  const rejected = expect(runFinalizationGeneration({ ...setup(invoke), cancelled: () => cancelled })).rejects.toBe(failure)
  await vi.advanceTimersByTimeAsync(400)
  await rejected
  expect(warn.mock.calls.filter(([message]) => message === `[ignored] Failed to cancel finalization generation for run ${handle.runId}`)).toHaveLength(1)
 } finally {
  warn.mockRestore()
  vi.useRealTimers()
 }
})
it('提交失败后同 slot 重试仅提交原候选，不消耗新请求', async () => {
 let commits = 0
 const invoke = vi.fn(async (channel: string) => {
  if (channel === 'finalization-generation:read' || channel === 'finalization-generation:begin') return stored
  if (channel === 'finalization-generation:commit') { if (++commits === 1) throw new Error('synthetic-write-failure'); return effect }
  throw new Error(channel)
 })
 const options = setup(invoke)
 await expect(runFinalizationGeneration(options)).rejects.toThrow('synthetic-write-failure')
 await expect(runFinalizationGeneration(options)).resolves.toEqual(effect)
 expect(options.modelId).not.toHaveBeenCalled()
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['finalization-generation:read', 'finalization-generation:begin', 'finalization-generation:commit', 'finalization-generation:read', 'finalization-generation:begin', 'finalization-generation:commit'])
})
it('即使有 ACK 也拒绝串用别的 finalization source', async () => {
 const invoke = vi.fn(async () => ({ ...stored, context: { slot: { ...slot, source: { ...source, finalizationId: '别的定稿' } } }, effect }))
 await expect(runFinalizationGeneration(setup(invoke))).rejects.toThrow('FINALIZATION_GENERATION_IDENTITY_MISMATCH')
 expect(invoke).toHaveBeenCalledTimes(1)
})

it.each(['completed', 'running'])('显式重试按 receipt 的历史 artifact 提交，当前候选 %s 时仍回放原请求', async status => {
 const characterSlot = { ...slot, stepKey: 'character_cards' as const }
 const retryOf = { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash }
 const historical = { ...candidate, artifactId: '本次修复候选', textHash: 'c'.repeat(64) }
 const latest = { ...candidate, artifactId: '后续修复候选', textHash: 'd'.repeat(64), status }
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read' || channel === 'finalization-generation:begin') return { ...stored, context: { slot: characterSlot }, view: { ...view, artifacts: [candidate, historical, latest] } }
  if (channel === 'finalization-generation:execute') {
   expect(request).toEqual({ handle, retryOf })
   return { run: { ...view, artifacts: [candidate, historical, latest] }, outcome: { status: 'completed', finishReason: 'stop', receipt: { visibleArtifact: { artifactId: historical.artifactId, revision: historical.revision, textHash: historical.textHash } } } }
  }
  expect(request).toEqual({ handle, artifact: { artifactId: historical.artifactId, revision: historical.revision, textHash: historical.textHash } })
  return { success: true, stepKey: 'character_cards' }
 })
 await runFinalizationGeneration({ ...setup(invoke), slot: characterSlot, retryOf })
})
it('已发请求且模型正常结束但结果不可用：报结果不可用，不说没有发出请求', async () => {
 const empty = { ...candidate, artifactId: '空候选', text: '', compositionEligible: false }
 const invoke = vi.fn(async (channel: string) => {
  if (channel === 'finalization-generation:read') return null
  if (channel === 'finalization-generation:begin') return { ...stored, attemptCount: 0, view: { ...view, artifacts: [] } }
  if (channel === 'finalization-generation:execute') return { run: { ...view, artifacts: [empty] }, outcome: { status: 'completed', finishReason: 'stop', receipt: { visibleArtifact: { artifactId: empty.artifactId, revision: empty.revision, textHash: empty.textHash } } } }
  throw new Error(channel)
 })
 await expect(runFinalizationGeneration(setup(invoke))).rejects.toThrow('FINALIZATION_GENERATION_RESULT_UNUSABLE')
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['finalization-generation:read', 'finalization-generation:begin', 'finalization-generation:execute'])
})
it('回放已有的正常结束但不可用的候选：同样报结果不可用，不重发', async () => {
 const invoke = vi.fn(async (channel: string) => {
  if (channel === 'finalization-generation:read' || channel === 'finalization-generation:begin') return { ...stored, view: { ...view, artifacts: [{ ...candidate, text: '', compositionEligible: false }] } }
  throw new Error(channel)
 })
 await expect(runFinalizationGeneration(setup(invoke))).rejects.toThrow('FINALIZATION_GENERATION_RESULT_UNUSABLE')
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['finalization-generation:read', 'finalization-generation:begin'])
})
it.each([
 ['未发送请求', { ...stored, attemptCount: 0, view: { ...view, artifacts: [] } }, '新模型'],
 ['已失败无可用产物', { ...stored, attemptCount: 1, view: { ...view, artifacts: [] } }, '新模型'],
 ['在途运行', { ...stored, attemptCount: 1, view: { ...view, artifacts: [] }, latestAttempt: { attemptId: 'att-1', inFlight: true, finishReason: null, failureCode: null } }, '原模型'],
 ['可复用未提交完整产物', { ...stored, attemptCount: 1 }, '原模型'],
 ['上次失败带错误码', { ...stored, attemptCount: 1, latestAttempt: { attemptId: 'att-1', inFlight: false, finishReason: 'error', failureCode: 'GENERATION_PROVIDER_FAILED' } }, '新模型'],
 ['角色提取两次均违约不可提交', {
  ...stored,
  attemptCount: 2,
  context: {
   slot: { ...slot, stepKey: 'character_cards' as const },
   identity: {
    projectId: '项目', epoch: '原会话', source, content: '林岚走进北塔。', projectionGeneration: 0, identityRevision: 0, identityStatus: 'bound' as const,
    sourceOrder: { continuityEpoch: '项目:0', chapterNumber: 1, authoritativeFinalizationRevision: 1 },
    characters: [{ characterId: 'char-lin', displayNameSnapshot: '林岚', aliases: [], fields: [] }],
   },
  },
  view: { ...view, artifacts: [{ ...candidate, text: '{"updates":[{"characterId":"char-lin","currentState":{"location":"北塔"}}]}' }] },
 }, '新模型'],
] as const)('#1642 非刷新模型透传（%s）：开始时交出%s', async (_label, readResult, expectedModelId) => {
 const begin = vi.fn()
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read') return readResult
  if (channel === 'finalization-generation:begin') { begin(request); return { ...stored, context: readResult.context, effect: { ...effect, stepKey: readResult.context.slot.stepKey } } }
  throw new Error(channel)
 })
 const targetSlot = readResult.context.slot
 await expect(runFinalizationGeneration({ ...setup(invoke), slot: targetSlot })).resolves.toMatchObject({ success: true })
 expect(begin).toHaveBeenCalledWith({ slot: targetSlot, modelId: expectedModelId })
})
it('刷新候选已完成但提交中断（failureCode 为 null）时，不自动派生 retryRunId，直接复用已有候选零次重发提交', async () => {
 const refreshHandle = { ...handle, rootActionId: '刷新根', runId: '已完成待提交刷新' }
 const refreshView = { ...view, handle: refreshHandle, artifacts: [{ ...candidate, ...refreshHandle }] }
 const refreshContext = { slot, refreshMode: true as const }
 const begin = vi.fn()
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read') {
   return {
    ...stored,
    effect,
    latestRefresh: {
     attemptCount: 1,
     view: refreshView,
     modelId: '新模型',
     context: refreshContext,
     sourceStatus: 'current',
     state: 'failed',
     failureCode: null,
    },
   }
  }
  if (channel === 'finalization-generation:begin') {
   begin(request)
   return { attemptCount: 1, view: refreshView, modelId: '新模型', context: refreshContext, sourceStatus: 'current' }
  }
  if (channel === 'finalization-generation:commit') {
   expect(request).toEqual({
    handle: refreshHandle,
    artifact: { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash },
   })
   return effect
  }
  throw new Error(`unexpected channel: ${channel}`)
 })
 await expect(runFinalizationGeneration({ ...setup(invoke), refreshMode: true })).resolves.toEqual(effect)
 expect(begin).toHaveBeenCalledWith({ slot, modelId: '新模型', refreshMode: true })
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
  'finalization-generation:read',
  'finalization-generation:begin',
  'finalization-generation:commit',
 ])
})
it('默认模型切换后重试已完成待提交刷新（failureCode 为 null），向 begin 传当前默认 modelId 且省略 retryRunId，由主进程复用候选零次重发提交', async () => {
 const refreshHandle = { ...handle, rootActionId: '刷新根', runId: '已完成待提交刷新' }
 const refreshView = { ...view, handle: refreshHandle, artifacts: [{ ...candidate, ...refreshHandle }] }
 const refreshContext = { slot, refreshMode: true as const }
 const begin = vi.fn()
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read') {
   return {
    ...stored,
    effect,
    latestRefresh: {
     attemptCount: 1,
     view: refreshView,
     modelId: '原刷新模型',
     context: refreshContext,
     sourceStatus: 'current',
     state: 'failed',
     failureCode: null,
    },
   }
  }
  if (channel === 'finalization-generation:begin') {
   begin(request)
   return { attemptCount: 1, view: refreshView, modelId: '原刷新模型', context: refreshContext, sourceStatus: 'current' }
  }
  if (channel === 'finalization-generation:commit') {
   expect(request).toEqual({
    handle: refreshHandle,
    artifact: { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash },
   })
   return effect
  }
  throw new Error(`unexpected channel: ${channel}`)
 })
 const options = { ...setup(invoke), modelId: vi.fn(() => '切换后的默认模型'), refreshMode: true }
 await expect(runFinalizationGeneration(options)).resolves.toEqual(effect)
 expect(options.modelId).toHaveBeenCalledTimes(1)
 expect(begin).toHaveBeenCalledWith({ slot, modelId: '切换后的默认模型', refreshMode: true })
 expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
  'finalization-generation:read',
  'finalization-generation:begin',
  'finalization-generation:commit',
 ])
})
it('未封存刷新无可用完成候选时，即便 failureCode 为 null 仍携带 retryRunId 与当前默认 modelId，不冒用旧刷新模型', async () => {
 const refreshHandle = { ...handle, rootActionId: '刷新根', runId: '无候选刷新' }
 const emptyRefreshView = { ...view, handle: refreshHandle, artifacts: [] }
 const nextHandle = { ...handle, rootActionId: '新刷新根', runId: '新刷新运行' }
 const nextView = { ...view, handle: nextHandle, artifacts: [{ ...candidate, ...nextHandle }] }
 const refreshContext = { slot, refreshMode: true as const }
 const begin = vi.fn()
 const invoke = vi.fn(async (channel: string, request: unknown) => {
  if (channel === 'finalization-generation:read') {
   return {
    ...stored,
    effect,
    latestRefresh: {
     attemptCount: 1,
     view: emptyRefreshView,
     modelId: '已删除旧模型',
     context: refreshContext,
     sourceStatus: 'current',
     state: 'failed',
     failureCode: null,
    },
   }
  }
  if (channel === 'finalization-generation:begin') {
   begin(request)
   return { attemptCount: 0, view: { ...nextView, artifacts: [] }, modelId: '切换后的默认模型', context: refreshContext, sourceStatus: 'current' }
  }
  if (channel === 'finalization-generation:execute') {
   return {
    run: nextView,
    outcome: {
     status: 'completed',
     finishReason: 'stop',
     receipt: { visibleArtifact: { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash } },
    },
   }
  }
  if (channel === 'finalization-generation:commit') return effect
  throw new Error(`unexpected channel: ${channel}`)
 })
 const options = { ...setup(invoke), modelId: vi.fn(() => '切换后的默认模型'), refreshMode: true }
 await expect(runFinalizationGeneration(options)).resolves.toEqual(effect)
 expect(begin).toHaveBeenCalledWith({
  slot,
  modelId: '切换后的默认模型',
  retryRunId: '无候选刷新',
  refreshMode: true,
 })
})
it.each([400, 404, 422])('非瞬时 HTTP %i 失败抛 FINALIZATION_GENERATION_REQUEST_REJECTED 而非 INCOMPLETE (#1625)', async httpStatus => {
 const invoke = vi.fn(async (channel: string) => {
  if (channel === 'finalization-generation:read') return null
  if (channel === 'finalization-generation:begin') return { ...stored, attemptCount: 0, view: { ...view, artifacts: [] } }
  if (channel === 'finalization-generation:execute') {
   return {
    run: { ...view, artifacts: [] },
    outcome: {
     status: 'incomplete',
     finishReason: 'error',
     receipt: { failureCode: 'GENERATION_PROVIDER_FAILED', diagnostics: { httpStatus, phase: 'response', endReason: 'failed', errorCode: 'HTTP_ERROR' } },
    },
   }
  }
  throw new Error(channel)
 })
 await expect(runFinalizationGeneration(setup(invoke))).rejects.toThrow('FINALIZATION_GENERATION_REQUEST_REJECTED')
})
it.each([408, 429, 500, 503, 200, undefined])('瞬时 HTTP %s 或断流仍抛 FINALIZATION_GENERATION_INCOMPLETE 以允许自动重试 (#1625)', async httpStatus => {
 const invoke = vi.fn(async (channel: string) => {
  if (channel === 'finalization-generation:read') return null
  if (channel === 'finalization-generation:begin') return { ...stored, attemptCount: 0, view: { ...view, artifacts: [] } }
  if (channel === 'finalization-generation:execute') {
   return {
    run: { ...view, artifacts: [] },
    outcome: {
     status: 'incomplete',
     finishReason: 'error',
     receipt: {
      failureCode: httpStatus === undefined ? 'NETWORK_ERROR' : 'GENERATION_PROVIDER_FAILED',
      ...(httpStatus !== undefined ? { diagnostics: { httpStatus, phase: 'response', endReason: 'failed' } } : {}),
     },
    },
   }
  }
  throw new Error(channel)
 })
 await expect(runFinalizationGeneration(setup(invoke))).rejects.toThrow('FINALIZATION_GENERATION_INCOMPLETE')
})
