import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { workflowResourceKey, type WorkflowDefinition } from '../../stores/workflow-store'
import { useProjectStore } from '../../stores/project-store'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { projectSessionContextFromProject, sameProjectPathKey, sameProjectSessionContext } from '../../shared/project-session-context'
import { authorError } from '../../i18n/app-errors'
import { errorLocaleForRun, selectCopy } from '../../i18n/core'
import type { Locale } from '../../i18n/types'
import { note } from '../../shared/failure'
import { ipc } from '../ipc-client'
import { promptLanguageText } from '../prompt-language'
import type { WritingLanguage } from '../../shared/writing-language'
import { requireWorkflowProjectSession, workflowWritingLanguage } from './workflow-project-session'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  finalizedBlueprintInferenceBatches,
  loadFinalizedChaptersWithoutBlueprint,
} from '../finalized-blueprint-inference'
import type { BlueprintInferenceChapter } from './blueprint-inference-task'
import type { ChapterBlueprint } from './directory-workflow'
import { WorkflowCancelledError } from './workflow-cancellation'
import { importedTitlesRepeat } from '../chapter-retitle-rules'

export interface FinalizedBlueprintInferenceWorkflowParams {
  chapterNumbers: readonly number[]
}

function configSummaryText(
  core: { genre: string; coreOutline: string; worldSetting: string; protagonistProfile: string } | null,
  writingLanguage: WritingLanguage,
): string {
  if (!core) {
    return promptLanguageText(writingLanguage, '（配置概要不可用）', '(configuration summary unavailable)')
  }
  const none = promptLanguageText(writingLanguage, '（无）', '(none)')
  return promptLanguageText(
    writingLanguage,
    `类型: ${core.genre || none}\n大纲: ${core.coreOutline || none}\n世界观: ${core.worldSetting || none}\n主角: ${core.protagonistProfile || none}`,
    `Genre: ${core.genre || none}\nOutline: ${core.coreOutline || none}\nWorld: ${core.worldSetting || none}\nProtagonist: ${core.protagonistProfile || none}`,
  )
}

