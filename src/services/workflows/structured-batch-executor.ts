import {
  GenerationAttemptError,
  TerminalProviderFailureError,
  GenerationHarnessError,
  PromptBudgetExceededError,
  type GenerationAttemptReceipt,
  type GenerationSession,
  type GenerationTask,
} from '../generation/generation-harness'
import { transportTimedOut, type TerminalProviderFailureCode } from '../../shared/generation-contract'
import { structuredContractDiagnostic } from '../../shared/structured-contract-diagnostic'
import type { WritingLanguage } from '../../shared/writing-language'
import { errorCodeOf, isRegisteredErrorCode } from '../../i18n/app-errors'
import { failureCode, failureOf, note, type AuthorNote, type Failure } from '../../shared/failure'
import { isWorkflowCancellation, WorkflowCancelledError } from './workflow-cancellation'
import {
  buildStructuredSyntaxRepairTask,
  isRepairableDirectJsonSyntaxFailure,
  preservesStructuredJsonEvidence,
  recoverStructuredJsonPunctuation,
} from './structured-syntax-repair'

export type StructuredItemKey = string | number

export interface StructuredBatchContract<TInput, TOutput> {
  buildTask(input: {
    items: readonly TInput[]
    validatedPrefix: readonly TOutput[]
  }): GenerationTask
  buildCompactSingleTask?(input: {
    item: TInput
    validatedPrefix: readonly TOutput[]
    diagnostic?: { code: string; path: string; field: string }
  }): GenerationTask
  inputKey(input: TInput): StructuredItemKey
  outputKey(output: TOutput): StructuredItemKey
  decode(content: string, items: readonly TInput[]): readonly TOutput[]
  validateItem(output: TOutput): string | undefined
  syntaxRepairContract?(input: {
    items: readonly TInput[]
    validatedPrefix: readonly TOutput[]
  }): string
}

export type StructuredGenerationFailureReason =
  | 'server_error'
  | 'authentication'
  | 'no_balance'
  | 'safety'
  | 'cancelled'
  | 'deadline'
  | 'reasoning_limit'
  | 'context_length'
  | 'unknown'

const TERMINAL_FAILURE_REASONS: Readonly<Record<TerminalProviderFailureCode, StructuredGenerationFailureReason>> = {
  GENERATION_CONTEXT_LENGTH_EXCEEDED: 'context_length',
  GENERATION_PROVIDER_AUTH_FAILED: 'authentication',
  GENERATION_PROVIDER_NO_BALANCE: 'no_balance',
  GENERATION_REASONING_LIMIT_EXCEEDED: 'reasoning_limit',
}

const PRE_DISPATCH_PROMPT_BUDGET_ERROR_CODES: ReadonlySet<string> = new Set([
  'PROMPT_BUDGET_EXHAUSTED',
])

const POST_DISPATCH_CONTEXT_LENGTH_ERROR_CODES: ReadonlySet<string> = new Set([
  'GENERATION_CONTEXT_LENGTH_EXCEEDED',
  'LLM_CONTEXT_LENGTH_EXCEEDED',
])

function isPreDispatchPromptBudgetError(error: unknown): boolean {
  if (error instanceof PromptBudgetExceededError) return true
  if (error instanceof GenerationHarnessError) {
    return error.code === 'PROMPT_BUDGET_EXHAUSTED'
  }
  const code = errorCodeOf(error)
  return code !== undefined && PRE_DISPATCH_PROMPT_BUDGET_ERROR_CODES.has(code)
}

function isPostDispatchContextLengthError(error: unknown): boolean {
  if (error instanceof TerminalProviderFailureError) {
    return error.code === 'GENERATION_CONTEXT_LENGTH_EXCEEDED'
  }
  if (error instanceof GenerationAttemptError) {
    return error.receipt.failureCode === 'GENERATION_CONTEXT_LENGTH_EXCEEDED'
  }
  const code = errorCodeOf(error)
  return code !== undefined && POST_DISPATCH_CONTEXT_LENGTH_ERROR_CODES.has(code)
}

