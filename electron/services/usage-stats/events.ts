import type { IpcMain } from 'electron'
import { ignoreFailureSync } from '../../../src/shared/ignore-failure'
import type { WireFailure } from '../../../src/shared/failure'
import type { FinalizationIpcResult } from '../../../electron/services/finalization-service'
import type { AllInvokeChannels, ModelProfile } from '../../../src/shared/ipc-channels'
import type { UsedFeature } from '../../../src/shared/usage-stats'
import type { ConnectionFailure, NewcomerStep } from './state'

export type UsageEvent =
  | { readonly kind: 'used'; readonly feature: UsedFeature }
  | { readonly kind: 'reached'; readonly step: NewcomerStep }
  | { readonly kind: 'connection-failed'; readonly failure: ConnectionFailure }
  | { readonly kind: 'work-changed' }

type ObservedChannels = AllInvokeChannels & { 'finalization:commit': { args: unknown[]; return: FinalizationIpcResult } }
type Rules = {
  [Channel in keyof ObservedChannels]?: (
    args: ObservedChannels[Channel]['args'], result: ObservedChannels[Channel]['return'],
  ) => readonly UsageEvent[]
}

const using = (feature: UsedFeature): UsageEvent => ({ kind: 'used', feature })
const reaching = (step: NewcomerStep): UsageEvent => ({ kind: 'reached', step })
const WORK_CHANGED: UsageEvent = { kind: 'work-changed' }

const FAILURE_BY_CODE: Readonly<Record<string, ConnectionFailure>> = {
  PROXY_UNREACHABLE: 'proxy',
  PROXY_LOGIN_REQUIRED: 'proxy',
  CONNECTION_TIMED_OUT: 'timeout',
  CONNECTION_REFUSED: 'unreachable',
  CONNECTION_HOST_NOT_FOUND: 'unreachable',
  CONNECTION_INTERRUPTED: 'unreachable',
  CONNECTION_CERTIFICATE_INVALID: 'unreachable',
  CONNECTION_REDIRECTED: 'unreachable',
  MODEL_ENDPOINT_INVALID: 'address_not_found',
  EMBEDDING_RESPONSE_INVALID: 'provider',
}
const FAILURE_BY_NOTE: Readonly<Record<string, ConnectionFailure>> = {
  'error.connectionTestTimeout': 'timeout',
  'error.rerankTestTimeout': 'timeout',
  'error.rerankTestRequestFailed': 'unreachable',
  'error.proxyUnreachable': 'proxy',
  'error.proxyLoginRequired': 'proxy',
  'error.connectionTestKeyRejected': 'credential',
  'error.connectionTestNoBalance': 'no_balance',
  'error.connectionTestModelNotFound': 'model_not_found',
  'error.connectionTestAddressNotFound': 'address_not_found',
  'error.connectionTestMethodNotAllowed': 'address_not_found',
  'error.connectionTestOllamaNativeUrl': 'address_not_found',
  'error.connectionTestWebPage': 'web_page',
  'error.connectionTestRateLimited': 'rate_limited',
  'error.connectionTestFreeModelOpenCodeOnly': 'not_enabled',
  'error.connectionTestNotEnabled': 'not_enabled',
  'error.connectionTestServerUnavailable': 'server_error',
  'error.connectionTestEmbeddingUnsupported': 'provider',
  'error.connectionTestEmptyReply': 'provider',
  'error.rerankTestHttpError': 'provider',
  'error.rerankTestInvalidResponse': 'provider',
  'error.modelResponseIncomplete': 'provider',
}
const FAILURE_BY_STATUS: Readonly<Record<number, ConnectionFailure>> = {
  401: 'credential',
  402: 'no_balance',
  403: 'credential',
  404: 'address_not_found',
  405: 'address_not_found',
  407: 'proxy',
  429: 'rate_limited',
}

export function connectionFailureOf({ code, note }: Pick<WireFailure, 'code' | 'note'>): ConnectionFailure {
  const direct = FAILURE_BY_CODE[code] ?? (note ? FAILURE_BY_NOTE[note.key] : undefined)
  if (direct) return direct
  const status = note?.params && 'status' in note.params ? Number(note.params.status) : undefined
  if (status === undefined || !Number.isFinite(status)) return 'other'
  if (status === 500 || (status >= 502 && status < 600)) return 'server_error'
  return FAILURE_BY_STATUS[status] ?? 'provider'
}

const testsGeneration = ({ purposes }: ModelProfile) =>
  purposes.includes('generation') && !purposes.includes('embedding') && !purposes.includes('rerank')
const ARCHITECTURE_KEYS = ['premise', 'worldbuilding', 'charactersArch', 'synopsis'] as const

