import { ignoreFailure } from '../../shared/ignore-failure'
import { useWorkflowStore, type StepCallbacks, type WorkflowContext } from '../../stores/workflow-store'
import { routeModelId } from '../model-routing'
import { useLLMStore } from '../../stores/llm-store'
import type { TokenUsage } from '../../shared/ipc-channels'
import type { BeginGenerationRequest } from '../../shared/generation-owner-contract'
import { availableGenerationModelId, type GenerationOperation } from '../../shared/model-stage-routing'
import { createMainGenerationTransport } from '../generation/main-generation-transport'
import { createMainOwnedGenerationRuntime, type GenerationRuntime, type MainGenerationExecuteReceipt, type MainGenerationRunHandle, type MainGenerationRunView, type MainGenerationSnapshot } from '../generation/generation-runtime'
import { GenerationAttemptError, TerminalProviderFailureError, throwIfTerminalProviderFailure, type GenerationOutcome, type GenerationSession } from '../generation/generation-harness'
import { requireWorkflowProjectSession, workflowUiLocale } from './workflow-project-session'
import { ipc } from '../ipc-client'
import { projectSessionContextFromProject, sameProjectSessionContext } from '../../shared/project-session-context'
import { useProjectStore } from '../../stores/project-store'
import { useWorkflowReasoningStore } from '../../stores/workflow-reasoning-store'
import { PLOT_OUTLINE_PROTOCOL, plotOutlineSourceInvalidText } from '../../shared/plot-outline-contract'
import { authorError, writtenNote } from '../../i18n/app-errors'

export interface WorkflowMainGenerationSelection extends Omit<BeginGenerationRequest, 'operation' | 'uiActionNonce' | 'modelId' | 'parentRootActionId' | 'selectedDraftIds' | 'selectedFinalizedDraftIds'> {
  operation: GenerationOperation
  selectedDraftIds?: number[]
  selectedFinalizedDraftIds?: number[]
  resumeHandle?: MainGenerationRunHandle
  restartHandle?: MainGenerationRunHandle
  retryNonce?: string
  parentRootActionId?: string
  recoverPendingBlueprintSplit?: boolean
  onRunOpened?: (handle: MainGenerationRunHandle) => Promise<void>
}
export interface WorkflowMainGenerationRequest {
  context: WorkflowContext
  callbacks: StepCallbacks
  selection: WorkflowMainGenerationSelection
}
export interface WorkflowMainGenerationRuntime extends GenerationRuntime {
  readonly mainOwned: true
  advance(selection: WorkflowMainGenerationSelection): Promise<void>
}

export function pinWorkflowModel(context: WorkflowContext, modelId: string): void {
  context.generationModelId ||= modelId
  useWorkflowStore.getState().recordRunGenerationModel(context.runId, context.generationModelId)
}

function backfillOutcomeUsage(receipt: MainGenerationExecuteReceipt): GenerationOutcome {
  const attempt = receipt.outcome.receipt
  if (attempt.usage) return receipt.outcome
  const attemptId = attempt.visibleArtifact?.attemptId
  if (!attemptId) return receipt.outcome
  const actual = receipt.run.budgetDiagnostics?.find(diagnostic => diagnostic.attemptId === attemptId)?.actual
  if (!actual) return receipt.outcome
  const usage: TokenUsage = {
    promptTokens: actual.input,
    completionTokens: actual.completion,
    totalTokens: actual.total,
    ...(typeof actual.reasoning === 'number' ? { reasoningTokens: actual.reasoning } : {}),
  }
  return {
    ...receipt.outcome,
    receipt: {
      ...attempt,
      usage,
    },
  }
}

