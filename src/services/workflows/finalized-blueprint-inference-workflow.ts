import { authorError } from '../../i18n/app-errors'
import { errorLocaleForRun, localize } from '../../i18n/core'
import type { Locale } from '../../i18n/types'
import { note } from '../../shared/failure'
import { pluralEn } from '../../shared/plural-en'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  blueprintChapterOversizedNote,
  latestFinalizedDraftPerChapter,
  planBlueprintInferenceBatches,
} from '../../shared/finalized-blueprint-inference'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import {
  projectSessionContextFromProject,
  sameProjectPathKey,
  sameProjectSessionContext,
} from '../../shared/project-session-context'
import type { WritingLanguage } from '../../shared/writing-language'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { useProjectStore } from '../../stores/project-store'
import { workflowResourceKey, type WorkflowContext, type WorkflowDefinition } from '../../stores/workflow-store'
import { chapterTitlesAllRepeat } from '../chapter-retitle-rules'
import {
  buildProjectCoreSummary,
  loadFinalizedChaptersWithoutBlueprint,
} from '../finalized-blueprint-inference'
import { ipc } from '../ipc-client'
import { resolvePromptTemplate, type PromptTemplate } from '../prompt-templates'
import {
  createBlueprintInferenceBudgetEstimator,
  resolveBlueprintModelBatchProfile,
} from './blueprint-inference-task'
import type { ChapterBlueprint } from './directory-workflow'
import {
  EMPTY_PROJECT_CORE_NOTE,
  InferFinalizedBlueprintsCommand,
  type FinalizedBlueprintBatchInput,
  type FinalizedChapterForBlueprintInference,
} from './commands/infer-finalized-blueprints.command'
import { isWorkflowCancellation, WorkflowCancelledError } from './workflow-cancellation'
import { requireWorkflowProjectSession, workflowWritingLanguage } from './workflow-project-session'

const PROJECT_SWITCHED_BEFORE_START_NOTE = note(
  '作品已切换，无法开始反推蓝图。',
  'The project changed, so blueprint inference could not start.',
  '作品が切り替わったため、ブループリントの推定を開始できませんでした。',
)

const FINALIZED_SOURCE_CHANGED_NOTE = note(
  '定稿章节在反推期间发生变化，请重新打开弹窗再试。',
  'A finalized chapter changed during inference. Reopen the dialog and try again.',
  '推定中に定稿章が変更されました。ダイアログを開き直してもう一度お試しください。',
)

function runBatchWithIndependentGenerationRoot<T>(
  context: WorkflowContext,
  run: () => Promise<T>,
): Promise<T> {
  context.mainGenerationRootHandle = undefined
  context.mainGenerationRunHandle = undefined
  return run()
}

async function resolveInferenceTemplateSafely(
  projectSession: ProjectSessionContext,
  writingLanguage: WritingLanguage,
): Promise<PromptTemplate | undefined> {
  try {
    return await resolvePromptTemplate('infer_single_chapter_blueprint', projectSession, writingLanguage)
  } catch {
    return undefined
  }
}

export { buildProjectCoreSummary }

