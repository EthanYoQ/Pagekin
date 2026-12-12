import { createPromptLedger, usePromptLedger, type PromptLedgerOptions } from '../prompt-ledger'

export function relaunch(options?: PromptLedgerOptions) {
  usePromptLedger.setState(createPromptLedger(options)(usePromptLedger.setState, usePromptLedger.getState, usePromptLedger), true)
}

export function resetPromptLedger() {
  for (const key of Object.keys(localStorage)) if (key.startsWith('pagekin:')) localStorage.removeItem(key)
  relaunch()
}
