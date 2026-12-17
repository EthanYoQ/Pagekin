import { authorError, catalogNote, titledFailure, titledFallback } from '../../../i18n/app-errors'
import { specificWriteFailure } from '../../specific-write-failure'
import { codeOf, note } from '../../../shared/failure'
import type { BlueprintRangeCommitReceipt, BlueprintRangeCommitRequest } from '../../../../electron/repositories/blueprint-repository'
import type { WorkflowContext } from '../../../stores/workflow-store'
import { BaseWorkflowCommand, injectWritingSkillIntoSession, type CommandExecuteParams, type WorkflowGenerationRuntimeDependencies } from './base-command'
import { useProjectStore } from '../../../stores/project-store'
import { resolvePromptTemplate } from '../../prompt-templates'
import { ipc } from '../../ipc-client'
import { projectSessionContextFromProject, sameProjectSessionContext } from '../../../shared/project-session-context'
import { requireWorkflowProjectSession, workflowUiText, workflowWritingLanguage } from '../workflow-project-session'
import { promptChapterHeading } from '../../prompt-language'
import { authorChapterTitle } from '../../chapter-retitle-rules'
import { withoutBlueprintBridge } from '../../../shared/blueprint-bridge-fields'
import { createStructuredBatchExecutor, type StructuredBatchContract } from '../structured-batch-executor'
import type { ChapterBlueprint } from '../directory-workflow'
import { parseBlueprintSemanticResponseText, validateBlueprintSemanticItem } from '../../../shared/blueprint-semantic-contract'
import { retryDirectoryCharacterSync } from '../directory-character-sync-recovery'
import { buildBlueprintInferenceTask, type BlueprintInferenceChapter } from '../blueprint-inference-task'

function orderedInferenceChapters(context: WorkflowContext, limit: number): BlueprintInferenceChapter[] {
  const raw = context.data.chapters
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('INFER_FINALIZED_BLUEPRINT_CHAPTERS_REQUIRED')
  const chapters = [...raw as BlueprintInferenceChapter[]].sort((left, right) => left.number - right.number)
  if (chapters.length > limit || chapters.some((chapter, index) => chapter.number !== chapters[0]!.number + index)) {
    throw new Error('INFER_FINALIZED_BLUEPRINT_RANGE_INVALID')
  }
  return chapters
}

export class InferFinalizedBlueprintsCommand extends BaseWorkflowCommand<void> {
  private static readonly MAX_ITEMS_PER_BATCH = 3

  constructor(
    generationDependencies?: WorkflowGenerationRuntimeDependencies,
    private readonly commitBlueprintRange?: (
      request: BlueprintRangeCommitRequest,
    ) => Promise<BlueprintRangeCommitReceipt>,
  ) {
    super(generationDependencies)
  }

  async execute(params: CommandExecuteParams): Promise<void> {
    const chapters = orderedInferenceChapters(params.context, InferFinalizedBlueprintsCommand.MAX_ITEMS_PER_BATCH)
    const configSummary = typeof params.context.data.novelConfigSummary === 'string'
      ? params.context.data.novelConfigSummary
      : ''
    const prior = this.priorBlueprints(params.context)
    const authorInputs = [
      ...chapters.map(chapter => ({
        id: `infer-finalized-blueprint:chapter:${chapter.number}`,
        text: JSON.stringify({
          chapterNumber: chapter.number,
          title: chapter.title,
          content: chapter.content,
        }),
      })),
      ...(configSummary ? [{ id: 'infer-finalized-blueprint:config', text: configSummary }] : []),
      ...(prior.length > 0 ? [{
        id: 'infer-finalized-blueprint:prior',
        text: JSON.stringify(prior.map(chapter => ({
          chapterNumber: chapter.chapterNumber,
          title: chapter.title,
          keyEvents: chapter.keyEvents,
        }))),
      }] : []),
    ]
    return this.executeWithGenerationRuntime('structured', params, () => this.executeWithinGeneration(params), {
      operation: 'infer-finalized-blueprints',
      promptKeys: ['infer_single_chapter_blueprint'],
      skillStages: ['planning'],
      output: 'structured-data',
      selectedBlueprintChapterNumbers: chapters.map(chapter => chapter.number),
      authorInputs,
    })
  }

