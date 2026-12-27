import { BaseWorkflowCommand, type CommandExecuteParams, type WorkflowGenerationRuntimeDependencies } from './base-command'
import {
  blueprintRippleSnapshotFrom,
  buildBlueprintRipplePatchTask,
  parseBlueprintRipplePatchResult,
  type BlueprintRippleChapterSnapshot,
  type BlueprintRippleCharacterSummary,
  type BlueprintRippleField,
  type BlueprintRipplePatchResult,
} from '../../../shared/blueprint-ripple-patch'
import { workflowWritingLanguage } from '../workflow-project-session'
import { authorError } from '../../../i18n/app-errors'
import { note } from '../../../shared/failure'
import { isWorkflowCancellation } from '../workflow-cancellation'

export interface BlueprintRipplePatchCommandParams {
  startChapter: number
  endChapter: number
  instruction: string
  targetField?: BlueprintRippleField
  allBlueprints: readonly BlueprintRippleChapterSnapshot[]
  finalizedChapters: ReadonlySet<number>
  lockedChapters: ReadonlySet<number>
  lockedFields: ReadonlySet<BlueprintRippleField>
  novelContext: {
    name: string
    genre?: string
    coreOutline?: string
    worldSetting?: string
    globalGuidance?: string
  }
  characterSummaries: readonly BlueprintRippleCharacterSummary[]
  timelineHighlights: readonly string[]
  epistemicGuard?: string
}

export class BlueprintRipplePatchCommand extends BaseWorkflowCommand<BlueprintRipplePatchResult> {
  constructor(
    private readonly params: BlueprintRipplePatchCommandParams,
    generationDependencies?: WorkflowGenerationRuntimeDependencies,
  ) {
    super(generationDependencies)
  }

  async execute(params: CommandExecuteParams): Promise<BlueprintRipplePatchResult> {
    const { startChapter, endChapter, instruction, targetField, allBlueprints, finalizedChapters, lockedChapters, lockedFields } = this.params
    const targetBlueprints = allBlueprints
      .filter(item => item.chapterNumber >= startChapter && item.chapterNumber <= endChapter)
      .sort((left, right) => left.chapterNumber - right.chapterNumber)
      .map(blueprintRippleSnapshotFrom)

    const seamBefore = allBlueprints.find(item => item.chapterNumber === startChapter - 1)
    const seamAfter = allBlueprints.find(item => item.chapterNumber === endChapter + 1)
    const selectedBlueprintChapterNumbers = [...new Set([
      ...(seamBefore ? [seamBefore.chapterNumber] : []),
      ...targetBlueprints.map(item => item.chapterNumber),
      ...(seamAfter ? [seamAfter.chapterNumber] : []),
    ])].sort((left, right) => left - right)

    return this.executeWithGenerationRuntime(
      params,
      () => this.executeWithinGeneration(params, targetBlueprints, {
        before: seamBefore ? blueprintRippleSnapshotFrom(seamBefore) : undefined,
        after: seamAfter ? blueprintRippleSnapshotFrom(seamAfter) : undefined,
      }),
      {
        operation: 'blueprint-ripple-patch',
        promptKeys: ['chapter_blueprint_chunk'],
        skillStages: ['planning'],
        output: 'structured-data',
        selectedBlueprintChapterNumbers,
        authorInputs: [{
          id: 'blueprint-ripple:request',
          text: JSON.stringify({
            startChapter,
            endChapter,
            instruction: instruction.trim(),
            ...(targetField ? { targetField } : {}),
            lockedChapters: [...lockedChapters],
            lockedFields: [...lockedFields],
            finalizedChapters: [...finalizedChapters],
          }),
        }],
      },
    )
  }

  private async executeWithinGeneration(
    { context, callbacks }: CommandExecuteParams,
    targetBlueprints: readonly BlueprintRippleChapterSnapshot[],
    seamAnchors: { before?: BlueprintRippleChapterSnapshot; after?: BlueprintRippleChapterSnapshot },
  ): Promise<BlueprintRipplePatchResult> {
    const writingLanguage = workflowWritingLanguage(context)
    const task = buildBlueprintRipplePatchTask({
      writingLanguage,
      startChapter: this.params.startChapter,
      endChapter: this.params.endChapter,
      instruction: this.params.instruction,
      ...(this.params.targetField ? { targetField: this.params.targetField } : {}),
      targetBlueprints,
      finalizedChapters: this.params.finalizedChapters,
      lockedChapters: this.params.lockedChapters,
      lockedFields: this.params.lockedFields,
      seamAnchors,
      novelContext: this.params.novelContext,
      characterSummaries: this.params.characterSummaries,
      timelineHighlights: this.params.timelineHighlights,
      ...(this.params.epistemicGuard ? { epistemicGuard: this.params.epistemicGuard } : {}),
    })

    try {
      const content = await this.callLLM(
        task.messages[1]!.content,
        task.messages[0]!.content,
        callbacks,
        {
          purpose: task.purpose,
          reasoningStage: task.reasoningStage,
          writingSkillStage: 'planning',
          responseFormat: { type: 'json_object' },
          preserveRawStructuredOutput: true,
        },
        context,
      )
      this.assertNotCancelled(context)
      return parseBlueprintRipplePatchResult(content, {
        startChapter: this.params.startChapter,
        endChapter: this.params.endChapter,
        ...(this.params.targetField ? { targetField: this.params.targetField } : {}),
        targetBlueprints,
        finalizedChapters: this.params.finalizedChapters,
        lockedChapters: this.params.lockedChapters,
        lockedFields: this.params.lockedFields,
      })
    } catch (error) {
      if (isWorkflowCancellation(error)) this.assertNotCancelled(context)
      if (error instanceof Error && error.message === 'BLUEPRINT_RIPPLE_RESULT_INVALID') {
        throw authorError(context.interfaceLocale, {
          note: note('蓝图微调结果无法解析，请重试。', 'Could not parse the blueprint patch. Try again.', 'ブループリント調整結果を読み込めませんでした。再試行してください。'),
        })
      }
      throw error
    }
  }
}
