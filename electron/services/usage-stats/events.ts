import type { IpcMain } from 'electron'
import { ignoreFailureSync } from '../../../src/shared/ignore-failure'
import type { WireFailure } from '../../../src/shared/failure'
import type { FinalizationIpcResult } from '../../../electron/services/finalization-service'
import type { AllInvokeChannels, ModelProfile } from '../../../src/shared/ipc-channels'
import type { UsedFeature } from '../../../src/shared/usage-stats'
import { TaskBudgetPreflightError } from '../main-generation-plan'
import type {
  ConnectionFailure,
  GenerationFailureBucket,
  ImportOutcomeKind,
  InlineActionBucket,
  NewcomerStep,
  RevisionOutcomeEvent,
  WeeklyFurthestStage,
} from './state'

export type UsageEvent =
  | { readonly kind: 'used'; readonly feature: UsedFeature }
  | { readonly kind: 'reached'; readonly step: NewcomerStep }
  | { readonly kind: 'connection-failed'; readonly failure: ConnectionFailure }
  | { readonly kind: 'finalized-chapter' }
  | { readonly kind: 'stage'; readonly stage: WeeklyFurthestStage }
  | { readonly kind: 'revision-outcome'; readonly outcome: RevisionOutcomeEvent }
  | { readonly kind: 'inline-action'; readonly action: InlineActionBucket }
  | { readonly kind: 'generation-failed'; readonly failure: GenerationFailureBucket }
  | { readonly kind: 'import-outcome'; readonly outcome: ImportOutcomeKind }
  | { readonly kind: 'work-changed' }

type ObservedChannels = AllInvokeChannels & { 'finalization:commit': { args: unknown[]; return: FinalizationIpcResult } }
type Rules = {
  [Channel in keyof ObservedChannels]?: (
    args: ObservedChannels[Channel]['args'], result: ObservedChannels[Channel]['return'],
  ) => readonly UsageEvent[]
}

const using = (feature: UsedFeature): UsageEvent => ({ kind: 'used', feature })
const reaching = (step: NewcomerStep): UsageEvent => ({ kind: 'reached', step })
const atStage = (stage: WeeklyFurthestStage): UsageEvent => ({ kind: 'stage', stage })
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

const GENERATION_FAILURE_CHANNELS: ReadonlySet<string> = new Set([
  'generation:begin',
  'generation:execute',
  'generation:retry-draft-short-outline',
  'generation:begin-batch',
  'generation:prepare-draft-context',
  'generation:commit-draft',
  'editor-inline:begin',
  'editor-inline:execute',
  'review-revision:prepare',
  'review-revision:commit-review',
  'review-revision:commit-revision',
  'graph-generation:begin',
  'graph-generation:execute',
  'finalization-generation:begin',
  'finalization-generation:execute',
  'finalization-generation:commit',
  'import-generation:execute',
  'legacy-roster:begin',
  'legacy-roster:execute',
])

const IGNORED_FAILURE_PATTERN = /^(?:GENERATION_CANCELLED|CANCELLED|ABORT_ERR|AbortError|GENERATION_GRAPH_STATE_CHECK_NOTHING_NEW|GENERATION_GRAPH_POSTPROCESS_PENDING)$/i
const CONTEXT_OVERFLOW_PATTERN = /TASK_BUDGET_SCOPE_SPLIT_REQUIRED|TASK_BUDGET_CAPACITY_CONFLICT|TASK_BUDGET_SPLIT_REQUIRED|GENERATION_CONTEXT_LENGTH_EXCEEDED|PROMPT_BUDGET_EXHAUSTED|GENERATION_INPUT_CAPACITY_EXCEEDED|PLOT_TREE_INPUT_LIMIT|PLOT_TREE_SOURCE_LIMIT/i
const SOURCE_CHANGED_PATTERN = /SOURCE_DRAFT_CHANGED|GENERATION_SOURCE_CHANGED|GENERATION_MODEL_CHANGED|GENERATION_IMPORT_MODEL_CHANGED|GENERATION_REVIEW_SOURCE_CHANGED|GENERATION_FINALIZED_SOURCE_NOT_CURRENT|GENERATION_PROJECT_SESSION_STALE|EDITOR_INLINE_SOURCE_CHANGED|FINALIZATION_GENERATION_SOURCE_CHANGED/i
const NETWORK_PATTERN = /NETWORK_ERROR|CONNECTION_TIMED_OUT|CONNECTION_REFUSED|CONNECTION_HOST_NOT_FOUND|CONNECTION_INTERRUPTED|CONNECTION_CERTIFICATE_INVALID|CONNECTION_REDIRECTED|PROXY_UNREACHABLE|PROXY_LOGIN_REQUIRED|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|UND_ERR_|FETCH_FAILED|DEADLINE_EXHAUSTED/i
const RATE_LIMIT_PATTERN = /RATE_LIMIT|QUOTA_EXCEEDED|ROOT_BUDGET_EXHAUSTED|ATTEMPT_BUDGET_EXHAUSTED|REQUESTED_TOKEN_BUDGET_EXHAUSTED/i
const AUTH_ENDPOINT_PATTERN = /GENERATION_PROVIDER_AUTH_FAILED|MODEL_NOT_FOUND|MODEL_ENDPOINT_INVALID|MODEL_OUTPUT_LIMIT_INVALID|LLM_MODEL_CONFIG_CORRUPT|GENERATION_MODEL_REQUIRED/i
const PARSE_CONTRACT_PATTERN = /GENERATION_OUTPUT_CONTRACT_INVALID|GENERATION_SEMANTIC_TASK_INVALID|GENERATION_PROMPT_INVALID|ARTIFACT_SNAPSHOT_CONFLICT|PARSE_FAILED|INVALID_JSON|STRUCTURED_OUTPUT/i

