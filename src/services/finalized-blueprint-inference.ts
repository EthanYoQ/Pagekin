import type { FinalizedChapterWithoutBlueprint } from '../shared/finalized-blueprint-inference'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import { ipc } from './ipc-client'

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