const RULES: Rules = {
  'generation:begin': ([request]) => request.operation === 'chapter-draft' && !request.batchId ? [using('usedSingleChapter')] : [],
  'generation:begin-batch': () => [using('usedBatchWriting')],
  'editor-inline:begin': ([{ input }]) => [using(input.action === 'batch-instruct' ? 'usedAnnotationRewrite' : 'usedSelectionAi')],
  'review-revision:prepare': ([{ operation }], prepared) =>
    operation !== 'review-chapter' ? [using('usedRevision')] : prepared.context.recheck ?? prepared.context.followUp ? [] : [using('usedReview')],
  'kb:import-planning-text': (_args, result) => result.success ? [using('usedKnowledgeImport')] : [],
  'graph-generation:begin': ([{ input }]) => input.kind === 'plot' ? [using('usedPlotTree')] : [],
  'chapter:reopen': (_args, result) => result.success ? [using('usedReopenFinalized')] : [],
  'cloud-backup:backup': (_args, result) => result.success ? [using('usedCloudBackup')] : [],
  'project:create': (_args, result) => result.success ? [WORK_CHANGED] : [],
  'project:open': (_args, result) => result.success ? [WORK_CHANGED] : [],
  'fs:write-file': (_args, result) => result.success ? [WORK_CHANGED] : [],
  'llm:save-model': ([model], result) => result.success && model.purposes.includes('generation') ? [reaching('model_configured')] : [],
  'llm:test-connection': ([model], result) => {
    if (result.success) return testsGeneration(model) ? [reaching('model_connected')] : []
    return result.failure ? [{ kind: 'connection-failed', failure: connectionFailureOf(result.failure as WireFailure) }] : []
  },
  'db:project-core-commit-generated': ([request], result) =>
    !result.success ? [] : ARCHITECTURE_KEYS.some(key => Boolean(request.data[key]?.trim())) ? [WORK_CHANGED, reaching('architecture_generated')] : [WORK_CHANGED],
  'db:project-core-synopsis-commit': ([request], result) =>
    !result.success ? [] : request.generationRunHandle && request.synopsis.trim() ? [WORK_CHANGED, reaching('architecture_generated')] : [WORK_CHANGED],
  'character-proposal:approve': ([request], result) =>
    result?.batch?.status !== 'approved' ? []
      : result.batch.source.kind === 'generation'
        && result.batch.source.inputKind === 'architecture'
        && (result.appliedGeneratedContent ?? request.selections.some(selection => selection.action !== 'keep-unresolved'))
        ? [WORK_CHANGED, reaching('architecture_generated')]
        : [WORK_CHANGED],
  'character-proposal:resolve-finalized-group': (_args, result) =>
    result && result.action !== 'reject' ? [WORK_CHANGED] : [],
  'db:blueprint-commit-range': ([request], result) =>
    !result.success ? []
      : request.generationRunHandle
        && request.blueprints.length > 0
        && !(typeof request.operationId === 'string'
          && (request.operationId.startsWith('import-blueprints-') || request.operationId.startsWith('infer-finalized-blueprints-')))
        ? [WORK_CHANGED, reaching('blueprint_generated')]
        : [WORK_CHANGED],
  'db:blueprint-commit-missing': (_args, result) => result.success ? [WORK_CHANGED] : [],
  'generation:commit-draft': () => [reaching('first_draft')],
  'db:draft-create': ([draft], result) => result.success && draft.source === 'write' ? [reaching('first_draft')] : [],
  'finalization:commit': (_args, result) => result.committed ? [WORK_CHANGED, reaching('first_finalized')] : [],
}

type UsageListener = (event: UsageEvent) => void

const OBSERVED_HANDLE = Symbol('usage-stats-observed-handle')
type ObservedState = { onEvent: UsageListener | null }
type ObservedHandle = IpcMain['handle'] & { [OBSERVED_HANDLE]?: ObservedState }

export function observeUsage(ipc: Pick<IpcMain, 'handle'>, onEvent: UsageListener): () => void {
  const existing = (ipc.handle as ObservedHandle)[OBSERVED_HANDLE]
  const state: ObservedState = existing ?? { onEvent }
  if (existing) {
    existing.onEvent = onEvent
  } else {
    const register = ipc.handle.bind(ipc)
    const wrapped: ObservedHandle = (channel, listener) => {
      const rule = RULES[channel as keyof ObservedChannels] as ((args: unknown[], result: unknown) => readonly UsageEvent[]) | undefined
      if (!rule) return register(channel, listener)
      register(channel, async (event, ...args: unknown[]) => {
        const result: unknown = await listener(event, ...args)
        const dispatch = state.onEvent
        if (dispatch) ignoreFailureSync(`使用统计没有记下 ${channel}`, () => rule(args, result).forEach(dispatch))
        return result
      })
    }
    wrapped[OBSERVED_HANDLE] = state
    ipc.handle = wrapped
  }
  return () => {
    if (state.onEvent === onEvent) state.onEvent = null
  }
}
