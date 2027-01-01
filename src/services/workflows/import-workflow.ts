import type { ProjectSessionContext } from '../../shared/ipc-channels'
import {
  assertImportRunEffectReceiptMetadata,
  importBlueprintModelCapKey,
  importStagesFor,
  isReferenceIsolatedBlueprintReceipt,
  isReferenceIsolatedEffectReceipt,
  isReferenceIsolatedGlobalFactsReceipt,
  type ImportRunChapterSnapshot,
  type ImportRunEffectReceipt,
  type ImportRunModuleOptions,
  type ImportRunSnapshot,
  type ImportRunStage,
  type ImportRunExecutionLease,
  type ReferenceIsolatedBlueprintReceipt,
} from '../../shared/import-run'
import type { ImportGlobalFactsReceipt, ReferenceIsolatedGlobalFactsReceipt } from '../../shared/import-global-facts'
import type { BlueprintData, BlueprintRangeCommitReceipt } from '../../../electron/repositories/blueprint-repository'
import type { ProjectCoreData } from '../../../electron/repositories/project-core-repository'
import type { FinalizedDraftImportReceipt } from '../../shared/finalized-draft-import'
import {
  IMPORT_PRIOR_BLUEPRINT_WINDOW,
  toPriorImportBlueprintSummary,
  type PriorImportBlueprintSummary,
} from '../../shared/import-generation'
import { sameProjectSessionContext, projectSessionContextFromProject } from '../../shared/project-session-context'
import { ipc } from '../ipc-client'
import { useProjectStore } from '../../stores/project-store'
import { currentInterfaceLocale } from '../../stores/locale-store'
import { workflowResourceKey, type StepCallbacks, type WorkflowContext, type WorkflowDefinition, type WorkflowStep } from '../../stores/workflow-store'
import {
  IMPORT_CHAPTER_PAGE_SIZE,
  ImportRunOrchestrator,
  importRecordError,
  type ImportRunOrchestratorDependencies,
} from './import-run-orchestrator'
import { configFieldsFromCore } from './import-suggestions'
import { importedTitlesRepeat } from '../chapter-retitle-rules'
import { promptLanguageText } from '../prompt-language'
import { retryDirectoryCharacterSync } from './directory-character-sync-recovery'
import type { WritingLanguage } from '../../shared/writing-language'
import { countDraftUnits } from '../../shared/draft-units'
import { AuthorError, note, type AuthorNote, type Failure } from '../../shared/failure'
import { authorError, catalogNote, errorCodeOf, resultFailure, titledFallback } from '../../i18n/app-errors'
import { errorLocaleForRun } from '../../i18n/core'
import { FINALIZATION_SHARED_WRITE_RESOURCE_KINDS } from '../../shared/workflow-resource-claims'
import type { WritingSkillStage } from '../../shared/writing-skills'
import {
  estimateStyleAnalysisTokens,
  type StyleSampleSelectionStats,
} from '../../shared/style-sample-selection'
import { blueprintChapterOversizedNote } from '../../shared/finalized-blueprint-inference'
import { routeModelId } from '../model-routing'
import { getBuiltinPromptTemplate, resolvePromptTemplate, type PromptTemplate } from '../prompt-templates'
import { planImportBlueprintBatches, resolveBlueprintModelBatchProfile } from './blueprint-inference-task'
import {
  truncateFinalizedCharacterRepairExcerpt,
  type FinalizedCharacterRepairFailedItem,
} from '../../shared/finalization-character-repair'
import { latestFinalizationCandidate } from '../../shared/finalization-generation'
import {
  describeFinalizedCharacterRejectionReason,
  finalizationStepErrorCode,
} from '../../shared/finalization-step-error'
import {
  parseFinalizedCharacterStateResponseWithDiagnostics,
  type FinalizedCharacterContext,
  type FinalizedCharacterValidationErrorCode,
  type FinalizedSourceIdentity,
} from '../../shared/finalized-continuity'
import { globalEventBus } from '../../shared/event-bus'

const AUTHOR_IMPORT_CHARACTER_VALIDATION_WHITELIST: ReadonlySet<FinalizedCharacterValidationErrorCode> = new Set([
  'FINALIZED_CHARACTER_UPDATES_INVALID',
  'FINALIZED_CHARACTER_UPDATE_INVALID',
  'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
  'FINALIZED_CHARACTER_EVIDENCE_INVALID',
  'FINALIZED_CHARACTER_FIELD_INVALID',
  'FINALIZED_CHARACTER_DUPLICATE_ID',
])
const AUTHOR_IMPORT_CIRCUIT_BREAKER_THRESHOLD = 3
const CIRCUIT_BREAKER_FALLBACK_CODE: FinalizedCharacterValidationErrorCode = 'FINALIZED_CHARACTER_UPDATES_INVALID'

function whitelistedAuthorCharacterFailureCode(error: unknown): FinalizedCharacterValidationErrorCode | null {
  const raw = error instanceof Error
    ? [
      error instanceof AuthorError ? error.code ?? '' : '',
      typeof error.cause === 'string' ? error.cause : error.cause instanceof Error ? error.cause.message : '',
      error.message,
    ]
    : typeof error === 'string' ? [error] : []
  for (const candidate of raw) {
    if (!candidate) continue
    const normalized = finalizationStepErrorCode(candidate) ?? candidate
    if (AUTHOR_IMPORT_CHARACTER_VALIDATION_WHITELIST.has(normalized as FinalizedCharacterValidationErrorCode)) {
      return normalized as FinalizedCharacterValidationErrorCode
    }
  }
  return null
}

function isCharacterContextSnapshot(value: unknown): value is FinalizedCharacterContext {
  if (!value || typeof value !== 'object') return false
  const c = value as Record<string, unknown>
  return typeof c.content === 'string' && Array.isArray(c.characters)
    && (c.identityStatus === 'bound' || c.identityStatus === 'legacy')
    && Boolean(c.source) && typeof c.source === 'object' && typeof (c.source as Record<string, unknown>).chapterNumber === 'number'
}

