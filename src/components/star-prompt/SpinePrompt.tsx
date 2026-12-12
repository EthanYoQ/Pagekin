import { useEffect } from 'react'
import { activeInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import type { ChapterRow, StageStatus } from '../../stores/navigation/stage-progress'
import { usePromptLedger } from './prompt-ledger'
import { spinePrompt } from './spine-prompt'
import StarPromptStrip from './StarPromptStrip'
import SurveyPrompt from './SurveyPrompt'

export default function SpinePrompt({ stages, chapters }: { stages: readonly StageStatus[]; chapters: readonly ChapterRow[] }) {
  const ledger = usePromptLedger()
  const locale = useLocaleStore(activeInterfaceLocale)
  const { recordSpineShown } = ledger
  const finalized = stages.flatMap(status => status.stage === 'manuscript' ? [status.finalized] : [])[0] ?? 0
  const id = spinePrompt({ finalized, running: chapters.some(row => row.running), locale, ledger })

  useEffect(() => {
    if (id) recordSpineShown(id)
  }, [id, recordSpineShown])

  if (!id) return null
  const onEnd = () => ledger.endSpine(id)
  switch (id) {
    case 'star-ch3': return <StarPromptStrip compact onEnd={onEnd} />
    case 'survey-ch10': return <SurveyPrompt key={id} chapter={10} onEnd={onEnd} />
    case 'survey-ch30': return <SurveyPrompt key={id} chapter={30} onEnd={onEnd} />
  }
}
