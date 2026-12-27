import { isCharacterRosterReadable } from '../../../shared/character-roster'
import { ignoreFailure } from '../../../shared/ignore-failure'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  blueprintRippleSnapshotFrom,
  buildBlueprintRippleHistoricalContext,
  type BlueprintRippleField,
  type BlueprintRipplePatchResult,
} from '../../../shared/blueprint-ripple-patch'
import {
  MAX_WORKFLOW_STORY_SECRETS_PROMPT_CHARS,
  STORY_SECRETS_ROSTER_UNAVAILABLE_NOTE,
  escapePromptTag,
  formatBlueprintStorySecretsBlock,
  hasActiveSelectedStorySecretInWindow,
  validateStorySecrets,
  type StorySecret,
} from '../../../shared/story-secrets'
import { resolveWritingLanguage, writingLanguageText, type WritingLanguage } from '../../../shared/writing-language'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { freezeWritingSkillsSnapshot } from '../../../services/agent/writing-skill-bindings'
import { ipc } from '../../../services/ipc-client'
import type { BaseWorkflowCommand } from '../../../services/workflows/commands/base-command'
import { PatchFieldCommand, type PatchFieldResult, type PatchFieldTarget } from '../../../services/workflows/commands/patch-field.command'
import { BlueprintRipplePatchCommand } from '../../../services/workflows/commands/blueprint-ripple-patch.command'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type WorkflowContext } from '../../../stores/workflow-store'
import { randomUUID } from '../../../utils/id'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'
import { authorError } from '../../../i18n/app-errors'
import { note } from '../../../shared/failure'

function sessionSwitchedError() {
  return authorError(currentInterfaceLocale(), {
    note: note('当前作品已切换，请重试。', 'The active book changed. Try again.', '作品が切り替わりました。もう一度お試しください。'),
  })
}

function assertSessionCurrent(session: ProjectSessionContext): void {
  if (!isProjectSessionCurrent(session)) throw sessionSwitchedError()
}

function requireActiveProjectSession(projectKey: string) {
  const project = useProjectStore.getState().currentProject
  const session = captureProjectSession(project)
  if (!project || !session || !isProjectSessionPath(session, projectKey)) {
    throw sessionSwitchedError()
  }
  return { project, session }
}

async function executeTargetedCommand<TResult>(options: {
  runPrefix: string
  session: ProjectSessionContext
  writingLanguage: WritingLanguage
  writingSkills: WorkflowContext['writingSkills']
  modelId: string | null
  signal?: AbortSignal
  command: BaseWorkflowCommand<TResult>
}): Promise<TResult> {
  assertSessionCurrent(options.session)
  const context: WorkflowContext = {
    runId: `${options.runPrefix}:${randomUUID()}`,
    projectPath: options.session.projectPath,
    projectSession: options.session,
    ...(options.modelId ? { generationModelId: options.modelId } : {}),
    writingLanguage: options.writingLanguage,
    uiLocale: useLocaleStore.getState().locale,
    interfaceLocale: currentInterfaceLocale(),
    writingSkills: options.writingSkills,
    data: {},
    cancelled: Boolean(options.signal?.aborted),
  }
  const onAbort = () => {
    context.cancelled = true
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await options.command.execute({
      step: { id: '', commandId: '', name: '', params: {} },
      context,
      callbacks: {
        log: message => useWorkflowStore.getState().addLog('info', message),
        setProgress: () => undefined,
        appendText: () => undefined,
      },
    })
    assertSessionCurrent(options.session)
    return result
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
  }
}

export async function runPatchField(options: {
  projectKey: string
  target: PatchFieldTarget
  instruction: string
  modelId: string | null
  signal?: AbortSignal
}): Promise<PatchFieldResult> {
  const { project, session } = requireActiveProjectSession(options.projectKey)
  const writingLanguage = resolveWritingLanguage(project.novelConfig.writingLanguage)
  const writingSkills = await freezeWritingSkillsSnapshot(session, writingLanguage, ['planning'])
  const command = new PatchFieldCommand({
    target: options.target,
    instruction: options.instruction,
  })
  return executeTargetedCommand({
    runPrefix: 'patch-field',
    session,
    writingLanguage,
    writingSkills,
    modelId: options.modelId,
    signal: options.signal,
    command,
  })
}