async function buildChapterFailedRepairDetails(
  session: ProjectSessionContext,
  finalizedSource: FinalizedSourceIdentity,
  code: FinalizedCharacterValidationErrorCode,
  runLocale: ImportRunSnapshot['locale'],
): Promise<{ summary: string; failedItems: FinalizedCharacterRepairFailedItem[]; rawExcerpt?: string }> {
  const localText = (zhCNText: string, enUSText: string) => textForLocale(runLocale, zhCNText, enUSText)
  const fallbackReason = describeFinalizedCharacterRejectionReason(code, undefined, localText)
  const fallbackItem: FinalizedCharacterRepairFailedItem = {
    characterName: localText(`第 ${finalizedSource.chapterNumber} 章`, `Chapter ${finalizedSource.chapterNumber}`),
    code,
    reason: fallbackReason,
  }
  const recovery = await ipc.invokeWithProjectSession(session, 'finalization-generation:read', {
    slot: { source: finalizedSource, stepKey: 'character_cards' },
  }).catch(() => null)
  const candidateText = recovery ? latestFinalizationCandidate(recovery.view)?.text : undefined
  const rawExcerpt = truncateFinalizedCharacterRepairExcerpt(candidateText)
  const excerptField = rawExcerpt ? { rawExcerpt } : {}
  if (!candidateText || !recovery || !isCharacterContextSnapshot(recovery.context.identity)) {
    return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField }
  }
  try {
    const parsed = parseFinalizedCharacterStateResponseWithDiagnostics(candidateText, recovery.context.identity)
    if (parsed.rejected.length === 0) return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField }
    const byId = new Map(recovery.context.identity.characters.map(item => [item.characterId, item.displayNameSnapshot]))
    const failedItems: FinalizedCharacterRepairFailedItem[] = parsed.rejected.map(item => ({
      ...(item.characterId ? { characterId: item.characterId } : {}),
      characterName: item.characterName?.trim() || (item.characterId ? byId.get(item.characterId) : undefined) || item.characterId || fallbackItem.characterName,
      code: item.code,
      ...(item.field ? { field: item.field } : {}),
      reason: describeFinalizedCharacterRejectionReason(item.code, item.reasonKind, localText),
    }))
    return {
      summary: describeFinalizedCharacterRejectionReason(parsed.rejected[0]!.code, parsed.rejected[0]!.reasonKind, localText),
      failedItems,
      ...excerptField,
    }
  } catch {
    return { summary: fallbackReason, failedItems: [fallbackItem], ...excerptField }
  }
}

export interface ImportWorkflowParams {
  projectPath: string
  projectSession: ProjectSessionContext
  run: ImportRunSnapshot
  executionOwner: string
  authorChapterNumbers?: readonly number[]
}

function textForLocale(locale: ImportRunSnapshot['locale'], zhCNText: string, enUSText: string): string {
  return locale === 'en-US' ? enUSText : zhCNText
}

function incompleteAuthorManifestError(run: ImportRunSnapshot): Error {
  return authorError(errorLocaleForRun(run.locale, currentInterfaceLocale()), { note: note(
    '作者原稿的持久化章节清单不完整，无法安全启动导入。',
    'The persisted author-manuscript chapter manifest is incomplete, so the import cannot start safely.',
    '原稿の章一覧が完全に保存されていないため、インポートを開始できません。',
  ) })
}

function normalizeAuthorChapterNumbers(
  run: ImportRunSnapshot,
  values: readonly number[] | undefined,
): readonly number[] {
  const chapterNumbers = [...new Set(values ?? [])].sort((left, right) => left - right)
  if (
    chapterNumbers.length !== run.totalChapters
    || chapterNumbers.some(number => !Number.isSafeInteger(number) || number < 1)
  ) {
    throw incompleteAuthorManifestError(run)
  }
  return Object.freeze(chapterNumbers)
}

export async function loadAuthorImportChapterNumbers(
  run: ImportRunSnapshot,
  projectSession: ProjectSessionContext,
  projectPath: string,
): Promise<readonly number[]> {
  const chapterNumbers: number[] = []
  let afterChapterNumber = 0
  let hasMore = true
  while (hasMore) {
    const page = await ipc.invokeWithProjectSession(
      projectSession,
      'db:import-run-list-chapters',
      run.id,
      afterChapterNumber,
      IMPORT_CHAPTER_PAGE_SIZE,
      projectPath,
    )
    if (page.length === 0) {
      hasMore = false
      continue
    }
    chapterNumbers.push(...page.map(chapter => chapter.number))
    const nextAfterChapterNumber = page[page.length - 1]!.number
    if (nextAfterChapterNumber <= afterChapterNumber) throw incompleteAuthorManifestError(run)
    afterChapterNumber = nextAfterChapterNumber
  }
  return normalizeAuthorChapterNumbers(run, chapterNumbers)
}

function importedChapter(chapter: ImportRunChapterSnapshot) {
  return {
    number: chapter.number,
    title: chapter.title,
    content: chapter.content,
    wordCount: countDraftUnits(chapter.content),
  }
}

function currentNovelConfigSummary(writingLanguage: WritingLanguage): string {
  const config = useProjectStore.getState().currentProject?.novelConfig
  if (!config) return promptLanguageText(
    writingLanguage, '（配置概要不可用）', '(configuration summary unavailable)',
  )
  const none = promptLanguageText(writingLanguage, '（无）', '(none)')
  return promptLanguageText(
    writingLanguage,
    `类型: ${config.genre || none}\n大纲: ${config.coreOutline || none}\n世界观: ${config.worldSetting || none}\n主角: ${config.protagonistProfile || none}`,
    `Genre: ${config.genre || none}\nOutline: ${config.coreOutline || none}\nWorld: ${config.worldSetting || none}\nProtagonist: ${config.protagonistProfile || none}`,
  )
}

function buildIsolatedReferenceCore(
  writingLanguage: WritingLanguage,
  globalReceipt: unknown,
): ProjectCoreData {
  const neutral: ProjectCoreData = {
    projectName: '',
    genre: '',
    subGenre: '',
    targetAudience: '',
    totalChapters: 0,
    wordsPerChapter: 0,
    writingLanguage,
    creativeStrategy: 'auto',
    narrativeThreadDormantChapterThreshold: 5,
    plotStructure: 'freeform',
    narrativePov: 'third_limited',
    writingStyle: '',
    referenceWorks: '',
    globalGuidance: '',
    goldenFinger: '',
    coreOutline: '',
    worldSetting: '',
    protagonistProfile: '',
    premise: '',
    worldbuilding: '',
    charactersArch: '',
    synopsis: '',
    characterStates: '',
  }
  if (!isReferenceIsolatedGlobalFactsReceipt(globalReceipt)) return neutral
  return {
    ...neutral,
    genre: globalReceipt.core.genre,
    subGenre: globalReceipt.core.subGenre,
    targetAudience: globalReceipt.core.targetAudience,
    totalChapters: globalReceipt.core.totalChapters,
    wordsPerChapter: globalReceipt.core.wordsPerChapter,
    plotStructure: globalReceipt.core.plotStructure,
    narrativePov: globalReceipt.core.narrativePov,
    goldenFinger: globalReceipt.core.goldenFinger,
    globalGuidance: globalReceipt.core.globalGuidance,
    coreOutline: globalReceipt.core.coreOutline,
    worldSetting: globalReceipt.core.worldSetting,
    protagonistProfile: globalReceipt.core.protagonistProfile,
    premise: globalReceipt.core.premise,
    worldbuilding: globalReceipt.core.worldbuilding,
    synopsis: globalReceipt.core.synopsis,
  }
}

