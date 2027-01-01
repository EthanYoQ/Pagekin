import type {
  BlueprintMissingFinalizedCommitRequest,
  BlueprintRangeCommitReceipt,
} from '../../../../electron/repositories/blueprint-repository'
import {
  authorError,
  caughtFailure,
  failureText,
  titledFailure,
  titledFallback,
} from '../../../i18n/app-errors'
import { withoutBlueprintBridge } from '../../../shared/blueprint-bridge-fields'
import {
  parseBlueprintSemanticResponseText,
  validateBlueprintSemanticItem,
} from '../../../shared/blueprint-semantic-contract'
import { codeOf, note } from '../../../shared/failure'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  blueprintChapterOversizedNote,
  planBlueprintInferenceBatches,
  utf8ByteLength,
} from '../../../shared/finalized-blueprint-inference'
import { projectSessionContextFromProject, sameProjectSessionContext } from '../../../shared/project-session-context'
import type { WritingLanguage } from '../../../shared/writing-language'
import { useProjectStore } from '../../../stores/project-store'
import { authorChapterTitle } from '../../chapter-retitle-rules'
import { ipc } from '../../ipc-client'
import { promptChapterHeading } from '../../prompt-language'
import { resolvePromptTemplate, type PromptTemplate } from '../../prompt-templates'
import { specificWriteFailure } from '../../specific-write-failure'
import {
  buildBlueprintInferenceTask,
  createBlueprintInferenceBudgetEstimator,
  resolveBlueprintModelBatchProfile,
  type BlueprintInferenceBudgetEstimator,
} from '../blueprint-inference-task'
import { retryDirectoryCharacterSync } from '../directory-character-sync-recovery'
import type { ChapterBlueprint } from '../directory-workflow'
import { createStructuredBatchExecutor, type StructuredBatchContract } from '../structured-batch-executor'
import {
  requireWorkflowProjectSession,
  workflowUiText,
  workflowWritingLanguage,
} from '../workflow-project-session'
import {
  BaseWorkflowCommand,
  injectWritingSkillIntoSession,
  type CommandExecuteParams,
  type WorkflowGenerationRuntimeDependencies,
} from './base-command'

export interface FinalizedChapterForBlueprintInference {
  draftId: number
  number: number
  title: string
  content: string
  wordCount: number
  contentBytes?: number
  contentHash: string
}

export interface FinalizedBlueprintBatchInput {
  readonly novelConfigSummary: string
  readonly chapters: readonly FinalizedChapterForBlueprintInference[]
  readonly existingBlueprints?: readonly ChapterBlueprint[]
  readonly finalizedBlueprintTitlesRepeat?: boolean
}

export const EMPTY_PROJECT_CORE_NOTE = note(
  '作品设定为空，请先在「设定」或「架构」填写。',
  'Project core settings are empty. Fill in Settings or Architecture first.',
  '作品の基本設定が空です。先に「設定」または「構成」を入力してください。',
)

const NO_CHAPTERS_NOTE = note(
  '没有缺蓝图的已定稿章节。',
  'There are no finalized chapters missing a blueprint.',
  'ブループリントのない定稿済みの章はありません。',
)

const PROJECT_CHANGED_NOTE = note(
  '作品已切换，本次反推蓝图已停止。',
  'The project changed, so blueprint inference stopped.',
  '作品が切り替わったため、ブループリントの推定を停止しました。',
)

const TEMPLATE_MISSING_NOTE = note(
  '找不到反推蓝图的提示词模板。',
  'The blueprint-inference prompt template is missing.',
  'ブループリント推定用のプロンプトテンプレートが見つかりません。',
)

const RANGE_INVALID_NOTE = note(
  '单批反推的章节号必须连续且不超过 3 章。',
  'Chapters in a single inference batch must be contiguous and at most 3.',
  '1回の推定バッチに含める章番号は連続した3章以内である必要があります。',
)

const GENERATION_FAILED_TITLE = note(
  '反推蓝图失败',
  'Blueprint inference failed.',
  'ブループリントの推定に失敗しました。',
)

const SAVE_FAILED_TITLE = note(
  '反推的蓝图没保存',
  'The inferred blueprints were not saved.',
  '推定したブループリントは保存されませんでした。',
)

const RECEIPT_INCOMPLETE_NOTE = note(
  '保存回执不完整，请重新反推剩余章节。',
  'The save receipt was incomplete. Infer the remaining chapters again.',
  '保存記録が不完全です。残りの章をもう一度推定してください。',
)

