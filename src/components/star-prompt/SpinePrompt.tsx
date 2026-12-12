import { useEffect } from 'react'
import { activeInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import type { StageStatus } from '../../stores/navigation/stage-progress'
import { useChapterGenerating } from '../stage/use-stage-work'
import { usePromptLedger } from './prompt-ledger'
import { spinePrompt } from './spine-prompt'
import StarPromptStrip from './StarPromptStrip'
import SurveyPrompt from './SurveyPrompt'

export default function SpinePrompt({ stages }: { stages: readonly StageStatus[] }) {
  const ledger = usePromptLedger()
  const locale = useLocaleStore(activeInterfaceLocale)
  const running = useChapterGenerating()
  const { recordSpineShown } = ledger
  const finalized = stages.flatMap(status => status.stage === 'manuscript' ? [status.finalized] : [])[0] ?? 0
  const id = spinePrompt({ finalized, running, locale, ledger })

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