async function resolveImportBlueprintTemplateSafely(
  projectSession: ProjectSessionContext,
  writingLanguage: WritingLanguage,
): Promise<PromptTemplate | undefined> {
  try {
    return await resolvePromptTemplate('infer_single_chapter_blueprint', projectSession, writingLanguage)
  } catch {
    return getBuiltinPromptTemplate('infer_single_chapter_blueprint', writingLanguage)
  }
}

function recordPriorBlueprintItems(
  target: Map<number, PriorImportBlueprintSummary>,
  items: readonly Partial<BlueprintData>[],
  options?: { skipRetained?: boolean; preserveExisting?: boolean },
): void {
  const skipRetained = options?.skipRetained === true
  const preserveExisting = options?.preserveExisting === true
  for (const item of items) {
    if (skipRetained && item.retainedByFillEmpty !== undefined) continue
    const summary = toPriorImportBlueprintSummary(item)
    if (!summary) continue
    if (preserveExisting && target.has(summary.chapterNumber)) continue
    target.set(summary.chapterNumber, summary)
  }
}

function productionDependencies(
  context: WorkflowContext,
  callbacks: StepCallbacks,
): ImportRunOrchestratorDependencies {
  const session = context.projectSession
  const projectPath = context.projectPath
  let planningConfigSummary: string | undefined
  let planningWritingLanguage: WritingLanguage = context.writingLanguage
  let planningTemplate: PromptTemplate | undefined
  let planningRunPurpose: ImportRunSnapshot['purpose'] = 'reference'
  let planningReferenceIsolated = false
  let hasUnreadableAncestorPriorReceipts = false
  const bookChapterNumbers = new Set<number>()
  const bookPriorBlueprints = new Map<number, PriorImportBlueprintSummary>()
  const receiptPriorBlueprints = new Map<number, PriorImportBlueprintSummary>()
  const required = <T extends { success: boolean; failure?: Failure }>(result: T, fallback: AuthorNote): T => {
    if (!result.success) throw authorError(context.interfaceLocale, titledFallback(fallback, resultFailure(result)))
    return result
  }
  const listChapters: ImportRunOrchestratorDependencies['listChapters'] = (runId, after, limit) => ipc.invokeWithProjectSession(
    session, 'db:import-run-list-chapters', runId, after, limit, projectPath,
  )
  const rememberRepeatedTitles = async (runId: string) => {
    context.data.importTitlesRepeat ??= await importedTitlesRepeat(after => listChapters(runId, after, IMPORT_CHAPTER_PAGE_SIZE))
  }
  const hasTightPriorWindow = (targetChapter: number | undefined): boolean => {
    if (targetChapter === undefined) return false
    if (targetChapter <= 1) return true
    const windowStart = Math.max(1, targetChapter - IMPORT_PRIOR_BLUEPRINT_WINDOW)
    for (let chapterNumber = windowStart; chapterNumber < targetChapter; chapterNumber += 1) {
      if (!receiptPriorBlueprints.has(chapterNumber)) return false
    }
    return true
  }
  const recordCommittedAncestorBlueprintReceipt = (receipt: ImportRunEffectReceipt): void => {
    if (receipt.state !== 'committed' || receipt.stage !== 'blueprints') return
    if (isReferenceIsolatedBlueprintReceipt(receipt.effectReceipt)) {
      recordPriorBlueprintItems(receiptPriorBlueprints, receipt.effectReceipt.blueprints, {
        skipRetained: true,
        preserveExisting: true,
      })
      return
    }
    if (receipt.kind === 'chapter-blueprint-range') {
      const committed = receipt.effectReceipt as BlueprintRangeCommitReceipt | undefined
      if (Array.isArray(committed?.characterSyncInput)) {
        recordPriorBlueprintItems(receiptPriorBlueprints, committed.characterSyncInput, {
          skipRetained: true,
          preserveExisting: true,
        })
      }
    }
  }
  const loadBlueprintPlanningBudget = async (
    run: ImportRunSnapshot,
    firstPendingChapter?: number,
  ) => {
    planningRunPurpose = run.purpose
    planningReferenceIsolated = run.referenceIsolated === true
    hasUnreadableAncestorPriorReceipts = false
    let globalReceiptEffect: unknown
    if (planningReferenceIsolated && run.completedBatches.global?.includes('done')) {
      const receipt = await ipc.invokeWithProjectSession(
        session,
        'db:import-run-effect-receipt-get',
        run.id,
        'global',
        'done',
        projectPath,
      )
      if (receipt?.state === 'committed' && isReferenceIsolatedGlobalFactsReceipt(receipt.effectReceipt)) {
        globalReceiptEffect = receipt.effectReceipt
      }
    }
    const loadAncestorBlueprints = planningReferenceIsolated || planningRunPurpose === 'reference'
    const hasLaterBookGap = !planningReferenceIsolated
      && firstPendingChapter !== undefined
      && [...bookChapterNumbers].some(chapterNumber => chapterNumber > firstPendingChapter)
    const earlyStopTargetChapter = hasLaterBookGap ? undefined : firstPendingChapter
    let needGlobal = planningReferenceIsolated && !globalReceiptEffect
    let needPriorBlueprints = loadAncestorBlueprints && !hasTightPriorWindow(earlyStopTargetChapter)
    if (run.baseRunId && (needGlobal || needPriorBlueprints)) {
      const visited = new Set<string>([run.id])
      let nextRunId: string | undefined = run.baseRunId
      while (
        nextRunId
        && !visited.has(nextRunId)
        && (needGlobal || needPriorBlueprints)
      ) {
        visited.add(nextRunId)
        const ancestor: ImportRunSnapshot | null = await ipc.invokeWithProjectSession(session, 'db:import-run-get', nextRunId, projectPath)
        if (!ancestor) break
        if (needPriorBlueprints) {
          let receipts: ImportRunEffectReceipt[] | undefined
          try {
            receipts = await ipc.invokeWithProjectSession(
              session,
              'db:import-run-list-effect-receipts',
              ancestor.id,
              projectPath,
            )
          } catch (error) {
            if (ancestor.referenceIsolated !== true && errorCodeOf(error) === 'IMPORT_RUN_RECEIPT_CORRUPT') {
              hasUnreadableAncestorPriorReceipts = true
            } else {
              throw error
            }
          }
          if (receipts) {
            for (const receipt of receipts) {
              if (
                needGlobal
                && ancestor.referenceIsolated === true
                && receipt.state === 'committed'
                && receipt.stage === 'global'
                && isReferenceIsolatedGlobalFactsReceipt(receipt.effectReceipt)
              ) {
                globalReceiptEffect = receipt.effectReceipt
                needGlobal = false
              }
              recordCommittedAncestorBlueprintReceipt(receipt)
            }
            if (hasTightPriorWindow(earlyStopTargetChapter)) {
              needPriorBlueprints = false
            }
          }
        } else if (
          needGlobal
          && ancestor.referenceIsolated === true
          && ancestor.completedBatches.global?.includes('done')
        ) {
          const receipt = await ipc.invokeWithProjectSession(
            session,
            'db:import-run-effect-receipt-get',
            ancestor.id,
            'global',
            'done',
            projectPath,
          )
          if (receipt?.state === 'committed' && isReferenceIsolatedGlobalFactsReceipt(receipt.effectReceipt)) {
            globalReceiptEffect = receipt.effectReceipt
            needGlobal = false
          }
        }
        nextRunId = ancestor.baseRunId
      }
    }
    if (planningReferenceIsolated) {
      planningWritingLanguage = context.writingLanguage
      planningConfigSummary = JSON.stringify(buildIsolatedReferenceCore(planningWritingLanguage, globalReceiptEffect))
    } else {
      const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
      planningWritingLanguage = core?.writingLanguage ?? context.writingLanguage
      planningConfigSummary = core
        ? JSON.stringify(core)
        : currentNovelConfigSummary(planningWritingLanguage)
    }
    planningTemplate = await resolveImportBlueprintTemplateSafely(session, planningWritingLanguage)
  }
  const savedPriorBlueprintsForPlanning = (): PriorImportBlueprintSummary[] => {
    if (planningReferenceIsolated || planningRunPurpose === 'reference') {
      return [...receiptPriorBlueprints.values()]
    }
    const merged = new Map<number, PriorImportBlueprintSummary>(bookPriorBlueprints)
    for (const [chapterNumber, summary] of receiptPriorBlueprints) {
      if (!bookChapterNumbers.has(chapterNumber) && !merged.has(chapterNumber)) {
        merged.set(chapterNumber, summary)
      }
    }
    return [...merged.values()]
  }
  let consecutiveCharacterFailures = 0
  let lastCharacterFailureCode: FinalizedCharacterValidationErrorCode | null = null
  let characterCircuitBroken = false
  return {
    interfaceLocale: context.interfaceLocale,
    getRun: runId => ipc.invokeWithProjectSession(session, 'db:import-run-get', runId, projectPath),
    startOrResume: async (runId, owner) => {
      const start = required(
        await ipc.invokeWithProjectSession(session, 'db:import-run-start-resume', runId, owner, projectPath),
        note('无法开始或继续这次导入。', 'Could not start or resume the import run.', '今回のインポートを開始または再開できませんでした。'),
      ).start!
      context.data.importRunExecution = start.execution
      return start
    },
    prepareBlueprintPlanning: loadBlueprintPlanningBudget,
    renewExecution: async (runId, execution) => {
      const renewed = required(
        await ipc.invokeWithProjectSession(
          session, 'db:import-run-renew-execution', runId, execution, projectPath,
        ),
        note('无法延长这次导入的写入时限。', 'Could not renew the import execution lease.', '今回のインポートの書き込み期限を延長できませんでした。'),
      ).execution!
      context.data.importRunExecution = renewed
      return renewed
    },
    getEffectReceipt: (runId, stage, checkpoint) => ipc.invokeWithProjectSession(
      session,
      'db:import-run-effect-receipt-get',
      runId,
      stage,
      checkpoint,
      projectPath,
    ),
    prepareEffectReceipt: async (request, execution) => required(
      await ipc.invokeWithProjectSession(
        session,
        'db:import-run-effect-receipt-prepare',
        request,
        execution,
        projectPath,
      ),
      catalogNote('error.importOutputFreezeFailed'),
    ).receipt!,
    commitEffectReceipt: async (runId, stage, checkpoint, execution) => required(
      await ipc.invokeWithProjectSession(
        session,
        'db:import-run-effect-receipt-commit',
        runId,
        stage,
        checkpoint,
        execution,
        projectPath,
      ),
      catalogNote('error.importOutputCommitFailed'),
    ).result!,
    replayCommittedEffect: async (receipt, run) => {
      const durableReceipt = await ipc.invokeWithProjectSession(
        session,
        'db:import-run-effect-receipt-get',
        run.id,
        receipt.stage,
        receipt.batchId,
        projectPath,
      )
      if (!durableReceipt || JSON.stringify(durableReceipt) !== JSON.stringify(receipt)) {
        throw importRecordError(
          context.interfaceLocale,
          'error.importRecordReceiptMismatch',
        )
      }
      assertImportRunEffectReceiptMetadata(durableReceipt, run)
      if (durableReceipt.state !== 'committed') {
        throw importRecordError(context.interfaceLocale, 'error.importRecordNotCommitted')
      }
      if (isReferenceIsolatedEffectReceipt(durableReceipt.effectReceipt)) {
        if (isReferenceIsolatedBlueprintReceipt(durableReceipt.effectReceipt)) {
          recordPriorBlueprintItems(receiptPriorBlueprints, durableReceipt.effectReceipt.blueprints, { skipRetained: true })
        }
        return
      }
      if (durableReceipt.kind === 'chapter-blueprint-range') {
        const committed = durableReceipt.effectReceipt as BlueprintRangeCommitReceipt | undefined
        if (!committed?.characterSyncOperation?.operationId) {
          throw importRecordError(context.interfaceLocale, 'error.importRecordBlueprintIncomplete')
        }
        if (Array.isArray(committed.characterSyncInput)) {
          recordPriorBlueprintItems(receiptPriorBlueprints, committed.characterSyncInput, { skipRetained: true })
        }
        await retryDirectoryCharacterSync(
          committed.characterSyncOperation.operationId,
          projectPath,
          session,
          context.interfaceLocale,
        )
        return
      }
      if (durableReceipt.kind === 'author-finalized-batch') {
        const authorReceipt = durableReceipt.effectReceipt as FinalizedDraftImportReceipt | undefined
        if (
          !authorReceipt
          || authorReceipt.operationId !== `author-import:${run.id}`
          || authorReceipt.drafts.length !== run.totalChapters
        ) throw importRecordError(context.interfaceLocale, 'error.importRecordAuthorIncomplete')
        return
      }
      const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectPath)
      const current = useProjectStore.getState().currentProject
      if (!core || !current || !sameProjectSessionContext(
        session,
        projectSessionContextFromProject(current),
      )) {
        throw authorError(context.interfaceLocale, { note: catalogNote('error.importProjectChangedBeforeRestore') })
      }
      useProjectStore.getState().publishSavedNovelConfig(configFieldsFromCore(core), session, 'unsaved-edits')
      context.data.novelConfigSummary = currentNovelConfigSummary(context.writingLanguage)
    },
    listChapters,
    importReference: async (chapter, run, executionAuthority) => {
      const result = await ipc.invokeWithProjectSession(
        session,
        'kb:import-reference-text',
        chapter.number,
        run.id,
        executionAuthority,
      )
      if (!result.success) {
        const chapterNote = catalogNote('error.importReferenceChapterNotWritten', { number: chapter.number })
        throw authorError(errorLocaleForRun(run.locale, context.interfaceLocale), titledFallback(chapterNote, resultFailure(result)))
      }
      callbacks.log(textForLocale(
        run.locale,
        `参照章节 ${chapter.number} 已进入知识库${result.idempotent ? '（已存在）' : ''}`,
        `Reference Chapter ${chapter.number} is in the knowledge base${result.idempotent ? ' (already present)' : ''}.`,
      ))
    },
    inferGlobal: async (chapters, stats, run, commit) => {
      context.data.importGenerationSlot = { runId: run.id, stage: 'global', batchId: 'done' }
      context.data.importRunPurpose = run.purpose
      context.data.importSkipKnowledge = run.skipKnowledge === true
      context.data.chapters = chapters.map(importedChapter)
      if (stats.quantileChapters) {
        context.data.quantileChapters = stats.quantileChapters.map(importedChapter)
      }
      context.data.importRunTotalChapters = stats.totalChapters
      context.data.importRunTotalWords = stats.totalWords
      const { InferGlobalSettingsCommand } = await import('./commands/import-novel.command')
      await new InferGlobalSettingsCommand(
        undefined,
        async request => (await commit(request)) as ImportGlobalFactsReceipt | ReferenceIsolatedGlobalFactsReceipt,
        run.purpose === 'author-manuscript',
        run.referenceIsolated === true,
      ).execute({ step: {} as never, context, callbacks })
    },
    analyzeStyle: async (chapters, run, commit) => {
      context.data.importGenerationSlot = { runId: run.id, stage: 'style', batchId: 'done' }
      context.data.importRunPurpose = run.purpose
      await rememberRepeatedTitles(run.id)
      const styleIsolated = run.purpose === 'reference' && (run.referenceIsolated === true || run.styleOnly === true)
      const { AnalyzeWritingStyleCommand } = await import('./commands/analyze-style.command')
      const style = await new AnalyzeWritingStyleCommand(
        { chapters: chapters.map(importedChapter), fillEmpty: !styleIsolated, isolated: styleIsolated },
        undefined,
        async (writingStyle, generationRunHandle) => {
          const saved = await commit({ writingStyle, ...(generationRunHandle ? { generationRunHandle } : {}) }) as { writingStyle: string }
          return saved.writingStyle
        },
      )
        .execute({ step: {} as never, context, callbacks })
      if (!style.trim()) throw authorError(context.interfaceLocale, { note: catalogNote('error.importStyleEmpty') })
    },
    inferBlueprints: async (chapters, checkpoint, run, commit) => {
      context.data.importGenerationSlot = { runId: run.id, stage: 'blueprints', batchId: checkpoint }
      context.data.importRunPurpose = run.purpose
      context.data.importBlueprintsBeforeGlobal = run.blueprintsBeforeGlobal === true
      await rememberRepeatedTitles(run.id)
      context.data.chapters = chapters.map(importedChapter)
      context.data.novelConfigSummary = run.referenceIsolated === true
        ? promptLanguageText(context.writingLanguage, '（参考书独立拆解，不引用本书设定）', '(isolated reference analysis without current book setup)')
        : currentNovelConfigSummary(context.writingLanguage)
      const { InferBlueprintsPerChapterCommand } = await import('./commands/import-novel.command')
      await new InferBlueprintsPerChapterCommand(
        undefined,
        async request => {
          const committed = (await commit(request)) as BlueprintRangeCommitReceipt | ReferenceIsolatedBlueprintReceipt
          if (isReferenceIsolatedBlueprintReceipt(committed)) {
            recordPriorBlueprintItems(receiptPriorBlueprints, committed.blueprints, { skipRetained: true })
          } else if (Array.isArray(committed?.characterSyncInput)) {
            recordPriorBlueprintItems(receiptPriorBlueprints, committed.characterSyncInput, { skipRetained: true })
            if (run.purpose !== 'reference') {
              for (const item of committed.characterSyncInput) {
                if (typeof item.chapterNumber === 'number') bookChapterNumbers.add(item.chapterNumber)
              }
              recordPriorBlueprintItems(bookPriorBlueprints, committed.characterSyncInput, { skipRetained: true })
            }
          }
          return committed
        },
        run.referenceIsolated === true,
        true,
      ).execute({ step: {} as never, context, callbacks })
    },
    resolveInitialBlueprintBatchCap: run => {
      const planningModelId = routeModelId('import-blueprints') ?? context.generationModelId
      const profile = resolveBlueprintModelBatchProfile(planningModelId, {
        operation: 'import-blueprints',
        writingLanguage: planningWritingLanguage,
      })
      const capKey = profile.modelId && profile.modelRevision
        ? importBlueprintModelCapKey(profile.modelId, profile.modelRevision)
        : null
      const rawHistoricalCap = capKey ? run.downscaledBlueprintBatchCaps?.[capKey] : undefined
      const historicalCap = typeof rawHistoricalCap === 'number'
        && Number.isSafeInteger(rawHistoricalCap)
        && rawHistoricalCap >= 1
        ? rawHistoricalCap
        : undefined
      return historicalCap !== undefined
        ? Math.min(profile.initialBatchSize, historicalCap)
        : profile.initialBatchSize
    },
    planBlueprintBatches: (chapters, priorPlannedChapterNumbers, maxBatchSize, options) => {
      const planningModelId = routeModelId('import-blueprints') ?? context.generationModelId
      const planned = planImportBlueprintBatches(chapters, planningModelId, {
        configSummary: planningConfigSummary,
        savedBlueprints: savedPriorBlueprintsForPlanning(),
        maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
        ...(maxBatchSize !== undefined ? { maxBatchSize } : {}),
        ...(hasUnreadableAncestorPriorReceipts ? { reserveMissingPriorSlots: true } : {}),
        ...(priorPlannedChapterNumbers?.length ? { priorPlannedChapterNumbers } : {}),
        planningSkillContent: context.writingSkills?.planning?.content,
        templateContent: planningTemplate?.content,
        taskGuidance: planningTemplate?.taskGuidance,
        systemRole: planningTemplate?.systemRole,
        writingLanguage: planningWritingLanguage,
      })
      const relevantOversized = options?.onlyFirstBatch
        ? planned.oversizedChapters.filter(chapter => chapter.number === chapters[0]?.number)
        : planned.oversizedChapters
      if (relevantOversized.length > 0) {
        throw authorError(context.interfaceLocale, {
          note: blueprintChapterOversizedNote(relevantOversized[0]!.number),
        })
      }
      return planned.batches
    },
    listBlueprintChapterNumbers: async () => {
      const blueprints = await ipc.invokeWithProjectSession(session, 'db:blueprint-get-all', projectPath)
      bookChapterNumbers.clear()
      bookPriorBlueprints.clear()
      for (const blueprint of blueprints) {
        bookChapterNumbers.add(blueprint.chapterNumber)
      }
      recordPriorBlueprintItems(bookPriorBlueprints, blueprints)
      return new Set(bookChapterNumbers)
    },
    commitAuthorManuscript: async (run, commit) => {
      if (!run.authorityFingerprint || !run.manifestFingerprint) {
        throw authorError(context.interfaceLocale, { note: catalogNote('error.importAuthorAuthorityMissing') })
      }
      await commit({
        operationId: `author-import:${run.id}`,
        runId: run.id,
        authorityFingerprint: run.authorityFingerprint,
        manifestFingerprint: run.manifestFingerprint,
      })
    },
    getAuthorCommitReceipt: async runId => {
      const receipt = await ipc.invokeWithProjectSession(
        session,
        'db:import-run-effect-receipt-get',
        runId,
        'author-commit',
        'done',
        projectPath,
      )
      if (!receipt) return null
      if (receipt.state !== 'committed' || receipt.kind !== 'author-finalized-batch') {
        throw importRecordError(
          context.interfaceLocale,
          'error.importRecordAuthorFinalizationPending',
        )
      }
      return receipt.effectReceipt as FinalizedDraftImportReceipt
    },
    isAuthorDraftReplaced: async draft => {
      const meta = await ipc.invokeWithProjectSession(session, 'db:draft-get-meta', draft.draftId, projectPath)
      return meta?.status === 'superseded'
    },
    publishAuthorChapter: async (chapter, draft, run) => {
      const { retryFinalizationPublication } = await import('../finalization-client')
      const result = await retryFinalizationPublication(draft.finalizationId, session)
      if (!result.success || result.publicationStatus !== 'published') {
        throw authorError(context.interfaceLocale, titledFallback(catalogNote('error.importAuthorChapterPublishFailed', { number: chapter.number }), result.failure))
      }
      callbacks.log(textForLocale(
        run.locale,
        `第 ${chapter.number} 章实体正文已发布`,
        `Chapter ${chapter.number} was published to the manuscript directory.`,
      ))
    },
    postprocessAuthorChapter: async (chapter, draft, run) => {
      const current = useProjectStore.getState().currentProject
      if (!current || !sameProjectSessionContext(session, projectSessionContextFromProject(current))) {
        throw authorError(context.interfaceLocale, { note: catalogNote('error.importProjectChangedBeforeContinuity') })
      }
      const { RunFinalizePostProcessCommand } = await import('./commands/finalize-chapter.command')
      const finalizedSource: FinalizedSourceIdentity = {
        draftId: draft.draftId,
        finalizationId: draft.finalizationId,
        chapterNumber: chapter.number,
        contentHash: draft.contentHash,
      }
      const baseParams = {
        project: current,
        chapterNumber: chapter.number,
        chapterTitle: chapter.title,
        draftId: draft.draftId,
        finalizedSource,
        sourceLabel: textForLocale(run.locale, `第${chapter.number}章作者原稿定稿`, `Author manuscript Chapter ${chapter.number} finalization`),
        stopOnFailure: true,
        onlyFailed: true,
        retryInvalidResult: true,
        skipBlueprintStateCheck: true,
        onStepStart: (label: string) => callbacks.setActivityText?.(textForLocale(run.locale, `第 ${chapter.number} 章 · ${label}`, `Chapter ${chapter.number} · ${label}`)),
      }
      if (characterCircuitBroken) {
        const status = await new RunFinalizePostProcessCommand({ ...baseParams, stepKeys: ['kb_import', 'chapter_notes'] }).execute({ step: {} as never, context, callbacks })
        if (!status.allCriticalPassed) throw authorError(context.interfaceLocale, { note: catalogNote('error.importContinuityIncomplete', { number: chapter.number }) })
        await ipc.invokeWithProjectSession(session, 'finalization:character-repairs-record', {
          finalizationId: draft.finalizationId, draftId: draft.draftId, chapterNumber: chapter.number, chapterTitle: chapter.title,
          kind: 'circuit-broken', failureCode: lastCharacterFailureCode ?? CIRCUIT_BREAKER_FALLBACK_CODE,
          summary: textForLocale(run.locale, '已连续 3 章角色状态提取失败，本章已自动跳过角色提取以节省调用，结束后可在待修清单切换模型补修', 'Skipped character extraction after 3 consecutive failures to save calls; switch models in the repair list afterward.'),
          failedItems: [],
        })
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['characterCards'], projectPath, projectSession: session })
        callbacks.log(textForLocale(run.locale, `第 ${chapter.number} 章已完成知识库与剧情要点，角色状态按熔断跳过并记入待修清单`, `Chapter ${chapter.number} finished knowledge base and plot notes; character extraction was skipped under circuit breaker and recorded for repair.`))
        return
      }
      try {
        const status = await new RunFinalizePostProcessCommand({ ...baseParams, allowPartialCommit: true }).execute({ step: {} as never, context, callbacks })
        if (!status.allCriticalPassed) throw authorError(context.interfaceLocale, { note: catalogNote('error.importContinuityIncomplete', { number: chapter.number }) })
        consecutiveCharacterFailures = 0
        lastCharacterFailureCode = null
      } catch (error) {
        if (context.cancelled) throw error
        const failureCode = whitelistedAuthorCharacterFailureCode(error)
        if (!failureCode) throw error
        const details = await buildChapterFailedRepairDetails(session, finalizedSource, failureCode, run.locale)
        await ipc.invokeWithProjectSession(session, 'finalization:character-repairs-record', {
          finalizationId: draft.finalizationId, draftId: draft.draftId, chapterNumber: chapter.number, chapterTitle: chapter.title,
          kind: 'chapter-failed', failureCode, summary: details.summary, failedItems: details.failedItems,
          ...(details.rawExcerpt ? { rawExcerpt: details.rawExcerpt } : {}),
        })
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['characterCards'], projectPath, projectSession: session })
        consecutiveCharacterFailures += 1
        lastCharacterFailureCode = failureCode
        callbacks.log(textForLocale(run.locale, `第 ${chapter.number} 章角色状态提取失败（${details.summary}），已记入待修清单，继续处理后续章节`, `Chapter ${chapter.number} character extraction failed (${details.summary}). Added to the repair list; continuing with remaining chapters.`))
        if (consecutiveCharacterFailures >= AUTHOR_IMPORT_CIRCUIT_BREAKER_THRESHOLD) {
          characterCircuitBroken = true
          callbacks.log(textForLocale(
            run.locale,
            '已连续 3 章角色状态提取失败，已自动暂停后续章节的角色卡提取以节省调用；其余章节的正文、知识库与要点会继续完成，结束后可在待修清单切换模型统一补修',
            'Character extraction failed for 3 consecutive chapters. Paused character extraction for the remaining chapters to save calls; manuscript, knowledge base, and plot notes will continue, and you can switch models in the repair list afterward.',
          ))
        }
      }
    },
    refresh: async run => {
      callbacks.log(textForLocale(run.locale, '正在刷新项目数据...', 'Refreshing project data...'))
      const [{ useCharacterStore }, { useDraftStore }, { globalEventBus }] = await Promise.all([
        import('../../stores/character-store'),
        import('../../stores/draft-store'),
        import('../../shared/event-bus'),
      ])
      await useCharacterStore.getState().load(projectPath, session)
      await useDraftStore.getState().loadAllDrafts(projectPath, session)
      if (!run.styleOnly && !run.skipKnowledge) {
        globalEventBus.emit('REFRESH_RESOURCE', {
          resources: ['fileTree'],
          projectPath,
          projectSession: session,
        })
      }
    },
    completeBatch: async (runId, stage, checkpoint, execution) => {
      const result = required(
        await ipc.invokeWithProjectSession(
          session, 'db:import-run-complete-batch', runId, stage, checkpoint, execution, projectPath,
        ),
        catalogNote('error.importCheckpointSaveFailed'),
      )
      return { cancelApplied: result.cancelApplied ?? false, run: result.run! }
    },
    advanceStage: async (runId, completedStage, nextStage, execution) => required(
      await ipc.invokeWithProjectSession(
        session, 'db:import-run-advance-stage', runId, completedStage, nextStage, execution, projectPath,
      ),
      catalogNote('error.importCheckpointAdvanceFailed'),
    ).run!,
    fail: async (runId, stage, failure, execution) => required(
      await ipc.invokeWithProjectSession(
        session, 'db:import-run-fail', runId, stage, failure, execution, projectPath,
      ),
      catalogNote('error.importFailureRecordSaveFailed'),
    ).run!,
    cancelAtBoundary: async (runId, execution) => required(
      await ipc.invokeWithProjectSession(
        session, 'db:import-run-cancel-at-boundary', runId, execution, projectPath,
      ),
      note('无法保存导入取消状态。', 'Could not save import cancellation.', 'インポートのキャンセル状態を保存できませんでした。'),
    ).run!,
    complete: async (runId, execution) => required(
      await ipc.invokeWithProjectSession(session, 'db:import-run-complete', runId, execution, projectPath),
      catalogNote('error.importRunCompleteFailed'),
    ).run!,
  }
}