const CHARACTER_SYNC_FAILED_NOTE = note(
  '蓝图已保存，但角色提议没同步，请重试同步。',
  'Blueprints were saved, but character proposals did not sync. Retry synchronization.',
  'ブループリントは保存されましたが、人物提案を同期できませんでした。同期を再試行してください。',
)

function planContiguousFinalizedSubBatches(
  orderedChapters: readonly FinalizedChapterForBlueprintInference[],
  generationModelId: string | undefined,
  writingLanguage: WritingLanguage,
  interfaceLocale: CommandExecuteParams['context']['interfaceLocale'],
  estimator: BlueprintInferenceBudgetEstimator,
): FinalizedChapterForBlueprintInference[][] {
  const modelProfile = resolveBlueprintModelBatchProfile(generationModelId, {
    operation: 'infer-finalized-blueprints',
    writingLanguage,
  })
  const planned = planBlueprintInferenceBatches(
    orderedChapters.map(chapter => ({
      chapter,
      chapterNumber: chapter.number,
      contentBytes: chapter.contentBytes ?? utf8ByteLength(chapter.content),
    })),
    {
      contextWindowTokens: modelProfile.contextWindowTokens,
      maxBatchSize: InferFinalizedBlueprintsCommand.MAX_ITEMS_PER_BATCH,
      maxOutputTokens: modelProfile.maxOutputTokens,
      reasoningActive: modelProfile.reasoningActive,
      writingLanguage,
      extraPromptBytesForBatch: estimator.forPlannedChapters(
        orderedChapters.map(chapter => chapter.number),
      ),
      chapterByteMultiplier: estimator.chapterByteMultiplier,
    },
  )
  if (planned.oversizedChapters.length > 0) {
    throw authorError(interfaceLocale, {
      note: blueprintChapterOversizedNote(planned.oversizedChapters[0]!.chapterNumber),
    })
  }
  return planned.batches.map(items => items.map(entry => entry.chapter))
}

export class InferFinalizedBlueprintsCommand extends BaseWorkflowCommand<BlueprintRangeCommitReceipt> {
  static readonly MAX_ITEMS_PER_BATCH = FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE

  constructor(
    generationDependencies?: WorkflowGenerationRuntimeDependencies,
    private readonly commitMissingBlueprints?: (
      request: BlueprintMissingFinalizedCommitRequest,
    ) => Promise<BlueprintRangeCommitReceipt>,
    private readonly batchInput?: FinalizedBlueprintBatchInput,
  ) {
    super(generationDependencies)
  }

  async execute(params: CommandExecuteParams): Promise<BlueprintRangeCommitReceipt> {
    const { context } = params
    const configSummary = this.batchInput?.novelConfigSummary.trim() ?? ''
    if (!configSummary) {
      throw authorError(context.interfaceLocale, { note: EMPTY_PROJECT_CORE_NOTE })
    }

    const rawChapters = this.batchInput?.chapters
    if (!rawChapters || rawChapters.length === 0) {
      throw authorError(context.interfaceLocale, { note: NO_CHAPTERS_NOTE })
    }

    const orderedChapters = [...rawChapters].sort((left, right) => left.number - right.number)
    const startChapter = orderedChapters[0]?.number
    const endChapter = orderedChapters.at(-1)?.number
    if (
      startChapter === undefined
      || endChapter === undefined
      || orderedChapters.length > InferFinalizedBlueprintsCommand.MAX_ITEMS_PER_BATCH
      || orderedChapters.some((chapter, index) => chapter.number !== startChapter + index)
    ) {
      throw authorError(context.interfaceLocale, { note: RANGE_INVALID_NOTE })
    }

    const projectSession = requireWorkflowProjectSession(context)
    const writingLanguage = workflowWritingLanguage(context)
    const project = useProjectStore.getState().currentProject
    if (
      !project
      || !sameProjectSessionContext(projectSession, projectSessionContextFromProject(project))
    ) {
      throw authorError(context.interfaceLocale, { note: PROJECT_CHANGED_NOTE })
    }

    const template = await resolvePromptTemplate(
      'infer_single_chapter_blueprint',
      projectSession,
      writingLanguage,
    )
    if (!template) {
      throw authorError(context.interfaceLocale, { note: TEMPLATE_MISSING_NOTE })
    }

    planContiguousFinalizedSubBatches(
      orderedChapters,
      context.generationModelId,
      writingLanguage,
      context.interfaceLocale,
      createBlueprintInferenceBudgetEstimator({
        configSummary,
        savedBlueprints: this.batchInput?.existingBlueprints,
        planningSkillContent: context.writingSkills?.planning?.content,
        templateContent: template.content,
        taskGuidance: template.taskGuidance,
        systemRole: template.systemRole,
        writingLanguage,
      }),
    )

    return this.executeWithGenerationRuntime(
      params,
      () => this.executeWithinGeneration(params, orderedChapters, configSummary, template),
      {
        operation: 'infer-finalized-blueprints',
        promptKeys: ['infer_single_chapter_blueprint'],
        skillStages: ['planning'],
        output: 'structured-data',
        selectedFinalizedDraftIds: orderedChapters.map(chapter => chapter.draftId),
        retryNonce: `batch:${startChapter}-${endChapter}`,
      },
    )
  }