function resolveBudgetSplitPoint(
  error: unknown,
  itemCount: number,
  allowPostDispatchContextLengthSplit: boolean,
): number | null {
  if (itemCount <= 1) return null
  if (
    isPreDispatchPromptBudgetError(error)
    || (allowPostDispatchContextLengthSplit && isPostDispatchContextLengthError(error))
  ) {
    return Math.floor(itemCount / 2)
  }
  const match = error instanceof Error ? /TASK_BUDGET_SCOPE_SPLIT_REQUIRED:(\d+)(?:\b|$)/u.exec(error.message) : null
  const selected = match ? Number(match[1]) : 0
  return Number.isSafeInteger(selected) && selected > 0 && selected < itemCount ? selected : null
}

export interface StructuredBatchLimits {
  maxBatchItems: number
  maxCompactSingleFallbacks?: number
}

export interface StructuredBatchReceipt {
  calls: number
  splitCount: number
  requestedTokens: number
  attempts: readonly GenerationAttemptReceipt[]
  acceptedArtifacts: readonly { artifact: GenerationAttemptReceipt['visibleArtifact']; itemKeys: readonly StructuredItemKey[] }[]
  compactSingleFallbackCount?: number
}

export interface StructuredBatchFailure {
  code: 'generation_failed' | 'invalid_output' | 'limit_exceeded' | 'cancelled' | 'deadline'
  failure: Failure
  detail?: string
  reason?: StructuredGenerationFailureReason
    | 'missing_item'
    | 'duplicate_item'
    | 'unexpected_item'
    | 'invalid_item'
    | 'malformed_output'
    | 'output_limit'
    | 'max_calls'
    | 'max_requested_tokens'
    | 'root_budget'
    | 'invalid_limit'
  diagnostic?: {
    code: string
    path: string
    field: string
    actualCharacters?: number
    maxCharacters?: number
  }
  terminal?: TerminalProviderFailureError | WorkflowCancelledError
}

export type StructuredBatchResult<TOutput> =
  | {
      ok: true
      items: readonly TOutput[]
      receipt: StructuredBatchReceipt
    }
  | {
      ok: false
      validatedItems: readonly TOutput[]
      failure: StructuredBatchFailure
      receipt: StructuredBatchReceipt
    }

export interface StructuredBatchExecutor<TInput, TOutput> {
  execute(input: {
    items: readonly TInput[]
    batches?: readonly (readonly TInput[])[]
    limits: StructuredBatchLimits
    initialCompactSingleKeys?: readonly StructuredItemKey[]
    signal?: AbortSignal
  }): Promise<StructuredBatchResult<TOutput>>
}

const CANCELLED = note('生成已取消', 'Generation was cancelled.', '生成をキャンセルしました。')
const OUTPUT_TOO_LONG = note('内容太长写不下。请到设置调大最大输出，或换个模型。', 'Too long for the model. In Settings, raise its max output or use another model.', '長すぎて書ききれません。設定で最大出力を増やすか、別のモデルを使ってください。')
const ITEM_INVALID = note('模型返回的内容格式不对', 'The model returned content in the wrong format.', '生成した項目が所定の形式に合っていません。')
const GENERATION_FAILED = note('模型请求失败，请重试。', 'The model request failed. Try again.', 'モデルへのリクエストが失敗しました。もう一度お試しください。')
const DEADLINE = note('生成超过了时限，请重试。', 'Generation ran past its time limit. Try again.', '生成の制限時間を超えました。もう一度お試しください。')
const INTERNAL = note('应用内部出错，这次没有生成，请重试。', 'An internal app error stopped this generation. Try again.', 'アプリ内部のエラーのため、生成できませんでした。もう一度お試しください。')

function incompleteReplyNote(reason: StructuredGenerationFailureReason): AuthorNote {
  if (reason === 'cancelled') return CANCELLED
  if (reason === 'server_error') return GENERATION_FAILED
  return note('模型的回复没有正常结束，请重试。', "The model's reply did not finish normally. Try again.", 'モデルの応答が正常に終わりませんでした。もう一度お試しください。')
}

export type StructuredBatchLengthRecoveryEvent<TInput> =
  | { kind: 'split'; items: readonly TInput[]; splitAt: number; validatedCount: number }
  | { kind: 'compact-single'; item: TInput; validatedCount: number }
  | { kind: 'single-exhausted'; item: TInput; validatedCount: number }