function importStep(
  run: ImportRunSnapshot,
  executionOwner: string,
  stage: Exclude<ImportRunStage, 'parsing' | 'prepared' | 'completed'>,
) {
  return {
    name: { key: `import.${stage}` } as const,
    executor: async (_step: WorkflowStep, context: WorkflowContext, callbacks: StepCallbacks) => {
      await new ImportRunOrchestrator(productionDependencies(context, callbacks))
        .executeStage(run.id, stage, executionOwner, context, callbacks)
    },
  }
}

const PLANNING_SKILL_IMPORT_STAGES: ReadonlySet<ImportRunStage> = new Set(['global', 'blueprints'])

function importWorkflowSkillStages(
  run: ImportRunSnapshot,
  allStages: readonly ImportRunStage[],
  executableStages: readonly Exclude<ImportRunStage, 'parsing' | 'prepared' | 'completed'>[],
): readonly WritingSkillStage[] {
  if (run.status === 'completed') return []
  const currentIndex = allStages.indexOf(run.stage)
  const remainingStages = currentIndex < 0
    ? executableStages
    : executableStages.filter(stage => allStages.indexOf(stage) >= currentIndex)
  return remainingStages.some(stage => PLANNING_SKILL_IMPORT_STAGES.has(stage)) ? ['planning'] : []
}

