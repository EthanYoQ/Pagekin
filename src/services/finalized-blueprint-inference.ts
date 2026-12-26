import type { ProjectCoreData } from '../../electron/repositories/project-core-repository'
import type { FinalizedChapterWithoutBlueprint } from '../shared/finalized-blueprint-inference'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  getActiveProjectSessionContext,
  sameProjectSessionContext,
} from '../shared/project-session-context'
import type { WritingLanguage } from '../shared/writing-language'
import { skillRegistry } from './agent/skill-registry'
import {
  evaluateWritingSkillBinding,
  loadWritingSkillBindings,
} from './agent/writing-skill-bindings'
import { ipc } from './ipc-client'
import { promptLanguageText } from './prompt-language'
import { resolvePromptTemplate } from './prompt-templates'

export interface BlueprintInferencePromptOverheadContext {
  readonly configSummary: string
  readonly planningSkillContent: string
  readonly templateContent: string
  readonly taskGuidance: string
  readonly systemRole: string
}

export const EMPTY_BLUEPRINT_INFERENCE_PROMPT_OVERHEAD_CONTEXT: BlueprintInferencePromptOverheadContext = Object.freeze({
  configSummary: '',
  planningSkillContent: '',
  templateContent: '',
  taskGuidance: '',
  systemRole: '',
})

export function buildProjectCoreSummary(
  core: Partial<ProjectCoreData> | null | undefined,
  writingLanguage: WritingLanguage,
): string | null {
  if (!core) return null
  const genre = core.genre?.trim() ?? ''
  const premise = core.premise?.trim() ?? ''
  const coreOutline = core.coreOutline?.trim() ?? ''
  const worldbuilding = core.worldbuilding?.trim() ?? ''
  const worldSetting = core.worldSetting?.trim() ?? ''
  const charactersArch = core.charactersArch?.trim() ?? ''
  const protagonistProfile = core.protagonistProfile?.trim() ?? ''
  const synopsis = core.synopsis?.trim() ?? ''

  if (
    !premise
    && !coreOutline
    && !worldbuilding
    && !worldSetting
    && !charactersArch
    && !protagonistProfile
    && !synopsis
  ) {
    return null
  }

  const lines: string[] = []
  if (genre) {
    lines.push(promptLanguageText(writingLanguage, `类型: ${genre}`, `Genre: ${genre}`))
  }
  if (premise) {
    lines.push(promptLanguageText(writingLanguage, `故事前提: ${premise}`, `Premise: ${premise}`))
  }
  if (coreOutline && coreOutline !== premise) {
    lines.push(promptLanguageText(writingLanguage, `核心大纲: ${coreOutline}`, `Core outline: ${coreOutline}`))
  }
  if (worldbuilding) {
    lines.push(promptLanguageText(writingLanguage, `世界观: ${worldbuilding}`, `Worldbuilding: ${worldbuilding}`))
  }
  if (worldSetting && worldSetting !== worldbuilding) {
    lines.push(promptLanguageText(writingLanguage, `世界设定: ${worldSetting}`, `World setting: ${worldSetting}`))
  }
  if (charactersArch) {
    lines.push(promptLanguageText(writingLanguage, `角色架构: ${charactersArch}`, `Characters: ${charactersArch}`))
  }
  if (protagonistProfile && protagonistProfile !== charactersArch) {
    lines.push(promptLanguageText(writingLanguage, `主角设定: ${protagonistProfile}`, `Protagonist: ${protagonistProfile}`))
  }
  if (synopsis) {
    lines.push(promptLanguageText(writingLanguage, `情节大纲: ${synopsis}`, `Plot outline: ${synopsis}`))
  }

  return lines.length > 0 ? lines.join('\n') : null
}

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

export async function loadBlueprintInferencePromptOverheadContext(
  expectedProjectPath: string,
  projectSession: ProjectSessionContext,
  writingLanguage: WritingLanguage,
): Promise<BlueprintInferencePromptOverheadContext> {
  const [configSummary, planningSkillContent, templateInfo] = await Promise.all([
    (async (): Promise<string> => {
      try {
        const core = await ipc.invokeWithProjectSession(
          projectSession,
          'db:project-core-get',
          expectedProjectPath,
        )
        return buildProjectCoreSummary(core, writingLanguage) ?? ''
      } catch {
        return ''
      }
    })(),
    (async (): Promise<string> => {
      try {
        const { bindings } = await loadWritingSkillBindings(projectSession)
        if (!bindings.planning) return ''
        await skillRegistry.loadAll()
        if (!sameProjectSessionContext(projectSession, getActiveProjectSessionContext())) {
          return ''
        }
        const evaluation = evaluateWritingSkillBinding(bindings.planning, writingLanguage)
        if (evaluation.status !== 'valid') return ''
        return evaluation.skill.localizedContent?.[writingLanguage] ?? evaluation.skill.content
      } catch {
        return ''
      }
    })(),
    (async (): Promise<{ templateContent: string; taskGuidance: string; systemRole: string }> => {
      try {
        const template = await resolvePromptTemplate(
          'infer_single_chapter_blueprint',
          projectSession,
          writingLanguage,
        )
        return {
          templateContent: template?.content ?? '',
          taskGuidance: template?.taskGuidance ?? '',
          systemRole: template?.systemRole ?? '',
        }
      } catch {
        return { templateContent: '', taskGuidance: '', systemRole: '' }
      }
    })(),
  ])

  return {
    configSummary,
    planningSkillContent,
    templateContent: templateInfo.templateContent,
    taskGuidance: templateInfo.taskGuidance,
    systemRole: templateInfo.systemRole,
  }
}