export function createStructuredBatchExecutor<TInput, TOutput>(dependencies: {
  contract: StructuredBatchContract<TInput, TOutput>
  session: Pick<GenerationSession, 'complete'>
  writingLanguage: WritingLanguage
  allowPostDispatchContextLengthSplit?: boolean
  allowPostDispatchIncompleteRetry?: boolean
  onBeforePostDispatchLengthRecovery?: (
    event: StructuredBatchLengthRecoveryEvent<TInput>,
  ) => Promise<'continue' | 'continue-fresh-run' | 'retry-normal-fresh-run' | 'handoff' | 'stop'>
  onAttempt?: (receipt: GenerationAttemptReceipt) => void
}): StructuredBatchExecutor<TInput, TOutput> {
  const { contract, session, writingLanguage } = dependencies
  const allowPostDispatchContextLengthSplit = dependencies.allowPostDispatchContextLengthSplit ?? true
  const allowPostDispatchIncompleteRetry = dependencies.allowPostDispatchIncompleteRetry ?? true

  class ExecutionFailure extends Error {
    constructor(readonly failure: StructuredBatchFailure) {
      super(failure.code)
    }
  }
  const receiptStop = (receipt: GenerationAttemptReceipt, detail?: string): StructuredBatchFailure | undefined => {
    const code = receipt.failureCode
    if (code === 'ROOT_BUDGET_EXHAUSTED') return { code: 'deadline', reason: 'deadline', failure: { code, note: DEADLINE } }
    if (code === 'GENERATION_STORAGE_FAILED') return { code: 'generation_failed', reason: 'server_error', failure: { code } }
    if (!detail) return undefined
    if ((!code || code === 'NETWORK_ERROR' || code === 'GENERATION_PROVIDER_FAILED') && transportTimedOut(receipt.diagnostics)) {
      return { detail, code: 'deadline', reason: 'deadline', failure: { note: DEADLINE } }
    }
    if (code === 'NETWORK_ERROR') return { detail, code: 'generation_failed', reason: 'server_error', failure: { code } }
    return undefined
  }

  return {
    async execute(input) {
      const attemptReceipts: GenerationAttemptReceipt[] = []
      const acceptedArtifacts: { artifact: GenerationAttemptReceipt['visibleArtifact']; itemKeys: readonly StructuredItemKey[] }[] = []
      const receipt: StructuredBatchReceipt = {
        calls: 0,
        splitCount: 0,
        requestedTokens: 0,
        attempts: attemptReceipts,
        acceptedArtifacts,
        compactSingleFallbackCount: 0,
      }
      const validated: TOutput[] = []
      let repairUsed = false
      const compactFallbackKeys = new Set<StructuredItemKey>()
      const normalFreshRetryKeys = new Set<StructuredItemKey>()
      const recordAttempt = (attempt: GenerationAttemptReceipt): void => {
        attemptReceipts.push(attempt)
        receipt.calls = attemptReceipts.length
        receipt.requestedTokens += attempt.budget.requestedOutputTokens
        dependencies.onAttempt?.(attempt)
      }
      const splitBatch = async (
        items: readonly TInput[],
        splitAt: number,
      ): Promise<void> => {
        receipt.splitCount += 1
        await executeBatch(items.slice(0, splitAt))
        await executeBatch(items.slice(splitAt))
      }
      const trySplitOnBudgetError = async (
        error: unknown,
        items: readonly TInput[],
        resetRepair: boolean,
      ): Promise<boolean> => {
        const splitAt = resolveBudgetSplitPoint(
          error,
          items.length,
          allowPostDispatchContextLengthSplit,
        )
        if (splitAt === null) return false
        if (error instanceof TerminalProviderFailureError || error instanceof GenerationAttemptError) {
          recordAttempt(error.receipt)
        }
        if (resetRepair) repairUsed = false
        await splitBatch(items, splitAt)
        return true
      }

      if (!Number.isInteger(input.limits.maxBatchItems) || input.limits.maxBatchItems < 1) {
        return {
          ok: false,
          validatedItems: [],
          failure: {
            code: 'limit_exceeded',
            reason: 'invalid_limit',
            failure: { note: INTERNAL },
            detail: `maxBatchItems=${input.limits.maxBatchItems}`,
          },
          receipt,
        }
      }
      const maxCompactSingleFallbacks = input.limits.maxCompactSingleFallbacks ?? 0
      if (!Number.isInteger(maxCompactSingleFallbacks) || maxCompactSingleFallbacks < 0) {
        return {
          ok: false,
          validatedItems: [],
          failure: {
            code: 'limit_exceeded',
            reason: 'invalid_limit',
            failure: { note: INTERNAL },
            detail: `maxCompactSingleFallbacks=${maxCompactSingleFallbacks}`,
          },
          receipt,
        }
      }

      const executeBatch = async (
        items: readonly TInput[],
        compact?: { diagnostic?: { code: string; path: string; field: string } },
      ): Promise<void> => {
        if (input.signal?.aborted) {
          throw new ExecutionFailure({
            code: 'cancelled',
            reason: 'cancelled',
            failure: { note: CANCELLED },
          })
        }
        let builtTask: GenerationTask
        if (compact) {
          try {
            builtTask = contract.buildCompactSingleTask!({
              item: items[0]!,
              validatedPrefix: [...validated],
              ...(compact.diagnostic ? { diagnostic: compact.diagnostic } : {}),
            })
          } catch {
            throw new ExecutionFailure({
              code: 'invalid_output',
              reason: 'invalid_item',
              failure: { note: INTERNAL },
              detail: 'buildCompactSingleTask threw',
            })
          }
        } else {
          builtTask = contract.buildTask({
            items: [...items],
            validatedPrefix: [...validated],
          })
        }
        const reasoningStage = builtTask.reasoningStage ?? 'planning'
        const explicitOutputEstimateStage = builtTask.budgetDemand?.kind === 'structured-items'
          ? builtTask.budgetDemand.outputEstimateStage
          : undefined
        const outputEstimateStage = explicitOutputEstimateStage
          ?? (reasoningStage === 'extraction' ? 'planning' as const : undefined)
        const task = {
          ...builtTask,
          reasoningStage,
          budgetDemand: {
            kind: 'structured-items' as const,
            writingLanguage,
            requestedItems: items.length,
            ...(outputEstimateStage ? { outputEstimateStage } : {}),
          },
        }
        if (task.output !== 'structured-data') {
          throw new ExecutionFailure({
            code: 'invalid_output',
            reason: 'invalid_item',
            failure: { note: INTERNAL },
            detail: `${compact ? 'buildCompactSingleTask' : 'buildTask'} output=${task.output}`,
          })
        }

        let outcome: Awaited<ReturnType<GenerationSession['complete']>>
        try {
          outcome = await session.complete(task, { signal: input.signal })
        } catch (error) {
          if (await trySplitOnBudgetError(error, items, false)) return
          throw error
        }
        recordAttempt(outcome.receipt)
        if (input.signal?.aborted) {
          throw new ExecutionFailure({
            code: 'cancelled',
            reason: 'cancelled',
            failure: { note: CANCELLED },
          })
        }
        const singleItemKey = items.length === 1 ? contract.inputKey(items[0]!) : undefined
        const canUseCompactFallback = (
          items.length === 1
          && singleItemKey !== undefined
          && Boolean(contract.buildCompactSingleTask)
          && !compactFallbackKeys.has(singleItemKey)
          && compactFallbackKeys.size < maxCompactSingleFallbacks
        )
        const runCompactFallback = async (
          diagnostic?: { code: string; path: string; field: string },
        ): Promise<void> => {
          compactFallbackKeys.add(singleItemKey!)
          receipt.compactSingleFallbackCount = compactFallbackKeys.size
          await executeBatch(items, { ...(diagnostic ? { diagnostic } : {}) })
        }
        const recoverFromLengthSplit = async (): Promise<void> => {
          const midpoint = Math.floor(items.length / 2)
          const action = await dependencies.onBeforePostDispatchLengthRecovery?.({
            kind: 'split',
            items: [...items],
            splitAt: midpoint,
            validatedCount: validated.length,
          }) ?? 'continue'
          if (action === 'handoff') {
            throw new ExecutionFailure({
              code: 'limit_exceeded',
              reason: 'output_limit',
              failure: { note: OUTPUT_TOO_LONG },
            })
          }
          if (action === 'stop') {
            throw new ExecutionFailure({
              code: 'limit_exceeded',
              reason: 'output_limit',
              failure: { note: OUTPUT_TOO_LONG },
            })
          }
          receipt.splitCount += 1
          await executeBatch(items.slice(0, midpoint))
          await executeBatch(items.slice(midpoint))
        }
        const recoverFromLengthSingle = async (): Promise<void> => {
          if (canUseCompactFallback) {
            const action = await dependencies.onBeforePostDispatchLengthRecovery?.({
              kind: 'compact-single',
              item: items[0]!,
              validatedCount: validated.length,
            }) ?? 'continue'
            if (action === 'handoff' || action === 'stop') {
              throw new ExecutionFailure({
                code: 'limit_exceeded',
                reason: 'output_limit',
                failure: { note: OUTPUT_TOO_LONG },
              })
            }
            if (action === 'retry-normal-fresh-run') {
              repairUsed = false
              if (!normalFreshRetryKeys.has(singleItemKey!)) {
                normalFreshRetryKeys.add(singleItemKey!)
                await executeBatch(items)
                return
              }
            }
            if (action === 'continue-fresh-run') repairUsed = false
            await runCompactFallback()
            return
          }
          if (input.items.length > 1) {
            await dependencies.onBeforePostDispatchLengthRecovery?.({
              kind: 'single-exhausted',
              item: items[0]!,
              validatedCount: validated.length,
            })
            throw new ExecutionFailure({
              code: 'limit_exceeded',
              reason: 'output_limit',
              failure: { note: OUTPUT_TOO_LONG },
            })
          }
          throw new ExecutionFailure({
            code: 'limit_exceeded',
            reason: 'output_limit',
            failure: { note: OUTPUT_TOO_LONG },
          })
        }
        if (outcome.status === 'incomplete') {
          const stop = receiptStop(outcome.receipt, outcome.finishReason === 'error' ? 'finishReason=error' : undefined)
          if (stop) throw new ExecutionFailure(stop)
          if (outcome.finishReason !== 'length') {
            const reason: StructuredGenerationFailureReason = outcome.finishReason === 'content_filter'
              ? 'safety'
              : outcome.finishReason === 'cancelled'
                ? 'cancelled'
                : outcome.finishReason === 'error'
                  ? 'server_error'
                  : 'unknown'
            throw new ExecutionFailure({
              code: reason === 'cancelled' ? 'cancelled' : 'generation_failed',
              reason,
              failure: { note: incompleteReplyNote(reason) },
              detail: `finishReason=${outcome.finishReason}`,
            })
          }
          if (allowPostDispatchIncompleteRetry) {
            if (items.length > 1) {
              await recoverFromLengthSplit()
              return
            }
            if (items.length === 1) {
              await recoverFromLengthSingle()
              return
            }
          }
          throw new ExecutionFailure({
            code: 'limit_exceeded',
            reason: 'output_limit',
            failure: { note: OUTPUT_TOO_LONG },
          })
        }

        let candidateReceipt = outcome.receipt
        let candidateContent = recoverStructuredJsonPunctuation(outcome.content)
        let syntaxRepairApplied = false
        if (isRepairableDirectJsonSyntaxFailure(candidateContent)) {
          const originalContract = task.messages
            .map(message => `[${message.role}]\n${message.content}`)
            .join('\n\n')
          let repairContract: string
          try {
            repairContract = contract.syntaxRepairContract?.({ items: [...items], validatedPrefix: [...validated] }) ?? originalContract
          } catch {
            throw new ExecutionFailure({
              code: 'invalid_output',
              reason: 'malformed_output',
              failure: { note: INTERNAL },
              detail: 'syntaxRepairContract threw',
            })
          }
          if (!repairUsed) {
            repairUsed = true
            syntaxRepairApplied = true
            let repaired: Awaited<ReturnType<GenerationSession['complete']>>
            try {
              repaired = await session.complete(
                buildStructuredSyntaxRepairTask(task, repairContract, outcome.content, writingLanguage),
                { signal: input.signal },
              )
            } catch (error) {
              if (await trySplitOnBudgetError(error, items, true)) return
              throw error
            }
            recordAttempt(repaired.receipt)
            if (input.signal?.aborted || repaired.finishReason === 'cancelled') {
              throw new ExecutionFailure({
                code: 'cancelled',
                reason: 'cancelled',
                failure: { note: CANCELLED },
              })
            }
            if (repaired.status === 'incomplete') {
              const stop = receiptStop(repaired.receipt, repaired.finishReason === 'error' ? 'syntaxRepair finishReason=error' : undefined)
              if (stop) throw new ExecutionFailure(stop)
              if (repaired.finishReason === 'length') {
                if (allowPostDispatchIncompleteRetry) {
                  if (items.length > 1) {
                    await recoverFromLengthSplit()
                    return
                  }
                  if (items.length === 1) {
                    await recoverFromLengthSingle()
                    return
                  }
                }
                throw new ExecutionFailure({
                  code: 'limit_exceeded',
                  reason: 'output_limit',
                  failure: { note: OUTPUT_TOO_LONG },
                })
              }
              const repairReason: StructuredGenerationFailureReason = repaired.finishReason === 'content_filter'
                ? 'safety'
                : repaired.finishReason === 'error'
                  ? 'server_error'
                  : 'unknown'
              throw new ExecutionFailure({
                code: 'generation_failed',
                reason: repairReason,
                failure: { note: note('修正格式时模型的回复没有正常结束，请重试。', "The model's reply did not finish normally while fixing the format. Try again.", '形式の修正中にモデルの応答が正常に終わりませんでした。もう一度お試しください。') },
                detail: `syntaxRepair finishReason=${repaired.finishReason}`,
              })
            }
            if (!preservesStructuredJsonEvidence(candidateContent, repaired.content)) {
              if (items.length > 1) {
                const midpoint = Math.floor(items.length / 2)
                receipt.splitCount += 1
                await executeBatch(items.slice(0, midpoint))
                await executeBatch(items.slice(midpoint))
                return
              }
              throw new ExecutionFailure({
                code: 'invalid_output',
                reason: 'malformed_output',
                failure: { note: note('修正格式时改动了内容，已放弃这次修正，请重试。', 'Fixing the format changed the content, so the fix was discarded. Try again.', '構文の修正で内容まで変わったため、修正を採用しませんでした。もう一度お試しください。') },
              })
            }
            candidateContent = repaired.content
            candidateReceipt = repaired.receipt
          }
        }
        let decoded: readonly TOutput[]
        try {
          decoded = contract.decode(candidateContent, items)
          if (!Array.isArray(decoded)) throw new TypeError('decoder did not return an array')
        } catch (error) {
          const diagnostic = structuredContractDiagnostic(error)
          if (items.length > 1) {
            const midpoint = Math.floor(items.length / 2)
            receipt.splitCount += 1
            await executeBatch(items.slice(0, midpoint))
            await executeBatch(items.slice(midpoint))
            return
          }
          if (canUseCompactFallback) {
            await runCompactFallback(
              diagnostic
                ? {
                    code: diagnostic.code,
                    path: diagnostic.path,
                    field: diagnostic.field,
                  }
                : undefined,
            )
            return
          }
          throw new ExecutionFailure({
            code: 'invalid_output',
            reason: diagnostic
              ? 'invalid_item'
              : syntaxRepairApplied
                ? 'malformed_output'
                : 'invalid_item',
            failure: diagnostic
              ? { note: ITEM_INVALID }
              : { note: syntaxRepairApplied
                ? note('模型返回的内容修正一次后仍读不出', "The model's output still could not be read after one fix.", '構文を 1 回修正しても、生成したデータを所定の形式で読み取れませんでした。')
                : note('模型返回的内容读不出', "The model's output could not be read.", '生成したデータを所定の形式で読み取れませんでした。') },
            ...(diagnostic ? { detail: diagnostic.message } : {}),
            ...(diagnostic
              ? {
                  diagnostic: {
                    code: diagnostic.code,
                    path: diagnostic.path,
                    field: diagnostic.field,
                    ...(diagnostic.actualCharacters !== undefined
                      ? { actualCharacters: diagnostic.actualCharacters }
                      : {}),
                    ...(diagnostic.maxCharacters !== undefined
                      ? { maxCharacters: diagnostic.maxCharacters }
                      : {}),
                  },
                }
              : {}),
          })
        }
        for (const output of decoded) {
          let error: string | undefined
          try {
            error = contract.validateItem(output)
          } catch {
            throw new ExecutionFailure({
              code: 'invalid_output',
              reason: 'invalid_item',
              failure: { note: ITEM_INVALID },
            })
          }
          if (error) {
            throw new ExecutionFailure({
              code: 'invalid_output',
              reason: 'invalid_item',
              failure: { note: ITEM_INVALID },
              detail: error,
            })
          }
        }
        const decodedKeys = decoded.map(output => contract.outputKey(output))
        const duplicateKeys = decodedKeys.filter((key, index) => decodedKeys.indexOf(key) !== index)
        if (duplicateKeys.length > 0) {
          throw new ExecutionFailure({
            code: 'invalid_output',
            reason: 'duplicate_item',
            failure: { note: note('模型返回了重复的条目，请重试。', 'The model returned duplicate items. Try again.', '生成したデータに同じ対象項目が複数あります。もう一度お試しください。') },
            detail: `duplicate=${[...new Set(duplicateKeys)].join(',')}`,
          })
        }
        const outputKeys = new Set(decodedKeys)
        const expectedKeys = items.map(item => contract.inputKey(item))
        const expectedKeySet = new Set(expectedKeys)
        const unexpectedKeys = decodedKeys.filter(key => !expectedKeySet.has(key))
        if (unexpectedKeys.length > 0) {
          throw new ExecutionFailure({
            code: 'invalid_output',
            reason: 'unexpected_item',
            failure: { note: note('模型返回了这次范围以外的条目，请重试。', 'The model returned items outside this request. Try again.', '生成したデータに今回の対象範囲外の項目が含まれています。もう一度お試しください。') },
            detail: `unexpected=${[...new Set(unexpectedKeys)].join(',')}`,
          })
        }
        const missingKeys = expectedKeys
          .filter(key => !outputKeys.has(key))
        if (missingKeys.length > 0) {
          if (syntaxRepairApplied && items.length > 1) {
            const midpoint = Math.floor(items.length / 2)
            receipt.splitCount += 1
            await executeBatch(items.slice(0, midpoint))
            await executeBatch(items.slice(midpoint))
            return
          }
          if (syntaxRepairApplied && canUseCompactFallback) {
            await runCompactFallback()
            return
          }
          throw new ExecutionFailure({
            code: 'invalid_output',
            reason: syntaxRepairApplied ? 'malformed_output' : 'missing_item',
            failure: { note: syntaxRepairApplied
              ? note('修正格式后仍缺少部分条目，请重试。', 'Some items were still missing after fixing the format. Try again.', '構文を修正したデータに必要な項目が足りません。もう一度お試しください。')
              : note('模型返回的内容缺少部分条目，请重试。', "The model's reply is missing some items. Try again.", '生成したデータに必要な項目が足りません。もう一度お試しください。') },
            detail: `${syntaxRepairApplied ? 'syntaxRepair ' : ''}missing=${missingKeys.join(',')}`,
          })
        }
        const outputByKey = new Map(
          decoded.map(output => [contract.outputKey(output), output] as const),
        )
        validated.push(...expectedKeys.map(key => outputByKey.get(key)!))
        acceptedArtifacts.push({ artifact: { ...candidateReceipt.visibleArtifact }, itemKeys: [...expectedKeys] })
      }

      const initialCompactKeySet = new Set(input.initialCompactSingleKeys ?? [])
      const executePlannedBatch = async (plannedBatch: readonly TInput[]): Promise<void> => {
        if (plannedBatch.length === 0) return
        if (
          plannedBatch.length === 1
          && contract.buildCompactSingleTask
          && initialCompactKeySet.has(contract.inputKey(plannedBatch[0]!))
          && !compactFallbackKeys.has(contract.inputKey(plannedBatch[0]!))
          && compactFallbackKeys.size < maxCompactSingleFallbacks
        ) {
          const key = contract.inputKey(plannedBatch[0]!)
          compactFallbackKeys.add(key)
          receipt.compactSingleFallbackCount = compactFallbackKeys.size
          await executeBatch(plannedBatch, {})
          return
        }
        await executeBatch(plannedBatch)
      }

      try {
        if (input.batches) {
          for (const plannedBatch of input.batches) {
            await executePlannedBatch(plannedBatch)
          }
        } else {
          const maxBatchItems = input.limits.maxBatchItems
          for (let offset = 0; offset < input.items.length; offset += maxBatchItems) {
            await executePlannedBatch(input.items.slice(offset, offset + maxBatchItems))
          }
        }
        return { ok: true, items: validated, receipt }
      } catch (error) {
        if (error instanceof PromptBudgetExceededError) throw error
        if (!(error instanceof ExecutionFailure) && failureOf(error)?.code === 'ROOT_BUDGET_EXHAUSTED') {
          const failure: Failure = { code: 'ROOT_BUDGET_EXHAUSTED', note: note('本次生成已达到请求次数或时长上限。', 'This run reached its request or time limit.', '今回の生成はリクエスト回数または時間の上限に達しました。') }
          return { ok: false, validatedItems: validated, failure: { code: 'limit_exceeded', reason: 'root_budget', failure }, receipt }
        }
        let failure: StructuredBatchFailure
        if (error instanceof ExecutionFailure) {
          failure = error.failure
        } else if (error instanceof TerminalProviderFailureError) {
          recordAttempt(error.receipt)
          failure = { code: 'generation_failed', reason: TERMINAL_FAILURE_REASONS[error.code], failure: { code: error.code }, terminal: error }
        } else if (error instanceof GenerationAttemptError) {
          recordAttempt(error.receipt)
          if (error.code === 'CANCELLED') {
            failure = { code: 'cancelled', reason: 'cancelled', failure: { note: CANCELLED }, detail: error.code }
          } else if (error.code === 'DEADLINE_EXHAUSTED') {
            failure = { code: 'deadline', reason: 'deadline', failure: { note: DEADLINE }, detail: error.code }
          } else {
            failure = receiptStop(error.receipt, error.code) ?? { code: 'generation_failed', reason: 'server_error', failure: { note: GENERATION_FAILED }, detail: error.code }
          }
        } else if (error instanceof GenerationHarnessError) {
          if (error.code === 'ATTEMPT_BUDGET_EXHAUSTED') {
            failure = { code: 'limit_exceeded', reason: 'max_calls', failure: { note: note('这次生成的请求次数用完了，请重试。', 'This generation used up its request attempts. Try again.', '今回の生成でリクエスト回数の上限に達しました。もう一度お試しください。') }, detail: error.code }
          } else if (error.code === 'REQUESTED_TOKEN_BUDGET_EXHAUSTED') {
            failure = { code: 'limit_exceeded', reason: 'max_requested_tokens', failure: { note: note('这次生成的输出额度用完了，请重试。', 'This generation used up its output allowance. Try again.', '今回の生成でリクエストできる出力量の上限に達しました。もう一度お試しください。') }, detail: error.code }
          } else if (error.code === 'DEADLINE_EXHAUSTED') {
            failure = { code: 'deadline', reason: 'deadline', failure: { note: DEADLINE }, detail: error.code }
          } else if (error.code === 'CANCELLED') {
            failure = { code: 'cancelled', reason: 'cancelled', failure: { note: CANCELLED }, detail: error.code }
          } else {
            failure = { code: 'generation_failed', reason: 'unknown', failure: { note: GENERATION_FAILED }, detail: error.code }
          }
        } else {
          const code = failureCode(errorCodeOf(error))
          const named = code === 'GENERATION_PROMPT_INVALID' ? failureOf(error) : undefined
          failure = { code: 'generation_failed', reason: 'server_error',
            failure: named?.note ? named
              : code && isRegisteredErrorCode(code) ? { code } : code ? { code, note: GENERATION_FAILED } : { note: GENERATION_FAILED } }
        }
        if (failure.code === 'cancelled' || isWorkflowCancellation(error)) {
          failure = { ...failure, code: 'cancelled', reason: 'cancelled',
            terminal: new WorkflowCancelledError(writingLanguage === 'zh-CN' ? '工作流已取消' : 'Workflow was cancelled.') }
        }
        return { ok: false, failure, receipt, validatedItems: [...validated] }
      }
    },
  }
}