export async function runBlueprintRipplePatch(options: {
  projectKey: string
  startChapter: number
  endChapter: number
  instruction: string
  targetField?: BlueprintRippleField
  allBlueprints: readonly Parameters<typeof blueprintRippleSnapshotFrom>[0][]
  finalizedChapters: ReadonlySet<number>
  lockedChapters: ReadonlySet<number>
  lockedFields: ReadonlySet<BlueprintRippleField>
  modelId: string | null
  signal?: AbortSignal
}): Promise<BlueprintRipplePatchResult> {
  const { project, session } = requireActiveProjectSession(options.projectKey)
  const writingLanguage = resolveWritingLanguage(project.novelConfig.writingLanguage)
  const [writingSkills, roster, nodes, storySecretsResult, narrativeThreads] = await Promise.all([
    freezeWritingSkillsSnapshot(session, writingLanguage, ['planning']),
    ignoreFailure('character roster unavailable for ripple patch', () =>
      ipc.invokeWithProjectSession(session, 'db:character-roster-read', session.projectPath)),
    ignoreFailure('continuity timeline unavailable for ripple patch', () =>
      ipc.invokeWithProjectSession(session, 'db:character-continuity-preflight-nodes', session.projectPath)).then(result => result ?? []),
    ipc.invokeWithProjectSession(session, 'db:story-secrets-get', session.projectPath)
      .then((result): { ok: true; secrets: StorySecret[] } => ({ ok: true, secrets: validateStorySecrets(result) }))
      .catch((): { ok: false } => ({ ok: false })),
    ignoreFailure('narrative threads unavailable for ripple patch', () =>
      ipc.invokeWithProjectSession(session, 'db:narrative-thread-list', session.projectPath)).then(result => Array.isArray(result) ? result : []),
  ])
  assertSessionCurrent(session)
  if (!storySecretsResult.ok) {
    throw authorError(currentInterfaceLocale(), {
      note: note(
        '无法读取故事秘密，本次没有生成。请重试或检查作品文件。',
        'Could not read story secrets, so nothing was generated. Try again or check the project files.',
        '物語の秘密を読み込めなかったため、生成していません。もう一度お試しいただくか、作品ファイルを確認してください。',
      ),
    })
  }
  const storySecrets = storySecretsResult.secrets
  const readableRoster = isCharacterRosterReadable(roster) ? roster : undefined
  if (
    readableRoster === undefined
    && hasActiveSelectedStorySecretInWindow(storySecrets, options.startChapter)
  ) {
    throw authorError(currentInterfaceLocale(), { note: STORY_SECRETS_ROSTER_UNAVAILABLE_NOTE })
  }
  const characters = readableRoster?.entries ?? []
  const normalizedBlueprints = options.allBlueprints.map(blueprintRippleSnapshotFrom)

  const historical = buildBlueprintRippleHistoricalContext({
    startChapter: options.startChapter,
    endChapter: options.endChapter,
    allBlueprints: normalizedBlueprints,
    instruction: options.instruction,
    characters,
    historicalAliases: readableRoster?.aliases,
    nodes,
    storySecrets,
    narrativeThreads,
    writingLanguage,
  })
  const secretsBlock = formatBlueprintStorySecretsBlock(storySecrets, {
    startChapter: options.startChapter,
    endChapter: options.endChapter,
    writingLanguage,
    characters: characters.map(character => ({ characterId: character.characterId, name: character.name })),
    maxChars: MAX_WORKFLOW_STORY_SECRETS_PROMPT_CHARS,
  })
  const activeThreads = historical.activeThreads.map(thread => {
    const safeIntent = escapePromptTag(thread.authorIntent, 'director_foreshadowing_only')
    return writingLanguageText(
      writingLanguage,
      `- ${thread.title}（目标第${thread.targetStartChapter}–${thread.targetEndChapter}章；<director_foreshadowing_only>仅导演暗线意图，未到窗口不得提前剧透：${safeIntent}</director_foreshadowing_only>）`,
      `- ${thread.title} (target Ch.${thread.targetStartChapter}–${thread.targetEndChapter}; <director_foreshadowing_only>director-only foreshadowing intent; do not spoil before window: ${safeIntent}</director_foreshadowing_only>)`,
    )
  })
  const threadsBlock = activeThreads.length > 0
    ? `${writingLanguageText(writingLanguage, '【活跃叙事线索（导演暗线约束）】', '[Active narrative threads (director-only constraints)]')}\n${activeThreads.join('\n')}`
    : ''
  const epistemicGuard = [secretsBlock, threadsBlock].filter(Boolean).join('\n\n') || undefined

  const command = new BlueprintRipplePatchCommand({
    startChapter: options.startChapter,
    endChapter: options.endChapter,
    instruction: options.instruction,
    ...(options.targetField ? { targetField: options.targetField } : {}),
    allBlueprints: normalizedBlueprints,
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
    characterSummaries: historical.characterSummaries,
    timelineHighlights: historical.timelineHighlights,
    ...(epistemicGuard ? { epistemicGuard } : {}),
  })

  return executeTargetedCommand({
    runPrefix: 'blueprint-ripple',
    session,
    writingLanguage,
    writingSkills,
    modelId: options.modelId,
    signal: options.signal,
    command,
  })
}