export function createFinalizedBlueprintInferenceWorkflow(
  params: FinalizedBlueprintInferenceWorkflowParams,
  projectPath: string,
  sourceProjectSession: ProjectSessionContext,
  frozenUiLocale: Locale = useLocaleStore.getState().locale,
): WorkflowDefinition {
  const projectAtStart = useProjectStore.getState().currentProject
  const currentProjectSession = projectSessionContextFromProject(projectAtStart)
  if (
    !projectAtStart
    || !currentProjectSession
    || !sameProjectPathKey(projectAtStart.path, projectPath)
    || !sameProjectSessionContext(sourceProjectSession, currentProjectSession)
  ) {
    throw authorError(errorLocaleForRun(frozenUiLocale, currentInterfaceLocale()), { note: note(
      '项目已切换，无法启动蓝图反推',
      'The project changed, so blueprint inference could not start.',
      'プロジェクトが切り替わったため、ブループリントの推定を開始できませんでした。',
    ) })
  }
  const projectSession = Object.freeze({ ...sourceProjectSession })
  const chapterNumbers = [...new Set(params.chapterNumbers)]
    .filter(number => Number.isSafeInteger(number) && number >= 1)
    .sort((left, right) => left - right)
  const say = (zhCNText: string, enUSText: string) => frozenUiLocale === 'en-US' ? enUSText : zhCNText

  return {
    type: 'finalized_blueprint_inference',
    uiLocale: frozenUiLocale,
    title: selectCopy(frozenUiLocale, '为缺蓝图的定稿章反推蓝图', 'Infer blueprints for finalized chapters without one'),
    projectPath,
    projectSession,
    resourceKeys: [workflowResourceKey('blueprints'), workflowResourceKey('character-roster')],
    readResourceKeys: [workflowResourceKey('novel-config')],
    steps: [{
      name: { key: 'blueprints.infer-finalized' },
      executor: async (step, context, callbacks) => {
        const session = requireWorkflowProjectSession(context)
        const writingLanguage = workflowWritingLanguage(context)
        const text = (zhCNText: string, enUSText: string) => context.uiLocale === 'en-US' ? enUSText : zhCNText
        const stopIfCancelled = () => {
          if (context.cancelled) throw new WorkflowCancelledError(text('工作流已取消', 'Workflow was cancelled.'))
        }
        if (chapterNumbers.length === 0) {
          callbacks.setProgress(100)
          return
        }
        const confirmed = new Set(chapterNumbers)
        const initial = (await loadFinalizedChaptersWithoutBlueprint(session, projectPath))
          .filter(chapter => confirmed.has(chapter.chapterNumber))
        if (initial.length === 0) {
          callbacks.log(text('没有缺蓝图的定稿章，蓝图未改动', 'No finalized chapters without a blueprint were found; blueprints are unchanged'))
          callbacks.setProgress(100)
          return
        }
        const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
        const configSummary = configSummaryText(core, writingLanguage)
        const allDrafts = await ipc.invokeWithProjectSession(session, 'db:draft-list-all', projectPath)
        const finalizedTitles = allDrafts
          .filter(draft => draft.status === 'finalized')
          .map(draft => ({ number: draft.chapterNumber, title: draft.chapterTitle ?? '' }))
        const titlesRepeat = await importedTitlesRepeat(async after => (
          after === 0 ? finalizedTitles : []
        ))
        const total = initial.length
        const attempted = new Set<number>()
        const prior: ChapterBlueprint[] = []
        let completed = 0
        callbacks.log(text(
          `开始为 ${total} 章缺蓝图的定稿章反推蓝图（每批最多 ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE} 章）...`,
          `Inferring blueprints for ${total} finalized ${total === 1 ? 'chapter' : 'chapters'} without one (up to ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE} per batch)...`,
        ))
        callbacks.setProgress(0)
        for (let round = 0; round < total; round += 1) {
          stopIfCancelled()
          const eligible = (await loadFinalizedChaptersWithoutBlueprint(session, projectPath))
            .filter(chapter => confirmed.has(chapter.chapterNumber) && !attempted.has(chapter.chapterNumber))
          if (eligible.length === 0) break
          const batch = finalizedBlueprintInferenceBatches(eligible, FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE)[0]
          if (!batch?.length) break
          for (const chapter of batch) attempted.add(chapter.chapterNumber)
          const chapters: BlueprintInferenceChapter[] = []
          for (const chapter of batch) {
            const draft = await ipc.invokeWithProjectSession(session, 'db:draft-get-full', chapter.draftId, projectPath)
            if (!draft || draft.status !== 'finalized' || draft.chapterNumber !== chapter.chapterNumber) {
              const chapterNumber = chapter.chapterNumber
              throw authorError(context.interfaceLocale, { note: note(
                '第 {chapterNumber} 章的定稿正文读不到，这次没有写入这批蓝图。',
                'The finalized text of Chapter {chapterNumber} could not be read, so this batch was not written.',
                '第{chapterNumber}章の定稿本文を読み込めないため、このバッチのブループリントは書き込んでいません。',
                { chapterNumber },
              ) })
            }
            chapters.push({
              number: draft.chapterNumber,
              title: draft.chapterTitle ?? '',
              content: draft.content,
              wordCount: draft.wordCount,
            })
          }
          context.data.chapters = chapters
          context.data.novelConfigSummary = configSummary
          context.data.inferredBlueprintPrior = prior
          context.data.finalizedBlueprintTitlesRepeat = titlesRepeat
          context.data.lastInferredBlueprints = undefined
          context.mainGenerationRootHandle = undefined
          context.mainGenerationRunHandle = undefined
          const { InferFinalizedBlueprintsCommand } = await import('./commands/infer-finalized-blueprints.command')
          await new InferFinalizedBlueprintsCommand().execute({ step, context, callbacks })
          const written = (context.data.lastInferredBlueprints as ChapterBlueprint[] | undefined) ?? []
          prior.push(...written)
          completed += batch.length
          callbacks.setProgress(Math.min(99, Math.round((completed / total) * 100)))
          callbacks.log(text(
            `已处理第 ${batch[0]!.chapterNumber}–${batch.at(-1)!.chapterNumber} 章（${completed}/${total}）`,
            `Processed Chapters ${batch[0]!.chapterNumber}–${batch.at(-1)!.chapterNumber} (${completed}/${total})`,
          ))
        }
        stopIfCancelled()
        callbacks.setProgress(100)
        callbacks.log(text(
          '缺蓝图的定稿章蓝图反推结束',
          'Blueprint inference for finalized chapters without one is complete',
        ))
      },
    }],
    onComplete: {
      mode: 'silent',
      message: say(
        '缺蓝图的定稿章蓝图反推结束。已写入的蓝图已保存，原有的蓝图没有改动。',
        'Blueprint inference for finalized chapters without one is complete. New blueprints are saved; existing blueprints were not changed.',
      ),
    },
  }
}
