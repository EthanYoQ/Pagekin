import type { GenerationAuthorInput } from '../../shared/generation-owner-contract'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { availableGenerationModelId } from '../../shared/model-stage-routing'
import { useLLMStore } from '../../stores/llm-store'
import type { MainGenerationRunHandle } from '../generation/generation-runtime'
import { ipc } from '../ipc-client'

export interface ContinuationContext {
  readonly authorInputs?: readonly GenerationAuthorInput[]
  readonly modelId?: string
  readonly continued: boolean
}

export async function readContinuationContext(
  session: ProjectSessionContext,
  restartFrom: MainGenerationRunHandle,
): Promise<ContinuationContext> {
  const source = await ipc.invokeWithProjectSession(session, 'generation:read-context', { handle: restartFrom })
  const continuedHandle = source?.planningContinuation?.nextHandle
  const target = continuedHandle
    ? await ipc.invokeWithProjectSession(session, 'generation:read-context', { handle: continuedHandle })
    : source
  const modelId = target?.modelId?.trim() || undefined
  return {
    authorInputs: target?.authorInputs,
    modelId,
    continued: Boolean(continuedHandle),
  }
}

function readPreservedContinuationModelId(context: ContinuationContext): string | undefined {
  return context.continued ? context.modelId : undefined
}

export function continuationModelId(context: ContinuationContext): string | undefined {
  if (!context.modelId) return undefined
  return readPreservedContinuationModelId(context)
    ?? availableGenerationModelId(useLLMStore.getState().models, context.modelId)
    ?? undefined
}