export function createImportWorkflow(params: ImportWorkflowParams): WorkflowDefinition {
  const project = useProjectStore.getState().currentProject
  if (!project || !sameProjectSessionContext(params.projectSession, projectSessionContextFromProject(project))) {
    throw authorError(errorLocaleForRun(params.run.locale, currentInterfaceLocale()), { note: note(
      '当前项目已切换，无法启动导入工作流',
      'The project changed, so the import workflow cannot start.',
      'プロジェクトが切り替わったため、インポートのワークフローを開始できませんでした。',
    ) })
  }
  const session = Object.freeze({ ...params.projectSession })
  const count = params.run.totalChapters
  const chapterCountEn = `${count} ${count === 1 ? 'chapter' : 'chapters'}`
  const contextReadResourceKeys = [
    workflowResourceKey('novel-config'),
    workflowResourceKey('architecture'),
    workflowResourceKey('blueprints'),
  ]
  const durableCancelHooks: Pick<WorkflowDefinition, 'onCancelRequested'> = {
    onCancelRequested: async context => {
      const execution = context.data.importRunExecution as ImportRunExecutionLease | undefined
      if (!execution) return
      const result = await ipc.invokeWithProjectSession(
        session,
        'db:import-run-request-cancel',
        params.run.id,
        execution,
        params.projectPath,
      )
      if (!result.success) throw authorError(context.interfaceLocale, resultFailure(result) ?? { note: note('无法保存导入取消请求', 'Could not persist the import cancellation request.', 'インポートのキャンセル要求を保存できませんでした。') })
    },
  }
  const allStages = importStagesFor(params.run)
  const executableStages = allStages.filter(
    (stage): stage is Exclude<ImportRunStage, 'parsing' | 'prepared' | 'completed'> =>
      stage !== 'parsing' && stage !== 'prepared' && stage !== 'completed',
  )
  const skillStages = importWorkflowSkillStages(params.run, allStages, executableStages)
  const inferenceStageSet = new Set<ImportRunStage>(['style', 'blueprints', 'global'])
  const plannedSteps = executableStages.map(stage => importStep(params.run, params.executionOwner, stage))
  if (params.run.purpose === 'author-manuscript') {
    const authorChapterNumbers = normalizeAuthorChapterNumbers(
      params.run,
      params.authorChapterNumbers,
    )
    const inference = params.run.authorInference === true
      && executableStages.some(stage => inferenceStageSet.has(stage))
    return {
      runId: params.run.id,
      importRunId: params.run.id,
      type: 'novel_import',
      title: textForLocale(
        params.run.locale,
        `导入作者原稿（${count} 章）`,
        `Import author manuscript (${chapterCountEn})`,
      ),
      projectPath: params.projectPath,
      projectSession: session,
      uiLocale: params.run.locale,
      resourceKeys: [
        ...authorChapterNumbers.map(chapterNumber => workflowResourceKey('chapter', chapterNumber)),
        ...FINALIZATION_SHARED_WRITE_RESOURCE_KINDS.map(kind => workflowResourceKey(kind)),
        ...(inference ? contextReadResourceKeys : []),
      ],
      readResourceKeys: inference ? [] : contextReadResourceKeys,
      skillStages,
      ...durableCancelHooks,
      steps: plannedSteps,
      onComplete: {
        mode: 'silent',
        message: textForLocale(
          params.run.locale,
          '作者原稿已作为权威定稿导入，可以从下一章继续创作。',
          'The manuscript is now authoritative finalized text. You can continue from the next chapter.',
        ),
      },
    }
  }
  const styleOnly = params.run.styleOnly === true
  const referenceIsolated = params.run.referenceIsolated === true
  let referenceTitle: string
  if (styleOnly) {
    referenceTitle = textForLocale(
      params.run.locale,
      `只学文风与写法（${count} 章）`,
      `Learn writing style (${chapterCountEn})`,
    )
  } else if (referenceIsolated) {
    referenceTitle = textForLocale(
      params.run.locale,
      `拆解参考书（${count} 章）`,
      `Reference book analysis (${chapterCountEn})`,
    )
  } else {
    referenceTitle = textForLocale(
      params.run.locale,
      `小说拆解与仿写（${count} 章）`,
      `Novel analysis and style study (${chapterCountEn})`,
    )
  }
  let referenceResourceKeys: string[]
  if (styleOnly || referenceIsolated) {
    referenceResourceKeys = []
  } else {
    referenceResourceKeys = [
      workflowResourceKey('novel-config'),
      workflowResourceKey('architecture'),
      workflowResourceKey('character-roster'),
      workflowResourceKey('blueprints'),
    ]
  }
  let referenceCompleteMessage: string
  if (styleOnly) {
    referenceCompleteMessage = textForLocale(
      params.run.locale,
      '文风提取完成，请先预览并核对疑似专名，确认后再应用到本书文风。',
      'Writing style extracted. Preview and check suspected proper nouns before applying.',
    )
  } else if (referenceIsolated) {
    referenceCompleteMessage = textForLocale(
      params.run.locale,
      '参考书拆解完成，结果已隔离保存在参考书档案中，可按需应用或复制。',
      'Reference analysis finished. Results stay isolated in the reference archive until you apply or copy them.',
    )
  } else {
    referenceCompleteMessage = textForLocale(
      params.run.locale,
      '小说拆解与仿写准备完成，可以开始续写。',
      'Novel analysis and style study is ready. You can start writing.',
    )
  }
  return {
    runId: params.run.id,
    importRunId: params.run.id,
    type: 'novel_import',
    title: referenceTitle,
    projectPath: params.projectPath,
    projectSession: session,
    uiLocale: params.run.locale,
    resourceKeys: referenceResourceKeys,
    ...(styleOnly || referenceIsolated ? { readResourceKeys: contextReadResourceKeys } : {}),
    skillStages,
    ...durableCancelHooks,
    steps: plannedSteps,
    onComplete: {
      mode: 'silent',
      message: referenceCompleteMessage,
    },
  }
}

