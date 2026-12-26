import { ignoreFailure } from '../../../shared/ignore-failure'
import { blueprintRippleSnapshotFrom, type BlueprintRippleField, type BlueprintRipplePatchResult } from '../../../shared/blueprint-ripple-patch'
import { resolveWritingLanguage } from '../../../shared/writing-language'
import { freezeWritingSkillsSnapshot } from '../../../services/agent/writing-skill-bindings'
import { ipc } from '../../../services/ipc-client'
import { PatchFieldCommand, type PatchFieldResult, type PatchFieldTarget } from '../../../services/workflows/commands/patch-field.command'
import { BlueprintRipplePatchCommand } from '../../../services/workflows/commands/blueprint-ripple-patch.command'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { randomUUID } from '../../../utils/id'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'
import { authorError } from '../../../i18n/app-errors'
import { note } from '../../../shared/failure'

function requireActiveProjectSession(projectKey: string) {
  const project = useProjectStore.getState().currentProject
  const session = captureProjectSession(project)
  if (!project || !session || !isProjectSessionPath(session, projectKey)) {
    throw authorError(currentInterfaceLocale(), {
      note: note('当前作品已切换，请重试。', 'The active book changed. Try again.', '作品が切り替わりました。もう一度お試しください。'),
    })
  }
  return { project, session }
}

export async function runPatchField(options: {
  projectKey: string
  target: PatchFieldTarget
  instruction: string
  modelId: string | null
}): Promise<PatchFieldResult> {
  const { project, session } = requireActiveProjectSession(options.projectKey)
  const writingLanguage = resolveWritingLanguage(project.novelConfig.writingLanguage)
  const writingSkills = await freezeWritingSkillsSnapshot(session, writingLanguage, ['planning'])
  if (!isProjectSessionCurrent(session)) {
    throw authorError(currentInterfaceLocale(), {
      note: note('当前作品已切换，请重试。', 'The active book changed. Try again.', '作品が切り替わりました。もう一度お試しください。'),
    })
  }
  const command = new PatchFieldCommand({
    target: options.target,
    instruction: options.instruction,
  })
  return command.execute({
    step: { id: '', commandId: '', name: '', params: {} },
    context: {
      runId: `patch-field:${randomUUID()}`,
      projectPath: session.projectPath,
      projectSession: session,
      ...(options.modelId ? { generationModelId: options.modelId } : {}),
      writingLanguage,
      uiLocale: useLocaleStore.getState().locale,
      interfaceLocale: currentInterfaceLocale(),
      writingSkills,
      data: {},
      cancelled: false,
    },
    callbacks: {
      log: message => useWorkflowStore.getState().addLog('info', message),
      setProgress: () => undefined,
      appendText: () => undefined,
    },
  })
}

export async function runBlueprintRipplePatch(options: {
  projectKey: string
  startChapter: number
  endChapter: number
  instruction: string
  allBlueprints: readonly Parameters<typeof blueprintRippleSnapshotFrom>[0][]
  finalizedChapters: ReadonlySet<number>
  lockedChapters: ReadonlySet<number>
  lockedFields: ReadonlySet<BlueprintRippleField>
  modelId: string | null
}): Promise<BlueprintRipplePatchResult> {
  const { project, session } = requireActiveProjectSession(options.projectKey)
  const writingLanguage = resolveWritingLanguage(project.novelConfig.writingLanguage)
  const [writingSkills, characters, nodes] = await Promise.all([
    freezeWritingSkillsSnapshot(session, writingLanguage, ['planning']),
    ignoreFailure('characters unavailable for ripple patch', () =>
      ipc.invokeWithProjectSession(session, 'db:character-get-all', session.projectPath)).then(result => result ?? []),
    ignoreFailure('continuity timeline unavailable for ripple patch', () =>
      ipc.invokeWithProjectSession(session, 'db:character-continuity-preflight-nodes', session.projectPath)).then(result => result ?? []),
  ])
  if (!isProjectSessionCurrent(session)) {
    throw authorError(currentInterfaceLocale(), {
      note: note('当前作品已切换，请重试。', 'The active book changed. Try again.', '作品が切り替わりました。もう一度お試しください。'),
    })
  }

  const characterSummaries = characters.slice(0, 24).map(character => ({
    name: character.name,
    role: character.role,
    currentState: character.currentState?.recentEvents || character.currentState?.location || undefined,
  }))
  const timelineHighlights = nodes
    .filter(node => node.effectiveChapter <= options.endChapter)
    .slice(-24)
    .map(node => `第${node.effectiveChapter}章 ${node.subjectName} ${node.aspect}: ${node.value}`)

  const command = new BlueprintRipplePatchCommand({
    startChapter: options.startChapter,
    endChapter: options.endChapter,
    instruction: options.instruction,
    allBlueprints: options.allBlueprints.map(blueprintRippleSnapshotFrom),
    finalizedChapters: options.finalizedChapters,
    lockedChapters: options.lockedChapters,
    lockedFields: options.lockedFields,
    novelContext: {
      name: project.name,
      genre: project.novelConfig.genre,
      coreOutline: project.novelConfig.coreOutline,
      worldSetting: project.novelConfig.worldSetting,
      globalGuidance: project.novelConfig.globalGuidance,
    },
    characterSummaries,
    timelineHighlights,
  })

  return command.execute({
    step: { id: '', commandId: '', name: '', params: {} },
    context: {
      runId: `blueprint-ripple:${randomUUID()}`,
      projectPath: session.projectPath,
      projectSession: session,
      ...(options.modelId ? { generationModelId: options.modelId } : {}),
      writingLanguage,
      uiLocale: useLocaleStore.getState().locale,
      interfaceLocale: currentInterfaceLocale(),
      writingSkills,
      data: {},
      cancelled: false,
    },
    callbacks: {
      log: message => useWorkflowStore.getState().addLog('info', message),
      setProgress: () => undefined,
      appendText: () => undefined,
    },
  })
}