  private async executeWithinGeneration(
    { context, callbacks }: CommandExecuteParams,
    orderedChapters: readonly FinalizedChapterForBlueprintInference[],
    configSummary: string,
    template: PromptTemplate,
  ): Promise<BlueprintRangeCommitReceipt> {
    const projectSession = requireWorkflowProjectSession(context)
    const writingLanguage = workflowWritingLanguage(context)
    const text = (zhCNText: string, enUSText: string) => workflowUiText(context, zhCNText, enUSText)
    const project = useProjectStore.getState().currentProject
    if (
      !project
      || !sameProjectSessionContext(projectSession, projectSessionContextFromProject(project))
    ) {
      throw authorError(context.interfaceLocale, { note: PROJECT_CHANGED_NOTE })
    }

    const startChapter = orderedChapters[0]!.number
    const endChapter = orderedChapters.at(-1)!.number
    const priorBlueprints = [...(this.batchInput?.existingBlueprints ?? [])].sort(
      (left, right) => left.chapterNumber - right.chapterNumber,
    )
    const plannedBatches = planContiguousFinalizedSubBatches(
      orderedChapters,
      context.generationModelId,
      writingLanguage,
      context.interfaceLocale,
      createBlueprintInferenceBudgetEstimator({
        configSummary,
        savedBlueprints: priorBlueprints,
        planningSkillContent: context.writingSkills?.planning?.content,
        templateContent: template.content,
        taskGuidance: template.taskGuidance,
        systemRole: template.systemRole,
        writingLanguage,
      }),
    )
    const titlesRepeat = this.batchInput?.finalizedBlueprintTitlesRepeat === true
    const promptTitle = (chapter: FinalizedChapterForBlueprintInference): string =>
      authorChapterTitle(chapter, titlesRepeat) ? chapter.title : ''

    const contract: StructuredBatchContract<FinalizedChapterForBlueprintInference, ChapterBlueprint> = {
      buildTask: ({ items, validatedPrefix }) => {
        const activeChapterNumbers = items.map(item => item.number)
        const rangeLabel = activeChapterNumbers.length === 1
          ? `${activeChapterNumbers[0]}`
          : `${activeChapterNumbers[0]}–${activeChapterNumbers.at(-1)}`
        callbacks.log(text(
          `  正在反推第 ${rangeLabel} 章蓝图...`,
          `  Inferring blueprints for Chapter ${rangeLabel}...`,
        ))
        return buildBlueprintInferenceTask({
          template,
          writingLanguage,
          items,
          previous: [
            ...priorBlueprints.filter(blueprint => blueprint.chapterNumber < items[0]!.number),
            ...validatedPrefix,
          ],
          configSummary,
          chapterHeading: chapter =>
            promptChapterHeading(writingLanguage, chapter.number, promptTitle(chapter)),
          chapterTitle: promptTitle,
          activeChapterNumbers,
          purpose: 'infer-finalized-chapter-blueprints',
          blueprintsBeforeGlobal: true,
        })
      },
      inputKey: chapter => chapter.number,
      outputKey: blueprint => blueprint.chapterNumber,
      decode: (content, items) =>
        parseBlueprintSemanticResponseText(
          content,
          items.map(item => item.number),
        ).map(blueprint => ({
          ...withoutBlueprintBridge(blueprint),
          newCharacterCandidates: [],
          userGuidance: '',
          notes: '',
          notesUpdatedAt: '',
        })),
      validateItem: validateBlueprintSemanticItem,
    }

    const execution = this.requireGenerationExecution()
    const planningSession = injectWritingSkillIntoSession(execution.session, context, 'planning')
    const batch = await createStructuredBatchExecutor({
      contract,
      session: planningSession,
      writingLanguage,
      onAttempt: receipt => this.reportGenerationPromptBudget(callbacks, receipt),
    }).execute({
      items: orderedChapters,
      batches: plannedBatches,
      limits: { maxBatchItems: InferFinalizedBlueprintsCommand.MAX_ITEMS_PER_BATCH },
      signal: execution.signal,
    })

    if (!batch.ok) {
      if (batch.failure.terminal) throw batch.failure.terminal
      const errorCode = codeOf(batch.failure.failure)
      if (errorCode) {
        callbacks.log(text(`蓝图反推停止原因：${errorCode}`, `Blueprint inference stop reason: ${errorCode}`))
      }
      if (batch.failure.detail) {
        callbacks.log(text(`蓝图反推诊断：${batch.failure.detail}`, `Blueprint inference diagnostic: ${batch.failure.detail}`))
      }
      const reason = failureText(context.interfaceLocale, batch.failure.failure)
      callbacks.log(text(`蓝图反推没完成：${reason}`, `Blueprint inference did not finish: ${reason}`))
      throw authorError(
        context.interfaceLocale,
        titledFailure(GENERATION_FAILED_TITLE, batch.failure.failure),
      )
    }

    this.assertNotCancelled(context)
    const authorTitles = new Map(
      orderedChapters.map(chapter => [chapter.number, authorChapterTitle(chapter, titlesRepeat)]),
    )
    const commitRequest: BlueprintMissingFinalizedCommitRequest = {
      operationId: `infer-finalized-blueprints-${context.runId}-${startChapter}-${endChapter}`,
      ...(context.mainGenerationRunHandle
        ? { generationRunHandle: context.mainGenerationRunHandle }
        : {}),
      startChapter,
      endChapter,
      expectedFinalizedSources: orderedChapters.map(chapter => ({
        chapterNumber: chapter.number,
        draftId: chapter.draftId,
        contentHash: chapter.contentHash,
      })),
      blueprints: batch.items.map(blueprint => ({
        ...blueprint,
        title: authorTitles.get(blueprint.chapterNumber) || blueprint.title,
        newCharacterCandidates: [],
      })),
    }

    let commitReceipt: BlueprintRangeCommitReceipt
    if (this.commitMissingBlueprints) {
      commitReceipt = await this.commitMissingBlueprints(commitRequest)
    } else {
      const commit = await ipc.invokeWithProjectSession(
        projectSession,
        'db:blueprint-commit-missing',
        commitRequest,
        context.projectPath,
      )
      if (!commit.success || !commit.receipt) {
        throw authorError(
          context.interfaceLocale,
          titledFallback(SAVE_FAILED_TITLE, specificWriteFailure(commit)),
        )
      }
      commitReceipt = commit.receipt
    }

    if (commitReceipt.snapshot.length !== orderedChapters.length) {
      throw authorError(context.interfaceLocale, { note: RECEIPT_INCOMPLETE_NOTE })
    }

    context.data.blueprintCommitReceipt = commitReceipt
    this.notifyRefresh(['fileTree', 'blueprints'], context.projectPath, projectSession)

    try {
      const syncReceipt = await retryDirectoryCharacterSync(
        commitReceipt.characterSyncOperation.operationId,
        context.projectPath,
        projectSession,
        context.interfaceLocale,
      )
      context.data.blueprintCharacterSyncReceipt = syncReceipt
    } catch (syncError) {
      throw authorError(
        context.interfaceLocale,
        titledFallback(CHARACTER_SYNC_FAILED_NOTE, caughtFailure(syncError)),
        { cause: syncError },
      )
    }

    const retainedCount = commitReceipt.characterSyncInput.filter(
      item => item.retainedByFillEmpty === true,
    ).length
    const addedCount = commitReceipt.snapshot.length - retainedCount
    callbacks.log(text(
      retainedCount > 0
        ? `第 ${startChapter}–${endChapter} 章处理完成：新增 ${addedCount} 章，保留已有 ${retainedCount} 章`
        : `第 ${startChapter}–${endChapter} 章蓝图已保存（${addedCount} 章）`,
      retainedCount > 0
        ? `Chapters ${startChapter}–${endChapter} saved: ${addedCount} added, ${retainedCount} existing kept`
        : `Saved blueprints for Chapters ${startChapter}–${endChapter} (${addedCount})`,
    ))
    return commitReceipt
  }
}
