export interface FinalizedChapterWithoutBlueprint {
  draftId: number
  chapterNumber: number
  title: string
  wordCount: number
}

export const FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE = 3