export interface BlueprintSingleFieldPatchResult extends PatchFieldResult {
  patchedCharacters?: string[]
}

export async function runBlueprintSingleFieldPatch(options: {
  projectKey: string
  chapterNumber: number
  field: BlueprintRippleField
  instruction: string
  allBlueprints: readonly Parameters<typeof blueprintRippleSnapshotFrom>[0][]
  finalizedChapters: ReadonlySet<number>
  modelId: string | null
  signal?: AbortSignal
}): Promise<BlueprintSingleFieldPatchResult> {
  const { project } = requireActiveProjectSession(options.projectKey)
  const writingLanguage = resolveWritingLanguage(project.novelConfig.writingLanguage)
  const trimmedInstruction = options.instruction.trim()
    || writingLanguageText(
      writingLanguage,
      '结合前后章、大纲与历史人物状态补全这一栏',
      'Fill this field from adjacent chapters, outline, and historical character states',
    )
  const lockedFields = new Set<BlueprintRippleField>(
    BLUEPRINT_RIPPLE_FIELDS.filter(field => field !== options.field),
  )
  const result = await runBlueprintRipplePatch({
    projectKey: options.projectKey,
    startChapter: options.chapterNumber,
    endChapter: options.chapterNumber,
    instruction: trimmedInstruction,
    targetField: options.field,
    allBlueprints: options.allBlueprints,
    finalizedChapters: options.finalizedChapters,
    lockedChapters: new Set<number>(),
    lockedFields,
    modelId: options.modelId,
    signal: options.signal,
  })
  const proposal = result.proposals.find(item => item.chapterNumber === options.chapterNumber)
  if (!proposal) {
    if (result.droppedChapters > 0 || result.invalidFieldsDropped > 0) {
      throw authorError(currentInterfaceLocale(), {
        note: note(
          'AI 返回的内容无法用于这一栏，请重试。',
          'Could not apply the AI reply to this field. Try again.',
          'AIの応答をこの項目に適用できませんでした。再試行してください。',
        ),
      })
    }
    throw authorError(currentInterfaceLocale(), {
      note: note(
        '这一栏已符合要求，无需改动。',
        'This field already matches your instruction.',
        'この項目はすでに指示を満たしているため変更不要です。',
      ),
    })
  }
  const formatSingleFieldSummary = (reason: string, warning?: string | null): string => {
    const trimmedReason = reason.trim()
    const trimmedWarning = warning?.trim() ?? ''
    if (!trimmedWarning) return trimmedReason
    const warningLine = useLocaleStore.getState().text(
      `下游影响提示：${trimmedWarning}`,
      `Downstream impact: ${trimmedWarning}`,
      `後続への影響：${trimmedWarning}`,
    )
    return trimmedReason ? `${trimmedReason} ${warningLine}` : warningLine
  }
  const summary = formatSingleFieldSummary(proposal.reason, result.downstreamImpactWarning)
  if (options.field === 'characters') {
    const characters = proposal.after.characters
    if (!characters) {
      throw authorError(currentInterfaceLocale(), {
        note: note(
          'AI 返回的内容无法用于这一栏，请重试。',
          'Could not apply the AI reply to this field. Try again.',
          'AIの応答をこの項目に適用できませんでした。再試行してください。',
        ),
      })
    }
    const separator = useLocaleStore.getState().text('、', ', ', '、')
    return {
      patchedText: characters.join(separator),
      patchedCharacters: characters,
      summary,
    }
  }
  const patchedText = proposal.after[options.field]
  if (patchedText === undefined) {
    throw authorError(currentInterfaceLocale(), {
      note: note(
        'AI 返回的内容无法用于这一栏，请重试。',
        'Could not apply the AI reply to this field. Try again.',
        'AIの応答をこの項目に適用できませんでした。再試行してください。',
      ),
    })
  }
  return {
    patchedText,
    summary,
  }
}
