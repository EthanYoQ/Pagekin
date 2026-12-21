import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  BUILTIN_EXPRESSION_CONSTRAINT_KEYS,
  isExpressionConstraintKey,
  renderExpressionConstraintBlock,
} from '../shared/expression-constraints'
import { resolveWritingLanguage, type WritingLanguage } from '../shared/writing-language'
import { getBuiltinPromptTemplate } from './builtin-prompt-templates'
import { PromptLoadDiagnosticsError, type PromptCatalog, type ResolvedPrompt } from './prompt-catalog'

function affectsConstraints(error: unknown): boolean {
  if (!error) return false
  if (!(error instanceof PromptLoadDiagnosticsError)) return true
  return error.diagnostics.some(item => item.key === undefined || isExpressionConstraintKey(item.key))
}

function byKey(left: ResolvedPrompt, right: ResolvedPrompt): number {
  return left.template.key < right.template.key ? -1 : left.template.key > right.template.key ? 1 : 0
}

function byBuiltinOrder(left: ResolvedPrompt, right: ResolvedPrompt): number {
  return BUILTIN_EXPRESSION_CONSTRAINT_KEYS.indexOf(left.template.key)
    - BUILTIN_EXPRESSION_CONSTRAINT_KEYS.indexOf(right.template.key)
}

export async function resolveEnabledExpressionConstraints(
  catalog: Pick<PromptCatalog, 'list'>,
  projectSession: ProjectSessionContext | undefined,
  language: WritingLanguage,
): Promise<ResolvedPrompt[]> {
  const writingLanguage = resolveWritingLanguage(language)
  const listing = await catalog.list(projectSession, writingLanguage)
  if (affectsConstraints(listing.globalError)) throw listing.globalError
  if (affectsConstraints(listing.projectError)) throw listing.projectError

  const builtins: ResolvedPrompt[] = []
  const customs: ResolvedPrompt[] = []
  for (const entry of listing.prompts) {
    if (!isExpressionConstraintKey(entry.template.key) || entry.template.enabled === false) continue
    if (!BUILTIN_EXPRESSION_CONSTRAINT_KEYS.includes(entry.template.key)) {
      customs.push(entry)
    } else if (entry.source === 'builtin') {
      const localized = getBuiltinPromptTemplate(entry.template.key, writingLanguage)
      if (localized) builtins.push({ template: localized, source: entry.source })
    } else {
      builtins.push(entry)
    }
  }
  return [...builtins.sort(byBuiltinOrder), ...customs.sort(byKey)]
}

export async function renderEnabledExpressionConstraints(
  catalog: Pick<PromptCatalog, 'list'>,
  projectSession: ProjectSessionContext | undefined,
  language: WritingLanguage,
): Promise<string> {
  const entries = await resolveEnabledExpressionConstraints(catalog, projectSession, language)
  return renderExpressionConstraintBlock(
    entries.map(item => item.template.content),
    resolveWritingLanguage(language),
  )
}