export function createFinalizedBlueprintInferenceWorkflow(
  expectedProjectPath: string,
  sourceProjectSession: ProjectSessionContext,
  frozenUiLocale: Locale = useLocaleStore.getState().locale,
): WorkflowDefinition {
  const projectAtStart = useProjectStore.getState().currentProject
  const currentProjectSession = projectSessionContextFromProject(projectAtStart)
  if (
    !projectAtStart
    || !currentProjectSession
    || !sameProjectPathKey(projectAtStart.path, expectedProjectPath)
    || !sameProjectSessionContext(sourceProjectSession, currentProjectSession)
  ) {
    throw authorError(errorLocaleForRun(frozenUiLocale, currentInterfaceLocale()), {
      note: PROJECT_SWITCHED_BEFORE_START_NOTE,
    })
  }
  const projectSession = Object.freeze({ ...sourceProjectSession })

  return {
    type: 'finalized_blueprint_inference',
    uiLocale: frozenUiLocale,
    title: localize(
      frozenUiLocale,
      '为缺蓝图的定稿章反推蓝图',
      'Infer blueprints for finalized chapters without one',
    ),
    projectPath: expectedProjectPath,
    projectSession,
    resourceKeys: [
      workflowResourceKey('blueprints'),
      workflowResourceKey('character-roster'),
    ],
    readResourceKeys: [
      workflowResourceKey('novel-config'),
      workflowResourceKey('architecture'),
    ],
    skillStages: ['planning'],
    steps: [
      {
        name: { key: 'blueprints.infer-finalized' },
        executor: async (step, context, callbacks) => {
          const session = requireWorkflowProjectSession(context)
          const writingLanguage = workflowWritingLanguage(context)
          const loadRequiredCoreSummary = async (): Promise<string> => {
            const core = await ipc.invokeWithProjectSession(
              session,
              'db:project-core-get',
              expectedProjectPath,
            )
            const summary = buildProjectCoreSummary(core, writingLanguage)
            if (!summary) {
              throw authorError(context.interfaceLocale, { note: EMPTY_PROJECT_CORE_NOTE })
            }
            return summary
          }

          const initialConfigSummary = await loadRequiredCoreSummary()

          const initialMissing = await loadFinalizedChaptersWithoutBlueprint(
            expectedProjectPath,
            session,
          )
          if (initialMissing.length === 0) {
            const doneCopy = localize(
              frozenUiLocale,
              '所有已定稿章节都已有蓝图',
              'All finalized chapters already have blueprints',
            )
            callbacks.log(doneCopy)
            callbacks.setProgress(100)
            return doneCopy
          }

          const initialSavedBlueprints = await ipc.invokeWithProjectSession(
            session,
            'db:blueprint-get-all',
            expectedProjectPath,
          )
          const template = await resolveInferenceTemplateSafely(session, writingLanguage)
          const planningSkillContent = context.writingSkills?.planning?.content
          const createEstimator = (
            configSummary: string,
            savedBlueprints: readonly ChapterBlueprint[],
          ) => createBlueprintInferenceBudgetEstimator({
            configSummary,
            savedBlueprints,
            planningSkillContent,
            templateContent: template?.content,
            taskGuidance: template?.taskGuidance,
            systemRole: template?.systemRole,
            writingLanguage,
          })
          const initialEstimator = createEstimator(initialConfigSummary, initialSavedBlueprints)

          const initialModelProfile = resolveBlueprintModelBatchProfile(
            context.generationModelId,
            {
              operation: 'infer-finalized-blueprints',
              writingLanguage,
            },
          )
          const planned = planBlueprintInferenceBatches(initialMissing, {
            contextWindowTokens: initialModelProfile.contextWindowTokens,
            maxBatchSize: FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
            maxOutputTokens: initialModelProfile.maxOutputTokens,
            reasoningActive: initialModelProfile.reasoningActive,
            writingLanguage,
            extraPromptBytesForBatch: initialEstimator.forPlannedChapters(
              initialMissing.map(chapter => chapter.chapterNumber),
            ),
            chapterByteMultiplier: initialEstimator.chapterByteMultiplier,
          })
          if (planned.oversizedChapters.length > 0) {
            throw authorError(context.interfaceLocale, {
              note: blueprintChapterOversizedNote(planned.oversizedChapters[0]!.chapterNumber),
            })
          }

          const allDrafts = await ipc.invokeWithProjectSession(
            session,
            'db:draft-list-all',
            expectedProjectPath,
          )
          const latestFinalized = latestFinalizedDraftPerChapter(allDrafts)
          const finalizedBlueprintTitlesRepeat = chapterTitlesAllRepeat(
            latestFinalized.map(draft => ({
              number: draft.chapterNumber,
              title: draft.chapterTitle ?? '',
            })),
          )

          callbacks.log(localize(
            frozenUiLocale,
            `准备为 ${initialMissing.length} 章缺蓝图的定稿章分 ${planned.batches.length} 批反推蓝图...`,
            `Inferring missing blueprints for ${initialMissing.length} finalized ${pluralEn(initialMissing.length, 'chapter')} across ${planned.batches.length} ${pluralEn(planned.batches.length, 'batch', 'batches')}...`,
          ))
          callbacks.setProgress(5)

          let inferredCount = 0
          for (let batchIndex = 0; batchIndex < planned.batches.length; batchIndex += 1) {
            if (context.cancelled || context.cancelRequested) {
              throw new WorkflowCancelledError(localize(frozenUiLocale, '工作流已取消', 'Workflow was cancelled.'))
            }

            let savedBlueprints = batchIndex === 0
              ? initialSavedBlueprints
              : await ipc.invokeWithProjectSession(
                  session,
                  'db:blueprint-get-all',
                  expectedProjectPath,
                )
            const savedChapters = new Set(savedBlueprints.map(blueprint => blueprint.chapterNumber))
            const remainingInBatch = planned.batches[batchIndex]!.filter(
              target => !savedChapters.has(target.chapterNumber),
            )

            if (remainingInBatch.length === 0) {
              callbacks.setProgress(5 + Math.round(((batchIndex + 1) / planned.batches.length) * 90))
              continue
            }

            const batchConfigSummary = batchIndex === 0
              ? initialConfigSummary
              : await loadRequiredCoreSummary()
            const subEstimator = batchIndex === 0
              ? initialEstimator
              : createEstimator(batchConfigSummary, savedBlueprints)

            const subModelProfile = resolveBlueprintModelBatchProfile(
              context.generationModelId,
              {
                operation: 'infer-finalized-blueprints',
                writingLanguage,
              },
            )
            const subPlan = planBlueprintInferenceBatches(remainingInBatch, {
              contextWindowTokens: subModelProfile.contextWindowTokens,
              maxBatchSize: FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
              maxOutputTokens: subModelProfile.maxOutputTokens,
              reasoningActive: subModelProfile.reasoningActive,
              writingLanguage,
              extraPromptBytesForBatch: subEstimator.forPlannedChapters(
                remainingInBatch.map(chapter => chapter.chapterNumber),
              ),
              chapterByteMultiplier: subEstimator.chapterByteMultiplier,
            })
            if (subPlan.oversizedChapters.length > 0) {
              throw authorError(context.interfaceLocale, {
                note: blueprintChapterOversizedNote(subPlan.oversizedChapters[0]!.chapterNumber),
              })
            }

            for (let subIndex = 0; subIndex < subPlan.batches.length; subIndex += 1) {
              if (context.cancelled || context.cancelRequested) {
                throw new WorkflowCancelledError(localize(frozenUiLocale, '工作流已取消', 'Workflow was cancelled.'))
              }

              const novelConfigSummary = subIndex === 0
                ? batchConfigSummary
                : await loadRequiredCoreSummary()
              if (subIndex > 0) {
                savedBlueprints = await ipc.invokeWithProjectSession(
                  session,
                  'db:blueprint-get-all',
                  expectedProjectPath,
                )
              }
              const subBatch = subPlan.batches[subIndex]!
              const firstChapterNumber = subBatch[0]!.chapterNumber
              const priorBlueprints = savedBlueprints
                .filter(blueprint => blueprint.chapterNumber < firstChapterNumber)
                .sort((left, right) => left.chapterNumber - right.chapterNumber)

              const loadedChapters: FinalizedChapterForBlueprintInference[] = []
              for (const item of subBatch) {
                const fullDraft = await ipc.invokeWithProjectSession(
                  session,
                  'db:draft-get-full',
                  item.draftId,
                  expectedProjectPath,
                )
                if (
                  !fullDraft
                  || fullDraft.status !== 'finalized'
                  || fullDraft.chapterNumber !== item.chapterNumber
                ) {
                  throw authorError(context.interfaceLocale, {
                    code: 'GENERATION_FINALIZED_SOURCE_NOT_CURRENT',
                    note: FINALIZED_SOURCE_CHANGED_NOTE,
                  })
                }
                loadedChapters.push({
                  draftId: item.draftId,
                  number: item.chapterNumber,
                  title: fullDraft.chapterTitle || item.title,
                  content: fullDraft.content,
                  wordCount: fullDraft.wordCount,
                  contentBytes: item.contentBytes,
                  contentHash: item.contentHash,
                })
              }

              const batchInput: FinalizedBlueprintBatchInput = {
                novelConfigSummary,
                existingBlueprints: priorBlueprints,
                finalizedBlueprintTitlesRepeat,
                chapters: loadedChapters,
              }

              try {
                const receipt = await runBatchWithIndependentGenerationRoot(
                  context,
                  () =>
                    new InferFinalizedBlueprintsCommand(undefined, undefined, batchInput).execute({
                      step,
                      context,
                      callbacks,
                    }),
                )
                const addedInSubBatch = receipt.characterSyncInput.filter(
                  entry => entry.retainedByFillEmpty !== true,
                ).length
                inferredCount += addedInSubBatch
              } catch (error) {
                if (context.cancelled && isWorkflowCancellation(error)) {
                  throw new WorkflowCancelledError(localize(frozenUiLocale, '工作流已取消', 'Workflow was cancelled.'))
                }
                throw error
              }
            }

            callbacks.setProgress(5 + Math.round(((batchIndex + 1) / planned.batches.length) * 90))
          }

          callbacks.setProgress(100)
          return localize(
            frozenUiLocale,
            `已补齐 ${inferredCount} 章蓝图`,
            `Inferred ${inferredCount} missing chapter ${pluralEn(inferredCount, 'blueprint')}`,
          )
        },
      },
    ],
    onComplete: {
      mode: 'silent',
      message: localize(
        frozenUiLocale,
        '缺蓝图的定稿章已反推完成。',
        'Missing blueprints for finalized chapters have been inferred.',
      ),
    },
  }
}
