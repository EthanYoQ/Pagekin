import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  type FinalizedChapterWithoutBlueprint,
} from '../shared/finalized-blueprint-inference'
import { ipc } from './ipc-client'

export type { FinalizedChapterWithoutBlueprint } from '../shared/finalized-blueprint-inference'
export { FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE } from '../shared/finalized-blueprint-inference'

export async function loadFinalizedChaptersWithoutBlueprint(
  session: ProjectSessionContext,
  projectPath: string,
): Promise<FinalizedChapterWithoutBlueprint[]> {
  return ipc.invokeWithProjectSession(session, 'db:finalized-chapters-without-blueprint', projectPath)
}

export function finalizedBlueprintInferenceBatches<T extends { chapterNumber: number }>(
  chapters: readonly T[],
  maxItems = FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
): T[][] {
  const sorted = [...chapters].sort((left, right) => left.chapterNumber - right.chapterNumber)
  const batches: T[][] = []
  let current: T[] = []
  for (const chapter of sorted) {
    const previous = current.at(-1)
    if (previous && chapter.chapterNumber !== previous.chapterNumber + 1) {
      batches.push(current)
      current = []
    }
    current.push(chapter)
    if (current.length === maxItems) {
      batches.push(current)
      current = []
    }
  }
  if (current.length > 0) batches.push(current)
  return batches
}
