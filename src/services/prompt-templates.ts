import type { ProjectSessionContext } from '../shared/ipc-channels'
import { supportsExpressionConstraints } from '../shared/expression-constraints'
import { resolveWritingLanguage, type WritingLanguage } from '../shared/writing-language'
import { getActiveProjectSessionContext } from '../shared/project-session-context'
import { PromptCatalog, ipcPromptPersistence } from './prompt-catalog'
import { renderEnabledExpressionConstraints } from './expression-constraints'
import { BUILTIN_PROMPTS, getBuiltinPromptTemplate, type PromptTemplate } from './builtin-prompt-templates'
export * from './builtin-prompt-templates'

function withoutResolvedFields(template: PromptTemplate): PromptTemplate {
  const copy = { ...template }
  delete copy.appliedExpressionConstraints
  return copy
}

export const promptCatalog = new PromptCatalog(
  BUILTIN_PROMPTS,
  ipcPromptPersistence,
  getActiveProjectSessionContext,
)

export async function resolvePromptTemplate(
  key: string,
  projectSession: ProjectSessionContext | undefined,
  writingLanguage: WritingLanguage,
  expressionConstraintsText?: string,
): Promise<PromptTemplate | undefined> {
  const language = resolveWritingLanguage(writingLanguage)
  const resolved = await promptCatalog.resolve(key, projectSession, language)
  if (!resolved) return undefined
  const template = resolved.source === 'builtin'
    ? getBuiltinPromptTemplate(key, writingLanguage)
    : resolved.template
  if (!template || !supportsExpressionConstraints(template.key)) return template
  return {
    ...template,
    appliedExpressionConstraints: expressionConstraintsText ?? await renderEnabledExpressionConstraints(promptCatalog, projectSession, language),
  }
}

export async function saveCustomPrompt(template: PromptTemplate): Promise<boolean> {
  return promptCatalog.commit({ action: 'save', scope: 'global', template: withoutResolvedFields(template) })
}

export async function saveProjectCustomPrompt(
  projectSession: ProjectSessionContext,
  template: PromptTemplate,
): Promise<boolean> {
  return promptCatalog.commit({
    action: 'save',
    scope: 'project',
    projectSession,
    template: withoutResolvedFields(template),
  })
}

export async function deleteCustomPrompt(
  key: string,
  writingLanguage: WritingLanguage = 'zh-CN',
): Promise<boolean> {
  return promptCatalog.commit({ action: 'delete', scope: 'global', key, writingLanguage })
}

export async function deleteProjectCustomPrompt(
  projectSession: ProjectSessionContext,
  key: string,
  writingLanguage: WritingLanguage = 'zh-CN',
): Promise<boolean> {
  return promptCatalog.commit({ action: 'delete', scope: 'project', projectSession, key, writingLanguage })
}

export { appendRequiredPromptContext, renderPromptTaskGuidance, renderPrompt } from '../shared/render-prompt'
