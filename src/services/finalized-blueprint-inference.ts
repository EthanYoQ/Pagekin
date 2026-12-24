import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  blueprintChapterOversizedNote,
  estimateBlueprintChapterTokens,
  latestFinalizedDraftPerChapter,
  missingFinalizedBlueprintChapterNumbers,
  planBlueprintInferenceBatches,
  utf8ByteLength,
  type BlueprintInferenceBatchItem,
  type BlueprintInferenceBatchPlan,
  type FinalizedBlueprintSourceExpectation,
  type FinalizedChapterWithoutBlueprint,
} from '../shared/finalized-blueprint-inference'
import { ipc } from './ipc-client'

export {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  blueprintChapterOversizedNote,
  estimateBlueprintChapterTokens,
  latestFinalizedDraftPerChapter,
  missingFinalizedBlueprintChapterNumbers,
  planBlueprintInferenceBatches,
  utf8ByteLength,
  type BlueprintInferenceBatchItem,
  type BlueprintInferenceBatchPlan,
  type FinalizedBlueprintSourceExpectation,
  type FinalizedChapterWithoutBlueprint,
}

export async function loadFinalizedChaptersWithoutBlueprint(
  expectedProjectPath: string,
  projectSession: ProjectSessionContext,
): Promise<FinalizedChapterWithoutBlueprint[]> {
  const chapters = await ipc.invokeWithProjectSession(
    projectSession,
    'db:finalized-chapters-without-blueprint',
    expectedProjectPath,
  )
  return [...chapters].sort((left, right) => left.chapterNumber - right.chapterNumber)
}
