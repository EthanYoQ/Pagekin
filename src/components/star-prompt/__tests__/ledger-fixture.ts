import { createPromptLedger, usePromptLedger, type PromptLedgerOptions } from '../prompt-ledger'
import { useUsageStats } from '../../usage-stats/usage-stats-store'

export function relaunch(options?: PromptLedgerOptions) {
  usePromptLedger.setState(createPromptLedger(options)(usePromptLedger.setState, usePromptLedger.getState, usePromptLedger), true)
}

export function resetPromptLedger() {
  for (const key of Object.keys(localStorage)) if (/^pagekin:(starPrompt|spinePrompt|survey):/u.test(key)) localStorage.removeItem(key)
  useUsageStats.setState({ asking: false })
  relaunch()
}