export function generationFailureBucketOf(
  codeOrMessage: string | null | undefined,
  options?: { httpStatus?: number; finishReason?: string | null },
): GenerationFailureBucket | null {
  const finish = options?.finishReason?.trim().toLowerCase() ?? ''
  if (finish === 'cancelled') return null
  const text = codeOrMessage?.trim() ?? ''
  if (text && IGNORED_FAILURE_PATTERN.test(text)) return null
  if (finish === 'length' || finish === 'max_tokens' || finish === 'max_output_tokens') return 'context_overflow'
  if (CONTEXT_OVERFLOW_PATTERN.test(text)) return 'context_overflow'
  if (SOURCE_CHANGED_PATTERN.test(text)) return 'source_changed'
  if (NETWORK_PATTERN.test(text)) return 'timeout_or_network'
  if (RATE_LIMIT_PATTERN.test(text) || options?.httpStatus === 429 || options?.httpStatus === 402) return 'rate_limit_or_quota'
  if (AUTH_ENDPOINT_PATTERN.test(text) || (options?.httpStatus !== undefined && [401, 403, 404, 405].includes(options.httpStatus))) return 'auth_or_endpoint'
  if (PARSE_CONTRACT_PATTERN.test(text)) return 'parse_or_contract'
  return 'other'
}

function generationFailureFromError(error: unknown): GenerationFailureBucket | null {
  if (error instanceof TaskBudgetPreflightError) return 'context_overflow'
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : null
  const name = typeof record?.name === 'string' ? record.name : ''
  if (IGNORED_FAILURE_PATTERN.test(name)) return null
  const code = typeof record?.code === 'string' ? record.code : ''
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return generationFailureBucketOf(code || message)
}

function generationFailureFromResult(result: unknown): GenerationFailureBucket | null {
  if (!result || typeof result !== 'object') return null
  const record = result as Record<string, unknown>
  const run = record.run && typeof record.run === 'object' ? record.run as Record<string, unknown> : null
  const outcome = record.outcome && typeof record.outcome === 'object' ? record.outcome as Record<string, unknown> : null
  const status = typeof run?.status === 'string' ? run.status : typeof record.status === 'string' ? record.status : undefined
  const finishReason = typeof outcome?.finishReason === 'string' ? outcome.finishReason : undefined
  if (status === 'cancelled' || finishReason === 'cancelled') return null
  if (status !== 'failed') return null
  const receipt = outcome?.receipt && typeof outcome.receipt === 'object' ? outcome.receipt as Record<string, unknown> : null
  const diagnostics = receipt?.diagnostics && typeof receipt.diagnostics === 'object' ? receipt.diagnostics as Record<string, unknown> : null
  const budgetDiagnostics = Array.isArray(run?.budgetDiagnostics) ? run.budgetDiagnostics as Record<string, unknown>[] : []
  const lastDiagnosticCode = typeof budgetDiagnostics.at(-1)?.failureCode === 'string' ? budgetDiagnostics.at(-1)!.failureCode as string : undefined
  const ledger = run?.ledger && typeof run.ledger === 'object' ? run.ledger as Record<string, unknown> : null
  const failureCode = (typeof receipt?.failureCode === 'string' ? receipt.failureCode : undefined)
    ?? lastDiagnosticCode
    ?? (typeof ledger?.blockedCode === 'string' ? ledger.blockedCode : undefined)
    ?? (typeof diagnostics?.errorCode === 'string' ? diagnostics.errorCode : undefined)
    ?? (typeof diagnostics?.causeCode === 'string' ? diagnostics.causeCode : undefined)
  const httpStatus = typeof diagnostics?.httpStatus === 'number' ? diagnostics.httpStatus : undefined
  return generationFailureBucketOf(failureCode, { httpStatus, finishReason })
}