export async function createWorkflowMainGenerationRuntime(request: WorkflowMainGenerationRequest,
  transport = createMainGenerationTransport(() => request.context.projectSession)): Promise<WorkflowMainGenerationRuntime> {
  const { context, callbacks } = request
  const projectSession = requireWorkflowProjectSession(context)
  let modelId = context.generationModelId?.trim() || routeModelId(request.selection.operation)
  if (!modelId && !request.selection.importSlot && !request.selection.resumeHandle) throw new Error('GENERATION_MODEL_REQUIRED')
  let closed = false, busy = false, readOnlyOutline = false
  let inner: Awaited<ReturnType<typeof createMainOwnedGenerationRuntime>> | undefined
  let view: MainGenerationRunView
  let cancelPromise: Promise<unknown> | undefined
  let cancelFailure: unknown
  let importOrdinal = 0
  let operation = request.selection.operation
  let importStage = false
  let unsubscribeReasoning: (() => void) | undefined
  const clearReasoning = () => useWorkflowReasoningStore.getState().clear(context.runId)
  const displayed = new Map<string, string>()
  const onSnapshot = (snapshot: MainGenerationSnapshot) => {
    if (closed) return
    if (snapshot.diagnostics) callbacks.setGenerationActivity?.({ operation, diagnostics: snapshot.diagnostics })
    if (callbacks.replaceText) callbacks.replaceText(snapshot.text, snapshot.finalStart)
    else {
      const previous = displayed.get(snapshot.artifactId) ?? ''
      if (snapshot.text.startsWith(previous)) callbacks.appendText(snapshot.text.slice(previous.length))
    }
    displayed.set(snapshot.artifactId, snapshot.text)
  }
  const cancel = () => {
    clearReasoning()
    if (readOnlyOutline) return Promise.resolve()
    if (!cancelPromise && view) cancelPromise = transport.cancel(view.handle).catch(error => { cancelFailure = error })
    return cancelPromise
  }
  const previousCancellation = context.requestMainGenerationCancellation
  context.requestMainGenerationCancellation = async () => { await cancel(); if (cancelFailure) throw cancelFailure }
  const open = async (selection: WorkflowMainGenerationSelection) => {
    if (closed || context.cancelled) throw new Error('GENERATION_WORKFLOW_CANCELLED')
    const { resumeHandle, restartHandle, retryNonce, onRunOpened, recoverPendingBlueprintSplit, ...intent } = selection
    if (resumeHandle && restartHandle) throw new Error('GENERATION_RECOVERY_SELECTION_INVALID')
    operation = selection.operation
    const previousRoot = context.mainGenerationRootHandle, previousRun = context.mainGenerationRunHandle
    const previousModelId = context.generationModelId, previousImportContext = context.data.importGenerationContext
    const previousImportRetryMode = context.data.importBlueprintRetryMode
    const previousImportRecoveryModelId = context.data.importRecoveryModelId
    const previousImportRecoveryView = context.data.importRecoveryView
    const previousImportRecoveryRemovedModel = context.data.importRecoveryRemovedModel
    const previousLocalModelId = modelId
    const previousImportOrdinal = importOrdinal, previousImportStage = importStage
    importOrdinal = 0
    importStage = !!intent.importSlot
    let openedView: MainGenerationRunView | undefined
    let begunModelId: string | null = null
    try {
      const preferredImportModelId = intent.importSlot
        ? routeModelId(selection.operation) ?? availableGenerationModelId(useLLMStore.getState().models, modelId)
        : null
      context.data.importRecoveryModelId = undefined
      context.data.importRecoveryView = undefined
      context.data.importRecoveryRemovedModel = undefined
      const importRecovery = intent.importSlot
        ? await ipc.invokeWithProjectSession(projectSession, 'import-generation:read', {
            slot: intent.importSlot,
            ...(recoverPendingBlueprintSplit ? { recoverPendingBlueprintSplit: true } : {}),
            ...(preferredImportModelId ? { preferredModelId: preferredImportModelId } : {}),
          })
        : null
      if (importRecovery) {
        if (resumeHandle && resumeHandle.runId !== importRecovery.view.handle.runId) throw new Error('GENERATION_IMPORT_SLOT_CHANGED')
        view = importRecovery.view
        context.data.importGenerationContext = importRecovery.frozenContext
        context.data.importBlueprintRetryMode = importRecovery.blueprintRetryMode
        context.data.importRecoveryView = importRecovery.view
        context.data.importRecoveryRemovedModel = !availableGenerationModelId(useLLMStore.getState().models, importRecovery.modelId)
        if (preferredImportModelId && importRecovery.modelId !== preferredImportModelId) {
          context.data.importRecoveryModelId = importRecovery.modelId
        } else {
          modelId = importRecovery.modelId
          context.generationModelId = importRecovery.modelId
        }
      } else if (resumeHandle) {
        const stored = await transport.read(resumeHandle)
        if (context.mainGenerationRootHandle && context.mainGenerationRootHandle.rootActionId !== resumeHandle.rootActionId)
          throw new Error('GENERATION_WORKFLOW_ROOT_CHANGED')
        if (!importStage) {
          const contextModelId = context.generationModelId?.trim() || ''
          const resumedModelId = intent.operation === 'chapter-draft' && contextModelId
            ? contextModelId
            : (await ipc.invokeWithProjectSession(projectSession, 'generation:read-context', { handle: resumeHandle }))?.modelId?.trim()
          begunModelId = modelId = resumedModelId || contextModelId
          if (resumedModelId) context.generationModelId = resumedModelId
        }
        view = stored.nonReplayable && !importStage ? await transport.resume(projectSession, resumeHandle).catch((error: unknown) => {
          if (stored.plotOutline?.protocol === PLOT_OUTLINE_PROTOCOL && String((error as Error)?.message ?? error).includes('GENERATION_PLOT_OUTLINE_PREFIX_INVALID'))
            throw authorError(context.interfaceLocale, { note: writtenNote(plotOutlineSourceInvalidText(stored.plotOutline.sourceExpected.synopsis, workflowUiLocale(context))) })
          throw error
        }) : stored
      } else {
        if (importStage) modelId = preferredImportModelId
        if (!modelId) throw new Error('GENERATION_MODEL_REQUIRED')
        begunModelId = modelId
        const parent = intent.continueDirectoryOperationId || restartHandle ? undefined : context.mainGenerationRootHandle
        if (intent.parentRootActionId && parent && intent.parentRootActionId !== parent.rootActionId)
          throw new Error('GENERATION_WORKFLOW_ROOT_CHANGED')
        if (parent && (parent.projectId !== projectSession.projectId || !intent.batchId && !intent.importSlot && parent.epoch !== projectSession.leaseId))
          throw new Error('GENERATION_WORKFLOW_RESUME_REQUIRED')
        const beginRequest = { ...intent, selectedDraftIds: intent.selectedDraftIds ?? [],
          selectedFinalizedDraftIds: intent.selectedFinalizedDraftIds ?? [], modelId,
          uiActionNonce: `${context.runId}:${intent.operation}${intent.operation === 'chapter-draft' ? `:${intent.chapterNumber}` : ''}${retryNonce ? `:${retryNonce}` : ''}`,
          ...(parent ? { parentRootActionId: parent.rootActionId } : {}) }
        view = restartHandle ? await transport.restart(projectSession, restartHandle, beginRequest) : await transport.begin(projectSession, beginRequest)
        openedView = view
        if (restartHandle && view.nonReplayable) view = await transport.resume(projectSession, view.handle)
      }
      openedView = view
      readOnlyOutline = view.nonReplayable && view.plotOutline?.protocol === PLOT_OUTLINE_PROTOCOL && view.plotOutline.cursor.kind === 'complete'
      context.mainGenerationRootHandle = Object.freeze({ ...view.handle })
      context.mainGenerationRunHandle = Object.freeze({ ...view.handle })
      if (intent.importSlot && !importRecovery) {
        const stored = await ipc.invokeWithProjectSession(projectSession, 'import-generation:read', { slot: intent.importSlot, runId: view.handle.runId })
        if (!stored || stored.view.handle.runId !== view.handle.runId) throw new Error('GENERATION_IMPORT_CONTEXT_REQUIRED')
        context.data.importGenerationContext = stored.frozenContext
        modelId = stored.modelId
        if (begunModelId) begunModelId = stored.modelId || begunModelId
        context.generationModelId = stored.modelId
        context.data.importBlueprintRetryMode = stored.blueprintRetryMode
      } else if (!intent.importSlot) {
        context.data.importBlueprintRetryMode = undefined
      }
      await onRunOpened?.(context.mainGenerationRunHandle)
      if (context.cancelled) { await cancel(); throw new Error('GENERATION_WORKFLOW_CANCELLED') }
      unsubscribeReasoning = readOnlyOutline ? undefined : transport.subscribeReasoning?.(view.handle, event => {
        if (closed || context.cancelled || !event.attemptId || !event.text
          || !sameProjectSessionContext(projectSession, projectSessionContextFromProject(useProjectStore.getState().currentProject))) return
        useWorkflowReasoningStore.getState().append(context.runId, event.attemptId, event.text)
      })
      inner = await createMainOwnedGenerationRuntime({ runHandle: view.handle, onSnapshot }, transport)
      if (begunModelId) {
        if (importStage) context.generationModelId = begunModelId
        pinWorkflowModel(context, begunModelId)
      }
      else if (importRecovery) useWorkflowStore.getState().recordRunGenerationModel(context.runId, importRecovery.modelId)
    } catch (error) {
      unsubscribeReasoning?.(); unsubscribeReasoning = undefined; clearReasoning()
      if (openedView?.handle.epoch === projectSession.leaseId && openedView.status === 'running') {
        const stopping = context.cancelled ? transport.cancel(openedView.handle) : transport.pause(openedView.handle)
        await ignoreFailure('failed to stop generation after setup error', () => stopping)
      }
      context.mainGenerationRootHandle = previousRoot
      context.mainGenerationRunHandle = previousRun
      context.generationModelId = previousModelId
      context.data.importGenerationContext = previousImportContext
      context.data.importBlueprintRetryMode = previousImportRetryMode
      context.data.importRecoveryModelId = previousImportRecoveryModelId
      context.data.importRecoveryView = previousImportRecoveryView
      context.data.importRecoveryRemovedModel = previousImportRecoveryRemovedModel
      modelId = previousLocalModelId
      importOrdinal = previousImportOrdinal
      importStage = previousImportStage
      throw error
    }
  }
  try { await open(request.selection) }
  catch (error) { context.requestMainGenerationCancellation = previousCancellation; throw error }
  const unsubscribeProject = useProjectStore.subscribe(state => {
    if (!sameProjectSessionContext(projectSession, projectSessionContextFromProject(state.currentProject))) clearReasoning()
  })
  const cancellationTimer = setInterval(() => { if (context.cancelled) void cancel() }, 25)
  const close = async () => {
    if (closed) return
    closed = true; clearInterval(cancellationTimer)
    context.data.importRecoveryModelId = undefined
    context.data.importRecoveryView = undefined
    context.data.importRecoveryRemovedModel = undefined
    unsubscribeReasoning?.(); unsubscribeProject(); clearReasoning()
    await cancelPromise
    await inner?.close()
  }
  const session: GenerationSession = {
    async complete(task, options) {
      if (closed || busy) throw new Error('GENERATION_WORKFLOW_SESSION_BUSY')
      if (context.cancelled || options?.signal?.aborted) { await cancel(); throw new Error('GENERATION_WORKFLOW_CANCELLED') }
      if (cancelFailure) throw cancelFailure
      if (options?.onChunk) throw new Error('MAIN_SNAPSHOT_CALLBACK_REQUIRED')
      const invocationNonce = options?.invocationNonce ?? crypto.randomUUID()
      const abort = () => { void cancel() }
      options?.signal?.addEventListener('abort', abort, { once: true })
      busy = true
      callbacks.setGenerationActivity?.({ operation })
      try {
        if (importStage) {
          const receipt = await ipc.invokeWithProjectSession(projectSession, 'import-generation:execute', { handle: view.handle, ordinal: importOrdinal, task,
            execution: context.data.importRunExecution as import('../../shared/import-run').ImportRunExecutionAuthority | undefined })
          importOrdinal += 1
          view = receipt.run
          context.mainGenerationRunHandle = Object.freeze({ ...view.handle })
          context.mainGenerationRootHandle = Object.freeze({ ...view.handle })
          const outcome = backfillOutcomeUsage(receipt)
          const artifactId = outcome.receipt.visibleArtifact.artifactId
          for (const snapshot of (view.candidates ?? view.artifacts).filter(snapshot => snapshot.artifactId === artifactId)) onSnapshot(snapshot)
          if (outcome.receipt.diagnostics) callbacks.setGenerationActivity?.({ operation, diagnostics: outcome.receipt.diagnostics })
          throwIfTerminalProviderFailure(outcome.receipt)
          return outcome
        }
        const outcome = await inner!.execute(({ session: owned }) => owned.complete(task, { invocationNonce }))
        if (outcome.receipt.diagnostics) callbacks.setGenerationActivity?.({ operation, diagnostics: outcome.receipt.diagnostics })
        return outcome
      } catch (error) {
        if ((error instanceof GenerationAttemptError || error instanceof TerminalProviderFailureError) && error.receipt.diagnostics) {
          callbacks.setGenerationActivity?.({ operation, diagnostics: error.receipt.diagnostics })
        }
        throw error
      } finally { busy = false; options?.signal?.removeEventListener('abort', abort) }
    },
  }
  return {
    mainOwned: true,
    async execute(operation) { try { return await operation({ session }) } finally { await close() } },
    close,
    async advance(selection) {
      if (closed || busy || cancelPromise || readOnlyOutline) throw new Error('GENERATION_WORKFLOW_ADVANCE_REFUSED')
      unsubscribeReasoning?.(); unsubscribeReasoning = undefined; clearReasoning()
      await inner?.close(); inner = undefined
      await open(selection)
    },
  }
}