export type ImportCostEstimateOptions = Pick<
  ImportRunModuleOptions,
  'styleOnly' | 'skipKnowledge' | 'skipStyle' | 'skipGlobal' | 'skipBlueprints'
> & {
  styleSample?: StyleSampleSelectionStats
  writingLanguage?: WritingLanguage
  blueprintBatchSize?: number
}

export interface ModularImportCostEstimate {
  styleTokens: number
  globalTokens: number
  blueprintTokens: number
  estimatedTokens: number
  estimatedCalls: number
  blueprintCalls: number
  estimatedMinutes: number
}

export function estimateImportCost(_totalWords: number, chapterCount: number): {
  globalTokens: number
  blueprintTokens: number
  estimatedTokens: number
  estimatedMinutes: number
}
export function estimateImportCost(
  totalWords: number,
  chapterCount: number,
  options: ImportCostEstimateOptions,
): ModularImportCostEstimate
export function estimateImportCost(
  totalWords: number,
  chapterCount: number,
  options?: ImportCostEstimateOptions,
): {
  styleTokens?: number
  globalTokens: number
  blueprintTokens: number
  estimatedTokens: number
  estimatedCalls?: number
  blueprintCalls?: number
  estimatedMinutes: number
} {
  if (!options) {
    const globalTokens = 15_000
    const blueprintTokens = 4_000 * chapterCount
    return {
      globalTokens,
      blueprintTokens,
      estimatedTokens: globalTokens + blueprintTokens,
      estimatedMinutes: Math.ceil((1 + Math.ceil(chapterCount / 5)) * 12 / 60),
    }
  }
  const dynamicStyleTokens = estimateStyleAnalysisTokens({
    styleSample: options.styleSample,
    totalWords,
    chapterCount,
    writingLanguage: options.writingLanguage,
  })
  if (options.styleOnly) {
    return {
      styleTokens: dynamicStyleTokens,
      globalTokens: 0,
      blueprintTokens: 0,
      estimatedTokens: dynamicStyleTokens,
      estimatedCalls: 1,
      blueprintCalls: 0,
      estimatedMinutes: 1,
    }
  }
  const includeStyle = !options.skipStyle
  const includeGlobal = !options.skipGlobal
  const includeBlueprints = !options.skipBlueprints
  const styleTokens = includeStyle ? dynamicStyleTokens : 0
  const globalTokens = includeGlobal ? 15_000 : 0
  const effectiveBlueprintBatchSize = typeof options.blueprintBatchSize === 'number'
    && Number.isSafeInteger(options.blueprintBatchSize)
    && options.blueprintBatchSize >= 1
    ? options.blueprintBatchSize
    : resolveBlueprintModelBatchProfile(undefined, {
        operation: 'import-blueprints',
        writingLanguage: options.writingLanguage,
      }).initialBatchSize
  const blueprintCalls = includeBlueprints ? Math.ceil(chapterCount / effectiveBlueprintBatchSize) : 0
  const blueprintTokens = includeBlueprints ? 4_000 * chapterCount : 0
  const estimatedCalls = (includeStyle ? 1 : 0) + (includeGlobal ? 1 : 0) + blueprintCalls
  const knowledgeWeight = options.skipKnowledge ? 0 : Math.ceil(chapterCount / 50)
  return {
    styleTokens,
    globalTokens,
    blueprintTokens,
    estimatedTokens: styleTokens + globalTokens + blueprintTokens,
    estimatedCalls,
    blueprintCalls,
    estimatedMinutes: Math.max(1, Math.ceil((estimatedCalls + knowledgeWeight) * 12 / 60)),
  }
}