const INLINE_ACTION_MAP: Readonly<Record<string, InlineActionBucket>> = {
  refine: 'polish',
  expand: 'expand',
  condense: 'condense',
  continue: 'continue',
  dialogue: 'rewrite',
  instruct: 'rewrite',
  'batch-instruct': 'rewrite',
}

const testsGeneration = ({ purposes }: ModelProfile) =>
  purposes.includes('generation') && !purposes.includes('embedding') && !purposes.includes('rerank')
const ARCHITECTURE_KEYS = ['premise', 'worldbuilding', 'charactersArch', 'synopsis'] as const

const RULES: Rules = {
  'generation:begin': ([request]) => {
    if (request.operation === 'chapter-draft' && !request.batchId) return [using('usedSingleChapter')]
    if (request.operation === 'infer-finalized-blueprints') return [using('used_blueprint_inference')]
    return []
  },
  'generation:begin-batch': () => [using('usedBatchWriting')],
  'editor-inline:begin': ([{ input }]) => {
    const events: UsageEvent[] = [using(input.action === 'batch-instruct' ? 'usedAnnotationRewrite' : 'usedSelectionAi')]
    const bucket = INLINE_ACTION_MAP[input.action]
    if (bucket) events.push({ kind: 'inline-action', action: bucket })
    return events
  },
  'review-revision:prepare': ([{ operation }], prepared) =>
    operation !== 'review-chapter' ? [using('usedRevision')] : prepared.context.recheck ?? prepared.context.followUp ? [] : [using('usedReview')],
  'db:revision-merge': (_args, result) =>
    result.success && !result.receipt?.idempotent ? [{ kind: 'revision-outcome', outcome: 'applied' }] : [],
  'db:revision-mark-discarded': (_args, result) =>
    result.success ? [{ kind: 'revision-outcome', outcome: 'discarded' }] : [],
  'kb:import-planning-text': (_args, result) => result.success ? [using('usedKnowledgeImport')] : [],
  'graph-generation:begin': ([{ input }]) => {
    if (input.kind === 'plot') return [using('usedPlotTree')]
    if (input.kind === 'continuity') return [using('used_continuity_check')]
    if (input.kind === 'plan') return [using('used_foreshadowing')]
    return []
  },
  'db:narrative-thread-plan-create': (_args, result) => result.success ? [using('used_foreshadowing')] : [],
  'db:narrative-thread-plan-update': (_args, result) => result.success ? [using('used_foreshadowing')] : [],
  'db:narrative-thread-event-confirm': (_args, result) => result.success ? [using('used_foreshadowing')] : [],
  'db:narrative-thread-assignment-set': (_args, result) => result.success ? [using('used_foreshadowing')] : [],
  'finalization-generation:begin': ([request]) => request.refreshMode === true ? [using('used_postprocess_regen')] : [],
  'chapter:reopen': (_args, result) => result.success ? [using('usedReopenFinalized')] : [],
  'cloud-backup:backup': (_args, result) => result.success ? [using('usedCloudBackup')] : [],
  'project:create': (_args, result) => result.success ? [WORK_CHANGED] : [],
  'project:open': (_args, result) => result.success ? [WORK_CHANGED] : [],
  'project:save': (_args, result) => result.success ? [atStage('setup')] : [],
  'project:update-config': (_args, result) => result.success ? [atStage('setup')] : [],
  'fs:write-file': (_args, result) => result.success ? [WORK_CHANGED] : [],
  'llm:save-model': ([model], result) => result.success && model.purposes.includes('generation') ? [reaching('model_configured')] : [],
  'llm:test-connection': ([model], result) => {
    if (result.success) return testsGeneration(model) ? [reaching('model_connected')] : []
    return result.failure ? [{ kind: 'connection-failed', failure: connectionFailureOf(result.failure as WireFailure) }] : []
  },
  'dialog:select-novel-files': ([request], result) => {
    if (!result?.success) return []
    const purpose = typeof request === 'string' ? request : request?.purpose
    if (purpose === 'reference') return [WORK_CHANGED, reaching('first_project_imitation')]
    if (purpose === 'author-manuscript') return [WORK_CHANGED, reaching('first_project_manuscript')]
    return []
  },
  'db:import-run-prepare-inspection': ([request], result) => {
    if (!result.success) return []
    return [WORK_CHANGED, reaching(request.purpose === 'reference' ? 'first_project_imitation' : 'first_project_manuscript')]
  },
  'db:import-run-start-resume': (_args, result) => {
    const purpose = result.success ? result.start?.run.purpose : undefined
    if (!purpose) return []
    return [WORK_CHANGED, reaching(purpose === 'reference' ? 'first_project_imitation' : 'first_project_manuscript')]
  },
  'db:import-run-complete': (_args, result) => result.success ? [WORK_CHANGED, { kind: 'import-outcome', outcome: 'completed' }] : [],
  'db:import-run-fail': (_args, result) => result.success ? [{ kind: 'import-outcome', outcome: 'failed_or_abandoned' }] : [],
  'db:import-run-cancel-at-boundary': (_args, result) => result.success ? [{ kind: 'import-outcome', outcome: 'failed_or_abandoned' }] : [],
  'db:import-run-request-cancel': (_args, result) => result.success ? [{ kind: 'import-outcome', outcome: 'failed_or_abandoned' }] : [],
  'db:draft-import-finalized-batch': (_args, result) =>
    result.success ? [WORK_CHANGED, reaching('first_project_manuscript'), { kind: 'import-outcome', outcome: 'completed' }] : [],
  'db:project-core-update': (_args, result) => result.success ? [atStage('setup')] : [],
  'db:project-core-commit-generated': ([request], result) => {
    if (!result.success) return []
    const stage: WeeklyFurthestStage = request.data.charactersArch?.trim() ? 'characters' : 'outline'
    return ARCHITECTURE_KEYS.some(key => Boolean(request.data[key]?.trim()))
      ? [WORK_CHANGED, atStage(stage), reaching('architecture_generated')]
      : [WORK_CHANGED]
  },
  'db:project-core-synopsis-commit': ([request], result) =>
    !result.success ? [] : request.generationRunHandle && request.synopsis.trim() ? [WORK_CHANGED, atStage('outline'), reaching('architecture_generated')] : [WORK_CHANGED],
  'character-proposal:approve': ([request], result) =>
    result?.batch?.status !== 'approved' ? []
      : result.batch.source.kind === 'generation'
        && result.batch.source.inputKind === 'architecture'
        && (result.appliedGeneratedContent ?? request.selections.some(selection => selection.action !== 'keep-unresolved'))
        ? [WORK_CHANGED, atStage('characters'), reaching('architecture_generated')]
        : [WORK_CHANGED, atStage('characters')],
  'db:character-roster-commit': (_args, result) => result.success ? [atStage('characters')] : [],
  'db:blueprint-commit-range': ([request], result) => {
    if (!result.success) return []
    const isInfer = typeof request.operationId === 'string' && request.operationId.startsWith('infer-finalized-blueprints-')
    const isImport = typeof request.operationId === 'string' && request.operationId.startsWith('import-blueprints-')
    const events: UsageEvent[] = [WORK_CHANGED]
    if (request.blueprints.length > 0) events.push(atStage('blueprint'))
    if (isInfer) events.push(using('used_blueprint_inference'))
    if (request.generationRunHandle && request.blueprints.length > 0 && !isImport && !isInfer) {
      events.push(reaching('blueprint_generated'))
    }
    return events
  },
  'db:blueprint-commit-missing': (_args, result) =>
    result.success ? [WORK_CHANGED, using('used_blueprint_inference')] : [],
  'db:blueprint-upsert': (_args, result) => result.success ? [atStage('blueprint')] : [],
  'generation:commit-draft': () => [atStage('draft'), reaching('first_draft')],
  'db:draft-create': ([draft], result) => result.success && draft.source === 'write' ? [atStage('draft'), reaching('first_draft')] : [],
  'finalization:commit': (_args, result) => result.committed ? [WORK_CHANGED, { kind: 'finalized-chapter' }, reaching('first_finalized')] : [],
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
      const observesGenerationFailure = GENERATION_FAILURE_CHANNELS.has(channel)
      if (!rule && !observesGenerationFailure) return register(channel, listener)
      register(channel, async (event, ...args: unknown[]) => {
        let result: unknown
        try {
          result = await listener(event, ...args)
        } catch (error) {
          const dispatch = state.onEvent
          if (dispatch && observesGenerationFailure) {
            ignoreFailureSync(`使用统计没有记下 ${channel} 失败`, () => {
              const bucket = generationFailureFromError(error)
              if (bucket) dispatch({ kind: 'generation-failed', failure: bucket })
            })
          }
          throw error
        }
        const dispatch = state.onEvent
        if (dispatch) {
          if (rule) ignoreFailureSync(`使用统计没有记下 ${channel}`, () => rule(args, result).forEach(dispatch))
          if (observesGenerationFailure) {
            ignoreFailureSync(`使用统计没有记下 ${channel} 结果失败`, () => {
              const bucket = generationFailureFromResult(result)
              if (bucket) dispatch({ kind: 'generation-failed', failure: bucket })
            })
          }
        }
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