  private priorBlueprints(context: WorkflowContext): ChapterBlueprint[] {
    const raw = context.data.inferredBlueprintPrior
    return Array.isArray(raw) ? raw as ChapterBlueprint[] : []
  }

  private async executeWithinGeneration({ context, callbacks }: CommandExecuteParams): Promise<void> {
    const projectSession = requireWorkflowProjectSession(context)
    const writingLanguage = workflowWritingLanguage(context)
    const text = (zhCNText: string, enUSText: string) => workflowUiText(context, zhCNText, enUSText)
    const project = useProjectStore.getState().currentProject
    if (!project || !sameProjectSessionContext(
      projectSession,
      projectSessionContextFromProject(project),
    )) throw authorError(context.interfaceLocale, { note: note(
      '当前项目已切换，蓝图反推已停止，已保存的蓝图保留',
      'The project changed, so blueprint inference stopped. Blueprints already saved are kept.',
      'プロジェクトが切り替わったため、ブループリントの推定を停止しました。保存済みのブループリントは残ります。',
    ) })

    const chapters = orderedInferenceChapters(context, InferFinalizedBlueprintsCommand.MAX_ITEMS_PER_BATCH)
    const configSummary = typeof context.data.novelConfigSummary === 'string' ? context.data.novelConfigSummary : ''
    if (!configSummary.trim()) throw authorError(context.interfaceLocale, { note: note(
      '没有读到作品设定，这次没有写入蓝图。请再点一次重试。',
      'The book settings could not be read, so no blueprints were written. Try again.',
      '作品設定を読み込めなかったため、今回のブループリントは書き込んでいません。もう一度お試しください。',
    ) })
    const prior = this.priorBlueprints(context)
    const titlesRepeat = context.data.finalizedBlueprintTitlesRepeat === true
    const authorTitles = new Map(chapters.map(chapter => [chapter.number, authorChapterTitle(chapter, titlesRepeat)] as const))
    const template = await resolvePromptTemplate('infer_single_chapter_blueprint', projectSession, writingLanguage)
    if (!template) throw authorError(context.interfaceLocale, { note: note(
      '缺蓝图反推提示词，未写入。请到设置恢复。',
      'The blueprint inference prompt is missing, so no blueprints were written. Restore it in Settings > Prompt templates.',
      'ブループリント推定用のプロンプトがないため、ブループリントは書き込まれていません。設定の「プロンプトテンプレート」で復元してください。',
    ) })

    const startChapter = chapters[0]!.number
    const endChapter = chapters.at(-1)!.number
    let activeChapterNumbers: number[] = []
    const contract: StructuredBatchContract<BlueprintInferenceChapter, ChapterBlueprint> = {
      buildTask: ({ items, validatedPrefix }) => {
        activeChapterNumbers = items.map(item => item.number)
        callbacks.log(text(
          `  正在反推第 ${activeChapterNumbers[0]}–${activeChapterNumbers.at(-1)} 章...`,
          `  Inferring Chapters ${activeChapterNumbers[0]}–${activeChapterNumbers.at(-1)}...`,
        ))
        return buildBlueprintInferenceTask({
          template,
          writingLanguage,
          items,
          previous: [...prior, ...validatedPrefix],
          configSummary,
          chapterHeading: chapter => promptChapterHeading(
            writingLanguage,
            chapter.number,
            authorTitles.get(chapter.number) ? chapter.title : '',
          ),
          chapterTitle: chapter => authorTitles.get(chapter.number) ? chapter.title : '',
          activeChapterNumbers,
          purpose: 'infer-finalized-blueprints',
        })
      },
      inputKey: chapter => chapter.number,
      outputKey: blueprint => blueprint.chapterNumber,
      decode: content => parseBlueprintSemanticResponseText(content, activeChapterNumbers)
        .map(blueprint => ({
          ...withoutBlueprintBridge(blueprint),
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
      items: chapters,
      limits: { maxBatchItems: InferFinalizedBlueprintsCommand.MAX_ITEMS_PER_BATCH },
      signal: execution.signal,
    })
    if (!batch.ok) {
      if (batch.failure.terminal) throw batch.failure.terminal
      const code = codeOf(batch.failure.failure)
      if (code) callbacks.log(text(`蓝图反推停止原因：${code}`, `Blueprint inference stop reason: ${code}`))
      if (batch.failure.detail) callbacks.log(text(`蓝图反推诊断：${batch.failure.detail}`, `Blueprint inference diagnostic: ${batch.failure.detail}`))
      throw authorError(context.interfaceLocale, titledFailure(note(
        '这批蓝图没有写入，之前已保存的保留。',
        'No blueprints were saved for this batch; earlier batches are kept.',
        'このバッチのブループリントは保存していません。以前に保存した分は残ります。',
      ), batch.failure.failure))
    }

    this.assertNotCancelled(context)
    const commitRequest: BlueprintRangeCommitRequest = {
      mode: 'replace-range',
      operationId: `infer-finalized-blueprints-${context.runId}-${startChapter}-${endChapter}`,
      ...(context.mainGenerationRunHandle ? { generationRunHandle: context.mainGenerationRunHandle } : {}),
      fillMissing: true,
      startChapter,
      endChapter,
      blueprints: batch.items.map(blueprint => ({
        ...blueprint,
        title: authorTitles.get(blueprint.chapterNumber) || blueprint.title,
      })),
    }
    let commitReceipt: BlueprintRangeCommitReceipt
    if (this.commitBlueprintRange) {
      commitReceipt = await this.commitBlueprintRange(commitRequest)
    } else {
      const commit = await ipc.invokeWithProjectSession(
        projectSession,
        'db:blueprint-commit-range',
        commitRequest,
        context.projectPath,
      ).catch(() => {
        callbacks.log(text('蓝图反推保存失败', 'Blueprint inference could not be saved'))
        throw authorError(context.interfaceLocale, { note: note(
          '这批蓝图没写入，可能设定或蓝图变过。请再点一次重试。',
          'No blueprints were saved for this batch; earlier batches are kept. A manuscript chapter’s blueprint or the book settings may have changed during inference. Click “Infer blueprints for finalized chapters without one” to try again.',
          'このバッチのブループリントは保存していません。以前に保存した分は残ります。推定中に章のブループリントまたは作品設定が変わった可能性があります。もう一度「ブループリントのない定稿章のブループリントを推定」を選んでください。',
        ) })
      })
      if (!commit.success || !commit.receipt) {
        throw authorError(context.interfaceLocale, titledFallback(note(
          '这批反推的蓝图没有保存',
          'The inferred blueprints for this batch were not saved.',
          'このバッチで推定したブループリントは保存していません。',
        ), specificWriteFailure(commit)))
      }
      commitReceipt = commit.receipt
    }
    if (commitReceipt.snapshot.length !== chapters.length) {
      throw authorError(context.interfaceLocale, { note: note(
        '蓝图保存回执覆盖不完整，这批蓝图结果不能确认',
        'The blueprint save receipt is incomplete, so this batch could not be confirmed.',
        'ブループリント保存の記録が完全でないため、このバッチの結果を確認できません。',
      ) })
    }

    const writtenChapters = new Set(
      commitReceipt.characterSyncInput
        .filter(blueprint => !blueprint.retainedByFillEmpty)
        .map(blueprint => blueprint.chapterNumber),
    )
    context.data.lastInferredBlueprints = commitReceipt.snapshot
      .filter(blueprint => writtenChapters.has(blueprint.chapterNumber))
    this.notifyRefresh(['blueprints'], context.projectPath, projectSession)
    const keptCount = chapters.length - writtenChapters.size
    callbacks.log(text(
      `蓝图反推已保存：第 ${startChapter}–${endChapter} 章，写入 ${writtenChapters.size} 章${keptCount > 0 ? `，跳过已有蓝图的 ${keptCount} 章` : ''}`,
      `Blueprint inference saved for Chapters ${startChapter}–${endChapter}: ${writtenChapters.size} written${keptCount > 0 ? `; ${keptCount} already had a blueprint and were skipped` : ''}`,
    ))
    try {
      await retryDirectoryCharacterSync(
        commitReceipt.characterSyncOperation.operationId,
        context.projectPath,
        projectSession,
        context.interfaceLocale,
      )
    } catch {
      throw authorError(context.interfaceLocale, { note: catalogNote(
        'error.importBlueprintSyncFailed',
        { start: startChapter, end: endChapter },
      ) })
    }
  }
}
