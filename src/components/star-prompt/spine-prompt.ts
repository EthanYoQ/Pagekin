import type { InterfaceLocale } from '../../i18n/types'
import { TENCENT_SURVEY_URL } from '../../shared/user-survey'
import type { PromptLedger, SpinePromptId, SpinePromptRecord } from './prompt-ledger'

const MAX_LAUNCHES = 3

type LedgerFacts = Pick<PromptLedger, 'starDismissed' | 'starClicked' | 'surveyOpened' | 'spine' | 'launchId' | 'shownThisLaunch'>

export interface SpinePromptInput {
  finalized: number
  running: boolean
  locale: InterfaceLocale
  ledger: LedgerFacts
}

export const surveyAvailable = (locale: InterfaceLocale) => locale === 'zh-CN' && TENCENT_SURVEY_URL !== ''

const QUEUE: readonly { id: SpinePromptId; finalized: number; wanted: (ledger: LedgerFacts, locale: InterfaceLocale) => boolean }[] = [
  { id: 'star-ch3', finalized: 3, wanted: ledger => !ledger.starDismissed && !ledger.starClicked },
  { id: 'survey-ch10', finalized: 10, wanted: (_, locale) => surveyAvailable(locale) },
  { id: 'survey-ch30', finalized: 30, wanted: (ledger, locale) => surveyAvailable(locale) && !ledger.surveyOpened },
]

const ended = (record: SpinePromptRecord, launchId: string) =>
  'done' in record || (record.starts.length >= MAX_LAUNCHES && !record.starts.includes(launchId))

export function spinePrompt({ finalized, running, locale, ledger }: SpinePromptInput): SpinePromptId | null {
  if (running) return null
  const next = QUEUE.find(prompt => finalized >= prompt.finalized
    && prompt.wanted(ledger, locale) && !ended(ledger.spine[prompt.id], ledger.launchId))
  if (!next || (ledger.shownThisLaunch !== null && ledger.shownThisLaunch !== next.id)) return null
  return next.id
}
