import { authorError, catalogNote, failureText, importStopFailure, resultFailure, titledFailure, titledFallback } from '../../../i18n/app-errors'
import type { MessageKey } from '../../../i18n/core'
import type { ErrorDisplayLocale } from '../../../i18n/types'
import { AuthorError, authorOwned, codeOf, note, type AuthorNote, type Failure, type NoteParams } from '../../../shared/failure'
import { specificWriteFailure } from '../../specific-write-failure'
import { IMPORT_SLOT_MAX_REQUESTS } from '../../../shared/import-generation'
import {
  IMPORT_RUN_BLUEPRINT_BATCH_SIZE,
  isReferenceIsolatedBlueprintReceipt,
  type ReferenceIsolatedBlueprintReceipt,
} from '../../../shared/import-run'
import { blueprintChapterOversizedNote } from '../../../shared/finalized-blueprint-inference'
import { structuredContractDiagnostic } from '../../../shared/structured-contract-diagnostic'
import type { NovelConfig } from '../../../shared/ipc-channels'
import type { ImportGenerationContext, ImportGenerationSlot } from '../../../shared/import-generation'
import {
  buildGroundedBatchEvidence,
  formatCastIndexForGlobalPrompt,
  type ManuscriptCastIndex,
} from '../../../shared/import-cast-index'
import type { BeginGenerationRequest } from '../../../shared/generation-owner-contract'
import type { WorkflowContext } from '../../../stores/workflow-store'

import {
  BaseWorkflowCommand,
  injectWritingSkillIntoSession,
  type CommandExecuteParams,
  type LLMCompletion,
  type WorkflowGenerationRuntimeDependencies,
} from './base-command'
import { useProjectStore } from '../../../stores/project-store'
import { useLLMStore } from '../../../stores/llm-store'
import { routeModelId } from '../../model-routing'
import { composePromptSystemRole, resolvePromptTemplate } from '../../prompt-templates'
import { ImportPromptBuilder } from '../../prompts/prompt-builder'
import { ipc } from '../../ipc-client'
import { unwrapKnowledgeValue } from '../../knowledge-service'
import { projectSessionContextFromProject, sameProjectSessionContext } from '../../../shared/project-session-context'
import {
  requireWorkflowProjectSession,
  workflowUiText,
  workflowWritingLanguage,
} from '../workflow-project-session'
import { promptChapterHeading, promptLanguageText } from '../../prompt-language'
import { authorChapterTitle } from '../../chapter-retitle-rules'
import type { WritingLanguage } from '../../../shared/writing-language'
import { withoutBlueprintBridge } from '../../../shared/blueprint-bridge-fields'
import { GenerationAttemptError, TerminalProviderFailureError, type GenerationAttemptReceipt } from '../../generation/generation-harness'
import type { MainGenerationRunView } from '../../generation/generation-runtime'
import { createStructuredBatchExecutor, type StructuredBatchContract, type StructuredItemKey } from '../structured-batch-executor'
import type { ChapterBlueprint } from '../directory-workflow'
import { retryDirectoryCharacterSync } from '../directory-character-sync-recovery'
import type {
  BlueprintRangeCommitReceipt,
  BlueprintRangeCommitRequest,
} from '../../../../electron/repositories/blueprint-repository'
import {
  parseBlueprintSemanticResponseText,
  parseImportBlueprintSemanticResponseText,
  validateBlueprintSemanticItem,
} from '../../../shared/blueprint-semantic-contract'
import {
  importInferenceJsonContract,
  type ImportInferenceResult,
  decodeRecoveredImportInference,
  importEndpointRecoveryTargets,
  IMPORT_CARD_RECOVERY_PURPOSE,
  type ImportRecoveryTarget,
  IMPORT_INFERENCE_ROUNDS,
  parseImportInferenceJsonObject,
} from './import-inference-contract'
import type {
  ImportGlobalFactsReceipt,
  ImportGlobalFactsRequest,
  ReferenceIsolatedGlobalFactsReceipt,
} from '../../../shared/import-global-facts'
import {
  buildStructuredSyntaxRepairTask,
  isRepairableDirectJsonSyntaxFailure,
  preservesStructuredJsonEvidence,
  recoverStructuredJsonPunctuation,
} from '../structured-syntax-repair'
import {
  buildBlueprintInferenceTask,
  mergePriorBlueprints,
  planImportBlueprintBatches,
  type PriorBlueprintSummary,
} from '../blueprint-inference-task'
import { ImportBlueprintBatchSplitRequestedError } from '../import-run-orchestrator'
import { selectStyleSampleChapters } from '../../../shared/style-sample-selection'

export interface ImportedChapter {
  number: number
  title: string
  content: string
  wordCount: number
}

function importedPromptTitle(chapter: ImportedChapter, context: WorkflowContext): string {
  return authorChapterTitle(chapter, context.data.importTitlesRepeat === true) ? chapter.title : ''
}

export function importedChapterHeading(writingLanguage: WritingLanguage, chapter: ImportedChapter, context: WorkflowContext): string {
  return promptChapterHeading(writingLanguage, chapter.number, importedPromptTitle(chapter, context))
}

export function importGenerationSelection(context: WorkflowContext, stage: ImportGenerationSlot['stage']) {
  const slot = context.data.importGenerationSlot as ImportGenerationSlot | undefined
  if (!slot) return undefined
  if (slot.stage !== stage || !context.data.importRunExecution) throw new Error('IMPORT_GENERATION_EXECUTION_REQUIRED')
  return { importSlot: slot, importExecution: context.data.importRunExecution as NonNullable<BeginGenerationRequest['importExecution']> }
}

function importRunPurpose(context: WorkflowContext): 'reference' | 'author-manuscript' {
  return context.data.importRunPurpose === 'author-manuscript' ? 'author-manuscript' : 'reference'
}

export function frozenImportContext(context: WorkflowContext): ImportGenerationContext | undefined {
  if (!context.data.importGenerationSlot) return undefined
  const frozen = context.data.importGenerationContext as ImportGenerationContext | undefined
  const slot = context.data.importGenerationSlot as ImportGenerationSlot
  if (!frozen || frozen.slot.runId !== slot.runId || frozen.slot.stage !== slot.stage || frozen.slot.batchId !== slot.batchId) throw new Error('IMPORT_GENERATION_CONTEXT_REQUIRED')
  return frozen
}

const SHA256_HEX = /^[a-f0-9]{64}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => deepJsonEqual(value, right[index]))
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false
    const leftKeys = Object.keys(left).sort()
    const rightKeys = Object.keys(right).sort()
    if (!deepJsonEqual(leftKeys, rightKeys)) return false
    return leftKeys.every(key => deepJsonEqual(left[key], right[key]))
  }
  return false
}

function requireImportGlobalFactsReceipt(
  candidate: ImportGlobalFactsReceipt | ReferenceIsolatedGlobalFactsReceipt | undefined,
  expected: ImportGlobalFactsRequest,
  locale: ErrorDisplayLocale,
): ImportGlobalFactsReceipt | ReferenceIsolatedGlobalFactsReceipt {
  const domainRequest = { ...expected }
  delete domainRequest.generationRunHandle
  const normalizedCore = { ...domainRequest.core }
  for (const field of ['genre', 'subGenre', 'targetAudience', 'goldenFinger', 'globalGuidance', 'coreOutline',
    'worldSetting', 'protagonistProfile', 'premise', 'worldbuilding', 'synopsis'] as const) {
    normalizedCore[field] = normalizedCore[field].trim()
  }
  expected = { ...domainRequest, operationId: domainRequest.operationId.trim(), core: normalizedCore }
  if (candidate && 'mode' in candidate && candidate.mode === 'reference-isolated') {
    if (!isRecord(candidate.core) || !Array.isArray(candidate.characterEntries)) {
      throw authorError(locale, { note: catalogNote('error.importGlobalReceiptInvalid') })
    }
    return candidate
  }
  const committedNames = new Set(candidate?.roster?.snapshot?.entries
    ?.map(entry => typeof entry.name === 'string' ? entry.name.trim() : '')
    .filter(Boolean))
  if (
    !candidate
    || candidate.operationId !== expected.operationId
    || !SHA256_HEX.test(candidate.payloadHash)
    || typeof candidate.idempotent !== 'boolean'
    || !candidate.core
    || (candidate.characterProposal !== undefined
      ? candidate.roster !== undefined
        || !isRecord(candidate.characterProposal)
        || typeof candidate.characterProposal.proposalBatchId !== 'string'
        || !candidate.characterProposal.proposalBatchId.trim()
        || typeof candidate.characterProposal.sourceHash !== 'string'
        || !SHA256_HEX.test(candidate.characterProposal.sourceHash)
        || !deepJsonEqual(candidate.proposalSource, expected)
        || (candidate.mode === 'fill-empty'
          ? !Array.isArray(candidate.suggestions)
          : !deepJsonEqual(candidate.core, expected.core))
      : candidate.proposalSource !== undefined
        || !candidate.roster?.snapshot
        || candidate.roster.snapshot.status !== 'ready'
        || expected.characterEntries.some(entry => !committedNames.has(entry.name.trim())))
  ) throw authorError(locale, { note: catalogNote('error.importGlobalReceiptInvalid') })
  return candidate
}

export class ImportBlueprintPostCommitSyncError extends AuthorError {
  readonly retryOperationId: string

  constructor(readonly commitReceipt: BlueprintRangeCommitReceipt, locale: ErrorDisplayLocale) {
    const failure: Failure = { note: catalogNote('error.importBlueprintSyncFailed',
      { start: commitReceipt.startChapter, end: commitReceipt.endChapter },
    ) }
    super(failure, failureText(locale, failure))
    this.name = 'ImportBlueprintPostCommitSyncError'
    this.retryOperationId = commitReceipt.characterSyncOperation.operationId
  }
}

export function assertImportCompletionNotStopped(
  completion: Pick<LLMCompletion, 'receipt'>,
  callbacks: Pick<CommandExecuteParams['callbacks'], 'log'>,
  context: CommandExecuteParams['context'],
): void {
  const code = completion.receipt.failureCode
  const stopped = code ? importStopFailure(code, true, importRunPurpose(context)) : undefined
  if (!stopped) return
  callbacks.log(workflowUiText(context, `导入停止原因：${code}`, `Import stop reason: ${code}`))
  throw authorError(context.interfaceLocale, stopped)
}

export class InferGlobalSettingsCommand extends BaseWorkflowCommand<void> {
  constructor(
    generationDependencies?: WorkflowGenerationRuntimeDependencies,
    private readonly commitGlobalFacts?: (request: ImportGlobalFactsRequest) => Promise<ImportGlobalFactsReceipt | ReferenceIsolatedGlobalFactsReceipt>,
    private readonly excludeReferenceCorpus = false,
    private readonly referenceIsolated = false,
  ) {
    super(generationDependencies)
  }

  async execute(params: CommandExecuteParams): Promise<void> {
    return this.executeWithGenerationRuntime(params, () => this.executeWithinGeneration(params), { operation: 'import-global-facts', promptKeys: ['infer_novel_config_with_vectors', 'infer_novel_config'], skillStages: ['planning'], output: 'structured-data', ...importGenerationSelection(params.context, 'global') })
  }

  private async decodeImportInferenceWithEndpointRecovery(
    rawResult: string,
    budget: LLMCompletion['receipt']['budget'],
    requests: number,
    castIndex: ManuscriptCastIndex | undefined,
    chapters: readonly ImportedChapter[],
    callbacks: CommandExecuteParams['callbacks'],
    context: CommandExecuteParams['context'],
  ): Promise<ImportInferenceResult> {
    const text = (zhCNText: string, enUSText: string) => workflowUiText(context, zhCNText, enUSText)
    let recoveryTargets: ImportRecoveryTarget[], names: string[]
    try {
      names = decodeRecoveredImportInference(rawResult, [], text, castIndex).result.characterCards.map(card => card.name)
      recoveryTargets = importEndpointRecoveryTargets(rawResult, text, castIndex)
    } catch (error) {
      await this.discardRejectedImportOutput(callbacks)
      const diagnostic = structuredContractDiagnostic(error)
      const where = diagnostic ? `code=${diagnostic.code} path=${diagnostic.path}` : 'characterCards'
      callbacks.log(text(`AI 推演结果没通过校验：${where}`, `The AI inference failed validation: ${where}`))
      throw authorError(context.interfaceLocale, { note: catalogNote(importRunPurpose(context) === 'author-manuscript'
        ? 'error.authorInferenceOutputInvalid' : 'error.importInferenceOutputInvalid') })
    }
    names.push(...recoveryTargets.map(target => target.name))
    const label = (target: ImportRecoveryTarget, open: string, close: string) =>
      target.note !== undefined && names.filter(name => name === target.name).length > 1 ? `${target.name}${open}${target.note}${close}` : target.name
    const deltas: string[] = []
    let used = budget
    while (requests < IMPORT_SLOT_MAX_REQUESTS) {
      const sofar = decodeRecoveredImportInference(rawResult, deltas, text, castIndex)
      if (sofar.accepted < deltas.length || sofar.nextBatch.length === 0) break
      if (used && used.attempt >= used.maxAttempts) break
      let correction: LLMCompletion
      requests += 1
      try {
        correction = await this.requestImportEndpointCards(rawResult, sofar.result.characterCards, sofar.nextBatch, castIndex, chapters, callbacks, context)
      } catch (error) {
        if (error instanceof GenerationAttemptError || error instanceof TerminalProviderFailureError) break
        throw error
      }
      if (correction.receipt.failureCode || correction.finishReason !== 'stop') break
      used = correction.receipt.budget
      deltas.push(correction.content)
    }
    const { result, droppedRelationships, missing } = decodeRecoveredImportInference(rawResult, deltas, text, castIndex)
    if (missing.length > 0) {
      callbacks.log(text(
        `${missing.length} 位人物没有补出角色卡：${missing.map(target => label(target, '（', '）')).join('、')}。导入后可在「角色名单」用「新建角色」或「粘贴 / 导入角色卡」补上。`,
        `${missing.length} ${missing.length === 1 ? 'person has' : 'people have'} no character card yet: ${missing.map(target => label(target, ' (', ')')).join(', ')}. After the import, add them on the Cast page with New character or Paste or import cards.`,
      ))
    }
    if (droppedRelationships.length > 0) {
      const dropped = droppedRelationships.map(item => `${item.source}→${item.target}（${item.relation}）`).join('、')
      const droppedEn = droppedRelationships.map(item => `${item.source}→${item.target} (${item.relation})`).join(', ')
      callbacks.log(text(
        `已丢弃 ${droppedRelationships.length} 条关系（对象没有角色卡）：${dropped}。导入后可在「角色名单」手动补上。`,
        `Dropped ${droppedRelationships.length} relationship(s) whose target has no character card: ${droppedEn}. You can add them on the Cast page after the import.`,
      ))
    }
    return result
  }

  private async requestImportEndpointCards(
    rawResult: string,
    existingCards: ImportInferenceResult['characterCards'],
    unresolvedTargets: readonly ImportRecoveryTarget[],
    castIndex: ManuscriptCastIndex | undefined,
    chapters: readonly ImportedChapter[],
    callbacks: CommandExecuteParams['callbacks'],
    context: CommandExecuteParams['context'],
  ): Promise<LLMCompletion> {
    const frozen = frozenImportContext(context)
    const writingLanguage = frozen?.core.writingLanguage ?? workflowWritingLanguage(context)
    const text = (zhCNText: string, enUSText: string) => workflowUiText(context, zhCNText, enUSText)
    const originalRoot = { ...parseImportInferenceJsonObject(rawResult), characterCards: existingCards }
    const groundedEvidence = buildGroundedBatchEvidence(unresolvedTargets, castIndex, chapters, writingLanguage)
    callbacks.log(text(
      `正在补 ${unresolvedTargets.length} 张角色卡：${unresolvedTargets.map(target => target.name).join('、')}`,
      `Adding ${unresolvedTargets.length} character ${unresolvedTargets.length === 1 ? 'card' : 'cards'}: ${unresolvedTargets.map(target => target.name).join(', ')}`,
    ))
    const correction = await this.callLLMResult(
      promptLanguageText(
        writingLanguage,
        [
          '【导入推演受限补卡校正】',
          '上一轮完整 JSON 已可解析，但 otherCharacters 名单或 characterCards.relationships.target 里有人还没有角色卡。',
          '只输出一个完整 JSON 对象，不要 Markdown、解释或思考过程。',
          '只允许输出严格 delta，顶层必须且只能包含 characterCards。',
          `characterCards 必须新增且只新增这些缺失角色，每人一张卡，name 照抄：${JSON.stringify(unresolvedTargets)}`,
          'note 是这个人在原稿里的身份；和已有角色同名时也是另一个人，按 note 写他。若人物有 aliases，原样保留并补充原文中明确属于同一人的别名/称呼。',
          'currentState 必须基于原文证据中该人物最后出场的章节状态填写，不要编造未出现的事实，确实无法确认的字段填"（待确认）"。',
          '不得回传 novelConfig、architectureFiles 或任何原有角色卡；不得删除、重排、改名或改写任何原角色。',
          '不得新增任意其他角色；delta 角色卡、currentState 与 relationships 内部不得包含合同外字段。',
          '应用端会把 delta 追加到上一轮本地原始 characterCards，再执行完整导入推演 JSON 合同校验和关系闭合校验。',
          ...(groundedEvidence ? ['【本批人物原文与蓝图证据】', groundedEvidence] : []),
          '【delta JSON 合同】',
          '{"characterCards":[{"name":"缺失关系端点精确 name","aliases":["可选：同一人的别名/笔名/称呼"],"role":"protagonist | antagonist | supporting | minor","gender":"非空文本","age":"非空文本或有限数字","appearance":"非空文本","personality":"非空文本","background":"非空文本","abilities":"非空文本","motivation":"非空文本","relationships":[{"target":"最终 characterCards 中另一角色的精确 name","relation":"非空关系文本"}],"arc":"非空文本","notes":"非空文本","currentState":{"location":"非空文本","powerLevel":"非空文本","physicalState":"非空文本","mentalState":"非空文本","keyItems":"非空文本","recentEvents":"非空文本","updatedAtChapter":0}}]}',
          '【上一轮完整 JSON（只用于识别已存在角色，不得回传旧内容）】',
          JSON.stringify(originalRoot),
        ].join('\n'),
        [
          '[Bounded import-inference endpoint-card correction]',
          'The previous complete JSON is parseable, but otherCharacters or characterCards.relationships.target names people who still have no character card.',
          'Output one complete JSON object only, with no Markdown, explanation, or reasoning.',
          'Return a strict delta whose only top-level field is characterCards.',
          `Add one card for each of these missing people and no others, copying name exactly: ${JSON.stringify(unresolvedTargets)}`,
          'note is who this person is in the manuscript. Someone who shares a name with an existing character is still another person; write them from note. Preserve any aliases and include other confirmed alternate labels for the same person.',
          'Base currentState on the latest chapter in the evidence where this character appears; mark genuinely unconfirmed fields as "(to be confirmed)".',
          'Do not return novelConfig, architectureFiles, or any existing card. Do not remove, reorder, rename, or rewrite existing characters.',
          'Every delta card, currentState, and relationship must contain only contract fields.',
          ...(groundedEvidence ? ['[Manuscript and blueprint evidence for this batch]', groundedEvidence] : []),
          '[Delta JSON contract]',
          '{"characterCards":[{"name":"exact missing endpoint name","aliases":["optional alternate names"],"role":"protagonist | antagonist | supporting | minor","gender":"non-empty text","age":"non-empty text or finite number","appearance":"non-empty text","personality":"non-empty text","background":"non-empty text","abilities":"non-empty text","motivation":"non-empty text","relationships":[{"target":"exact name of another final character","relation":"non-empty relationship text"}],"arc":"non-empty text","notes":"non-empty text","currentState":{"location":"non-empty text","powerLevel":"non-empty text","physicalState":"non-empty text","mentalState":"non-empty text","keyItems":"non-empty text","recentEvents":"non-empty text","updatedAtChapter":0}}]}',
          '[Previous complete JSON — identify existing characters only; do not echo it]',
          JSON.stringify(originalRoot),
        ].join('\n'),
      ),
      promptLanguageText(
        writingLanguage,
        '你是导入推演 JSON 受限补卡 delta 生成器。只输出缺失关系端点对应的新增角色卡。',
        'You generate a bounded JSON delta containing only cards for missing relationship endpoints.',
      ),
      callbacks,
      {
        responseFormat: { type: 'json_object' },
        purpose: IMPORT_CARD_RECOVERY_PURPOSE,
        reasoningStage: 'extraction',
        writingSkillStage: 'planning',
      },
      context,
    )
    return correction
  }

  private async executeWithinGeneration({ context, callbacks }: CommandExecuteParams): Promise<void> {
    const projectSession = requireWorkflowProjectSession(context)
    const frozen = frozenImportContext(context)
    const writingLanguage = frozen?.core.writingLanguage ?? workflowWritingLanguage(context)
    const text = (zhCNText: string, enUSText: string) => workflowUiText(context, zhCNText, enUSText)
    const project = useProjectStore.getState().currentProject
    if (!project || !sameProjectSessionContext(
      projectSession,
      projectSessionContextFromProject(project),
    )) throw authorError(context.interfaceLocale, { note: catalogNote('error.importInferenceProjectChanged') })
    const projectSnapshot = Object.freeze({ ...project, novelConfig: Object.freeze({ ...project.novelConfig }) })

    const isolated = frozen?.referenceIsolated === true || this.referenceIsolated
    let baseConfig: NovelConfig
    if (frozen) {
      baseConfig = {
        writingLanguage: frozen.core.writingLanguage,
        creativeStrategy: frozen.core.creativeStrategy,
        narrativeThreadDormantChapterThreshold: frozen.core.narrativeThreadDormantChapterThreshold,
        genre: frozen.core.genre, subGenre: frozen.core.subGenre, targetAudience: frozen.core.targetAudience,
        totalChapters: frozen.core.totalChapters, wordsPerChapter: frozen.core.wordsPerChapter,
        plotStructure: frozen.core.plotStructure as NovelConfig['plotStructure'],
        narrativePOV: frozen.core.narrativePov as NovelConfig['narrativePOV'],
        coreOutline: frozen.core.coreOutline, worldSetting: frozen.core.worldSetting,
        goldenFinger: frozen.core.goldenFinger, protagonistProfile: frozen.core.protagonistProfile,
        globalGuidance: frozen.core.globalGuidance, writingStyle: frozen.core.writingStyle,
        referenceWorks: frozen.core.referenceWorks,
      }
    } else if (isolated) {
      baseConfig = {
        writingLanguage: projectSnapshot.novelConfig.writingLanguage,
        creativeStrategy: projectSnapshot.novelConfig.creativeStrategy,
        narrativeThreadDormantChapterThreshold: projectSnapshot.novelConfig.narrativeThreadDormantChapterThreshold,
        genre: '', subGenre: '', targetAudience: '',
        totalChapters: 0, wordsPerChapter: 0,
        plotStructure: 'freeform', narrativePOV: 'third_limited',
        coreOutline: '', worldSetting: '', goldenFinger: '', protagonistProfile: '',
        globalGuidance: '', writingStyle: '', referenceWorks: '',
      }
    } else {
      baseConfig = projectSnapshot.novelConfig
    }
    const chapters = frozen?.chapters ?? context.data.chapters as ImportedChapter[]
    if (!chapters || chapters.length === 0) throw authorError(context.interfaceLocale, { note: catalogNote('error.importNoChapters') })
    const importRunTotalChapters = frozen?.totalChapters ?? context.data.importRunTotalChapters
    const totalChapters = typeof importRunTotalChapters === 'number'
      && Number.isSafeInteger(importRunTotalChapters)
      && importRunTotalChapters > 0
      ? importRunTotalChapters
      : chapters.length

    callbacks.log(text(
      '通过向量知识库检索关键片段...',
      'Retrieving key passages from the vector knowledge base...',
    ))
    callbacks.setProgress(5)

    const searchTopics = [
      { key: 'worldview', query: promptLanguageText(writingLanguage, '世界观 力量体系 修炼等级 境界', 'world rules power system ranks institutions'), label: text('世界观与力量体系', 'world and power system') },
      { key: 'protagonist', query: promptLanguageText(writingLanguage, '主角 金手指 核心能力 天赋 系统', 'protagonist central advantage core ability talent system'), label: text('主角设定与金手指', 'protagonist and central advantage') },
      { key: 'conflict', query: promptLanguageText(writingLanguage, '敌人 反派 阴谋 危机 矛盾 对手', 'enemy antagonist conspiracy crisis conflict opponent'), label: text('核心矛盾与敌对势力', 'central conflict and opposing forces') },
      { key: 'style', query: promptLanguageText(writingLanguage, '视角 叙述 描写 风格 节奏', 'point of view narration description style pacing'), label: text('写作风格与叙事视角', 'writing style and narrative viewpoint') },
    ]

    const sampledContent: Record<string, string> = {}
    const skipKnowledgeSearch = importRunPurpose(context) === 'reference'
      && (context.data.importSkipKnowledge === true || isolated)
    let totalKnowledgeHits = 0
    if (!skipKnowledgeSearch) {
      for (const topic of searchTopics) {
        this.assertNotCancelled(context)
        try {
          const results = unwrapKnowledgeValue(await ipc.invokeWithProjectSession(
            projectSession,
            this.excludeReferenceCorpus ? 'kb:search-writing-context' : 'kb:search',
            topic.query,
            5,
            context.projectPath,
          ))
          this.assertNotCancelled(context)
          totalKnowledgeHits += results.length
          if (results.length > 0) {
            sampledContent[topic.key] = results
              .map((r: { text: string; score: number; fileName: string }, i: number) =>
                promptLanguageText(
                  writingLanguage,
                  `[${i + 1}] (${r.fileName}, 相关度 ${(r.score * 100).toFixed(0)}%)\n${r.text}`,
                  `[${i + 1}] (${r.fileName}, relevance ${(r.score * 100).toFixed(0)}%)\n${r.text}`,
                )
              ).join('\n\n')
          } else {
            sampledContent[topic.key] = promptLanguageText(writingLanguage, '（未检索到相关内容）', '(no relevant content found)')
          }
          callbacks.log(text(
            `  已检索「${topic.label}」— ${results.length} 条结果`,
            `  Retrieved ${results.length} ${results.length === 1 ? 'result' : 'results'} for "${topic.label}"`,
          ))
        } catch {
          sampledContent[topic.key] = promptLanguageText(writingLanguage, '（向量检索不可用）', '(vector search unavailable)')
          callbacks.log(text(
            `  「${topic.label}」检索失败，将使用降级策略`,
            `  Retrieval failed for "${topic.label}"; using the fallback strategy`,
          ))
        }
      }
    }
    const useQuantileFallback = importRunPurpose(context) === 'reference' && (skipKnowledgeSearch || totalKnowledgeHits === 0)
    let quantilePassages = ''
    if (useQuantileFallback) {
      const providedQuantiles = frozen?.quantileChapters
        ?? (context.data.quantileChapters as ImportedChapter[] | undefined)
      const quantileChapters = providedQuantiles && providedQuantiles.length > 0
        ? providedQuantiles
        : selectStyleSampleChapters(chapters, 5)
      quantilePassages = quantileChapters
        .map(chapter => `${promptLanguageText(writingLanguage, `【第${chapter.number}章】`, `[Chapter ${chapter.number}]`)}\n${chapter.content.trim().slice(0, 2000)}`)
        .join('\n\n---\n\n')
      callbacks.log(text(
        `已按分位采样 ${quantileChapters.length} 章用于宏观拆解（未依赖向量库）`,
        `Using ${quantileChapters.length} quantile-sampled chapters for macro analysis (without vector indexing)`,
      ))
    }
    callbacks.setProgress(20)

    let template = undefined
    if (frozen?.prompts) {
      template = useQuantileFallback
        ? (frozen.prompts.infer_novel_config || frozen.prompts.infer_novel_config_with_vectors)
        : (frozen.prompts.infer_novel_config_with_vectors || frozen.prompts.infer_novel_config)
    }
    if (!template) {
      if (useQuantileFallback) {
        template = await resolvePromptTemplate('infer_novel_config', projectSession, writingLanguage)
          || await resolvePromptTemplate('infer_novel_config_with_vectors', projectSession, writingLanguage)
      } else {
        template = await resolvePromptTemplate('infer_novel_config_with_vectors', projectSession, writingLanguage)
          || await resolvePromptTemplate('infer_novel_config', projectSession, writingLanguage)
      }
    }
    if (!template) throw authorError(context.interfaceLocale, { note: catalogNote('error.importInferenceTemplateMissing') })
    if (useQuantileFallback && template.key === 'infer_novel_config_with_vectors') {
      const crossRef = promptLanguageText(
        writingLanguage,
        '（请综合参考上方分位采样章节片段进行分析）',
        '(See the quantile-sampled chapters above for analysis)',
      )
      sampledContent.worldview = quantilePassages
      sampledContent.protagonist = crossRef
      sampledContent.conflict = crossRef
      sampledContent.style = crossRef
    }

    const firstChapter = chapters[0]?.content?.slice(0, 3000)
      || promptLanguageText(writingLanguage, '（第一章内容不可用）', '(opening chapter unavailable)')
    const latestChapter = chapters[chapters.length - 1]?.content?.slice(0, 3000)
      || promptLanguageText(writingLanguage, '（最新章节不可用）', '(latest chapter unavailable)')
    const castIndex = frozen?.castIndex ?? (context.data.importCastIndex as ManuscriptCastIndex | undefined)
    const castIndexSection = castIndex ? formatCastIndexForGlobalPrompt(castIndex, writingLanguage) : ''
    const inferenceContract = importInferenceJsonContract(writingLanguage)

    const totalChaptersHeader = promptLanguageText(
      writingLanguage,
      `【总章数】${totalChapters} 章`,
      `[Total chapters] ${totalChapters}`,
    )
    const sampleBody = quantilePassages || promptLanguageText(
      writingLanguage,
      `【第1章片段】\n${firstChapter}\n\n【最新章节片段】\n${latestChapter}`,
      `[Opening chapter sample]\n${firstChapter}\n\n[Latest chapter sample]\n${latestChapter}`,
    )

    const prompt = new ImportPromptBuilder(template, writingLanguage)
      .withSampledWorldview(sampledContent.worldview || '')
      .withSampledProtagonist(sampledContent.protagonist || '')
      .withSampledConflict(sampledContent.conflict || '')
      .withSampledStyle(sampledContent.style || '')
      .withFirstChapter(firstChapter)
      .withLatestChapter(latestChapter)
      .withTotalChapters(totalChapters)
      .withSampleContent(`${totalChaptersHeader}\n\n${sampleBody}`)
      .build()
      + (castIndexSection ? `\n\n${castIndexSection}` : '')
      + `\n\n${inferenceContract}`

    callbacks.log(text(
      '正在调用 AI 推演全局小说配置...',
      'Running AI inference for the global novel configuration...',
    ))
    callbacks.setProgress(25)

    let rawResult: string | undefined
    let budget!: LLMCompletion['receipt']['budget']
    let requests = 0
    for (let round = 0; round < IMPORT_INFERENCE_ROUNDS && rawResult === undefined; round += 1) {
      requests += 1
      const initial = await this.callLLMResult(
        prompt,
        composePromptSystemRole({
          systemRole: template.systemRole || promptLanguageText(writingLanguage, '你是一位资深小说编辑和阅读分析师。', 'You are a senior fiction editor and reading analyst.'),
        }, writingLanguage),
        callbacks,
        {
          responseFormat: { type: 'json_object' },
          purpose: 'import-inference',
          reasoningStage: 'planning',
          writingSkillStage: 'planning',
        },
        context,
      )
      assertImportCompletionNotStopped(initial, callbacks, context)
      if (initial.finishReason !== 'stop') throw this.createIncompleteCompletionError(context, initial.finishReason, initial.receipt)
      budget = initial.receipt.budget
      const candidate = recoverStructuredJsonPunctuation(initial.content)
      if (!isRepairableDirectJsonSyntaxFailure(candidate)) {
        rawResult = candidate
        continue
      }
      callbacks.log(text(
        '导入推演 JSON 存在词法错误，正在执行一次完整替代语法修复...',
        'The import-inference JSON has a syntax error; running one full-replacement syntax repair...',
      ))
      const repairTask = buildStructuredSyntaxRepairTask({
        purpose: 'import-inference',
        output: 'structured-data',
        messages: [],
      }, inferenceContract, initial.content, writingLanguage)
      requests += 1
      const repair = await this.callLLMResult(
        repairTask.messages[1].content,
        repairTask.messages[0].content,
        callbacks,
        {
          responseFormat: { type: 'json_object' },
          purpose: repairTask.purpose,
          reasoningStage: 'extraction',
          writingSkillStage: 'planning',
          ...(repairTask.promptBudget ? { promptBudget: repairTask.promptBudget } : {}),
        },
        context,
      )
      assertImportCompletionNotStopped(repair, callbacks, context)
      if (repair.finishReason !== 'stop') throw this.createIncompleteCompletionError(context, repair.finishReason, repair.receipt)
      budget = repair.receipt.budget
      if (preservesStructuredJsonEvidence(initial.content, repair.content)) rawResult = repair.content
      else callbacks.log(text(
        '语法修复改动了推演内容，这一轮作废',
        'The syntax repair changed the inferred content, so this round was discarded.',
      ))
    }
    if (rawResult === undefined) {
      await this.discardRejectedImportOutput(callbacks)
      throw authorError(context.interfaceLocale, { note: catalogNote('error.importInferenceMalformedTwice') })
    }
    this.assertNotCancelled(context)

    callbacks.setProgress(70)
    callbacks.log(text(
      '正在解析 AI 返回结果并写入项目...',
      'Parsing the AI response and committing it to the project...',
    ))

    context.data.importGlobalInferenceCandidate = rawResult
    const inferResult = await this.decodeImportInferenceWithEndpointRecovery(rawResult, budget, requests, castIndex, chapters, callbacks, context)

    let expectedRosterRevision = 0
    if (!isolated) {
      const roster = await ipc.invokeWithProjectSession(
        projectSession,
        'db:character-roster-read',
        context.projectPath,
      )
      if (roster.status !== 'ready' && roster.status !== 'empty') {
        throw authorError(context.interfaceLocale, { note: catalogNote('error.importRosterUnsafe') })
      }
      expectedRosterRevision = roster.revision
    }

    const novelConfig = {
      ...baseConfig,
      ...inferResult.novelConfig,
      totalChapters,
      wordsPerChapter: Math.max(1, Math.round(
        (frozen?.totalWords ?? (typeof context.data.importRunTotalWords === 'number'
          ? context.data.importRunTotalWords
          : chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0)))
        / totalChapters,
      )),
    }
    if (!sameProjectSessionContext(
      projectSession,
      projectSessionContextFromProject(useProjectStore.getState().currentProject),
    )) throw authorError(context.interfaceLocale, { note: catalogNote('error.importConfigProjectChanged') })
    this.assertNotCancelled(context)

    const operationId = `novel-import-global-${frozen?.slot.runId ?? context.runId}`
    const commitRequest: ImportGlobalFactsRequest = {
        operationId,
        ...(context.mainGenerationRunHandle ? { generationRunHandle: context.mainGenerationRunHandle } : {}),
        expectedRosterRevision,
        core: {
          genre: novelConfig.genre,
          subGenre: novelConfig.subGenre,
          targetAudience: novelConfig.targetAudience,
          totalChapters: novelConfig.totalChapters,
          wordsPerChapter: novelConfig.wordsPerChapter,
          plotStructure: novelConfig.plotStructure,
          narrativePov: novelConfig.narrativePOV,
          goldenFinger: novelConfig.goldenFinger,
          globalGuidance: novelConfig.globalGuidance,
          coreOutline: novelConfig.coreOutline,
          worldSetting: novelConfig.worldSetting,
          protagonistProfile: novelConfig.protagonistProfile,
          premise: inferResult.architectureFiles.premise,
          worldbuilding: inferResult.architectureFiles.worldbuilding,
          synopsis: inferResult.architectureFiles.synopsis,
        },
        characterEntries: inferResult.characterCards,
      }
    let rawCommitReceipt: ImportGlobalFactsReceipt | ReferenceIsolatedGlobalFactsReceipt | undefined
    if (this.commitGlobalFacts) {
      rawCommitReceipt = await this.commitGlobalFacts(commitRequest)
    } else {
      const commitResult = await ipc.invokeWithProjectSession(
        projectSession,
        'db:import-global-facts-commit',
        commitRequest,
        context.projectPath,
      )
      if (!commitResult.success) throw authorError(context.interfaceLocale, titledFallback(note('导入的设定没保存', 'The imported settings were not saved.', '取り込んだ設定は保存されていません。'), resultFailure(commitResult)))
      rawCommitReceipt = commitResult.receipt
    }
    const commitReceipt = requireImportGlobalFactsReceipt(
      rawCommitReceipt,
      commitRequest,
      context.interfaceLocale,
    )
    context.data.importGlobalFactsReceipt = commitReceipt

    this.assertNotCancelled(context)
    if (!sameProjectSessionContext(
      projectSession,
      projectSessionContextFromProject(useProjectStore.getState().currentProject),
    )) throw authorError(context.interfaceLocale, { note: catalogNote('error.importConfigProjectChanged') })
    const savedFields = {
      genre: commitReceipt.core.genre,
      subGenre: commitReceipt.core.subGenre,
      targetAudience: commitReceipt.core.targetAudience,
      totalChapters: commitReceipt.core.totalChapters,
      wordsPerChapter: commitReceipt.core.wordsPerChapter,
      plotStructure: commitReceipt.core.plotStructure,
      narrativePOV: commitReceipt.core.narrativePov,
      goldenFinger: commitReceipt.core.goldenFinger,
      globalGuidance: commitReceipt.core.globalGuidance,
      coreOutline: commitReceipt.core.coreOutline,
      worldSetting: commitReceipt.core.worldSetting,
      protagonistProfile: commitReceipt.core.protagonistProfile,
    }
    const authoritativeNovelConfig = { ...baseConfig, ...savedFields }
    if (commitReceipt.mode !== 'reference-isolated') {
      useProjectStore.getState().publishSavedNovelConfig(savedFields, projectSession, 'unsaved-edits')
    }
    const unknown = promptLanguageText(writingLanguage, '未知', 'Unknown')
    const none = promptLanguageText(writingLanguage, '（无）', '(none)')
    context.data.novelConfigSummary = promptLanguageText(
      writingLanguage,
      `类型: ${authoritativeNovelConfig.genre || unknown} | 子类型: ${authoritativeNovelConfig.subGenre || unknown} | 受众: ${authoritativeNovelConfig.targetAudience || unknown}\n`
        + `大纲: ${authoritativeNovelConfig.coreOutline || none}\n`
        + `世界观: ${authoritativeNovelConfig.worldSetting || none}\n`
        + `金手指: ${authoritativeNovelConfig.goldenFinger || none}\n`
        + `主角: ${authoritativeNovelConfig.protagonistProfile || none}`,
      `Genre: ${authoritativeNovelConfig.genre || unknown} | Subgenre: ${authoritativeNovelConfig.subGenre || unknown} | Audience: ${authoritativeNovelConfig.targetAudience || unknown}\n`
        + `Outline: ${authoritativeNovelConfig.coreOutline || none}\n`
        + `World: ${authoritativeNovelConfig.worldSetting || none}\n`
        + `Central advantage: ${authoritativeNovelConfig.goldenFinger || none}\n`
        + `Protagonist: ${authoritativeNovelConfig.protagonistProfile || none}`,
    )
    if (commitReceipt.mode === 'reference-isolated') {
      callbacks.log(text(
        `参考书宏观结构与 ${commitReceipt.characterEntries.length} 位参考角色已隔离归档，未写入本书设定与角色名单。`,
        `Reference macro structure and ${commitReceipt.characterEntries.length} reference characters were archived in isolation without modifying this book’s setup or cast.`,
      ))
      callbacks.setProgress(90)
      return
    }
    if (commitReceipt.mode === 'fill-empty') {
      const suggestionCount = commitReceipt.suggestions?.length ?? 0
      callbacks.log(text(
        `空白的设定与架构已补齐，已有内容没改；${suggestionCount} 条与现有内容不同的反推结果放进了建议，导入后在这张卡片里采用。角色存为提议，等你采用。`,
        `Empty settings and architecture were filled; existing content was left unchanged. ${suggestionCount} inferred ${suggestionCount === 1 ? 'value differs' : 'values differ'} from what you wrote and ${suggestionCount === 1 ? 'is kept as a suggestion' : 'are kept as suggestions'} you can adopt on this run card once the import finishes. Characters are saved as proposals for you to adopt.`,
      ))
    } else if (commitReceipt.characterProposal) {
      const proposalCount = commitReceipt.proposalSource.characterEntries.length
      callbacks.log(text(
        `小说配置、非角色架构与 ${proposalCount} 条角色提议已原子保存；提议保留待采用，尚未创建角色。`,
        `The novel configuration, non-character architecture, and ${proposalCount} character proposals were saved atomically. Proposals remain pending adoption; no characters were created.`,
      ))
    } else {
      const committedCharacterCount = commitReceipt.roster.snapshot.entries.length
      callbacks.log(text(
        `小说配置、非角色架构与 ${committedCharacterCount} 张角色卡已原子提交`,
        `The novel configuration, non-character architecture, and ${committedCharacterCount} character ${committedCharacterCount === 1 ? 'card was' : 'cards were'} committed atomically`,
      ))
    }

    callbacks.setProgress(90)
    this.notifyRefresh(['fileTree', 'characterCards'], context.projectPath, requireWorkflowProjectSession(context))
  }
}


type OutputLimitDetailKind = 'modelLimit' | 'limit' | 'model' | 'plain'

const BLUEPRINT_OUTPUT_LIMIT_KEYS: Readonly<Record<
  'chapter' | 'range',
  Readonly<Record<OutputLimitDetailKind, Readonly<Record<'reasoning' | 'standard', MessageKey>>>>
>> = {
  chapter: {
    modelLimit: {
      reasoning: 'error.importBlueprintOutputLimitChapterModelLimitReasoning',
      standard: 'error.importBlueprintOutputLimitChapterModelLimit',
    },
    limit: {
      reasoning: 'error.importBlueprintOutputLimitChapterLimitReasoning',
      standard: 'error.importBlueprintOutputLimitChapterLimit',
    },
    model: {
      reasoning: 'error.importBlueprintOutputLimitChapterModelReasoning',
      standard: 'error.importBlueprintOutputLimitChapterModel',
    },
    plain: {
      reasoning: 'error.importBlueprintOutputLimitChapterReasoning',
      standard: 'error.importBlueprintOutputLimitChapter',
    },
  },
  range: {
    modelLimit: {
      reasoning: 'error.importBlueprintOutputLimitRangeModelLimitReasoning',
      standard: 'error.importBlueprintOutputLimitRangeModelLimit',
    },
    limit: {
      reasoning: 'error.importBlueprintOutputLimitRangeLimitReasoning',
      standard: 'error.importBlueprintOutputLimitRangeLimit',
    },
    model: {
      reasoning: 'error.importBlueprintOutputLimitRangeModelReasoning',
      standard: 'error.importBlueprintOutputLimitRangeModel',
    },
    plain: {
      reasoning: 'error.importBlueprintOutputLimitRangeReasoning',
      standard: 'error.importBlueprintOutputLimitRange',
    },
  },
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

function resolveEffectiveMaxOutputTokens(
  attempt: GenerationAttemptReceipt | undefined,
  profile: { maxTokens?: number; capabilities?: { maxOutputTokens?: number | null } } | undefined,
): number | undefined {
  const attemptCaps = [
    positiveInteger(attempt?.budget?.maxRequestedOutputTokensPerAttempt),
    positiveInteger(attempt?.capabilities?.maxOutputTokens),
  ].filter((value): value is number => value !== undefined)
  if (attemptCaps.length > 0) return Math.min(...attemptCaps)
  const profileCaps = [
    positiveInteger(profile?.maxTokens),
    positiveInteger(profile?.capabilities?.maxOutputTokens),
  ].filter((value): value is number => value !== undefined)
  return profileCaps.length > 0 ? Math.min(...profileCaps) : undefined
}

function trimmedImportRecoveryModelId(context: WorkflowContext): string | undefined {
  const raw = context.data.importRecoveryModelId
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveOutputLimitDetailKind(
  modelName: string | undefined,
  effectiveMaxOutputTokens: number | undefined,
): OutputLimitDetailKind {
  if (modelName && effectiveMaxOutputTokens !== undefined) return 'modelLimit'
  if (effectiveMaxOutputTokens !== undefined) return 'limit'
  if (modelName) return 'model'
  return 'plain'
}

function hasActiveReasoningEvidence(attempt: GenerationAttemptReceipt | undefined): boolean {
  const reasoningEvents = attempt?.diagnostics?.reasoningEvents
  if (typeof reasoningEvents === 'number' && reasoningEvents > 0) return true
  const reasoningTokens = attempt?.usage?.reasoningTokens
  if (typeof reasoningTokens === 'number' && reasoningTokens > 0) return true
  return false
}

function resolveFailedBlueprintChapterRange(
  orderedChapters: readonly ImportedChapter[],
  validatedItems: readonly ChapterBlueprint[],
  failedItemKeys: readonly StructuredItemKey[] | undefined,
): { firstChapter: number; lastChapter: number } {
  const orderedNumbers = new Set(orderedChapters.map(chapter => chapter.number))
  const failedNumbers = (failedItemKeys ?? [])
    .filter((key): key is number => typeof key === 'number' && orderedNumbers.has(key))
    .sort((left, right) => left - right)
  if (failedNumbers.length > 0) {
    return { firstChapter: failedNumbers[0]!, lastChapter: failedNumbers.at(-1)! }
  }
  const validatedNumbers = new Set(validatedItems.map(item => item.chapterNumber))
  const remaining = orderedChapters.filter(chapter => !validatedNumbers.has(chapter.number))
  const fallbackChapters = remaining.length > 0 ? remaining : orderedChapters
  return { firstChapter: fallbackChapters[0]!.number, lastChapter: fallbackChapters.at(-1)!.number }
}

function describeBlueprintOutputLimitFailure(
  orderedChapters: readonly ImportedChapter[],
  validatedItems: readonly ChapterBlueprint[],
  failedItemKeys: readonly StructuredItemKey[] | undefined,
  attempts: readonly GenerationAttemptReceipt[],
  context: WorkflowContext,
): { note: AuthorNote; logZh: string; logEn: string } {
  const { firstChapter, lastChapter } = resolveFailedBlueprintChapterRange(
    orderedChapters,
    validatedItems,
    failedItemKeys,
  )
  const isSingle = firstChapter === lastChapter
  const lastAttempt = [...attempts].reverse().find(attempt => attempt.finishReason === 'length')
    ?? attempts.at(-1)
  const llmState = useLLMStore.getState()
  const modelId = lastAttempt?.model?.id?.trim()
    || trimmedImportRecoveryModelId(context)
    || context.generationModelId?.trim()
    || routeModelId('import-blueprints')
    || llmState.defaultModelId?.trim()
    || undefined
  const profile = modelId
    ? llmState.models.find(candidate => candidate.id === modelId)
    : undefined
  const modelName = profile?.name?.trim() || profile?.modelName?.trim() || undefined
  const effectiveMaxOutputTokens = resolveEffectiveMaxOutputTokens(lastAttempt, profile)
  const reasoningActive = hasActiveReasoningEvidence(lastAttempt)
  const scope = isSingle ? 'chapter' : 'range'
  const detailKind = resolveOutputLimitDetailKind(modelName, effectiveMaxOutputTokens)
  const key = BLUEPRINT_OUTPUT_LIMIT_KEYS[scope][detailKind][reasoningActive ? 'reasoning' : 'standard']
  const params: NoteParams = {
    ...(isSingle ? { chapter: firstChapter } : { range: authorOwned(`${firstChapter}–${lastChapter}`) }),
    ...(modelName ? { model: authorOwned(modelName) } : {}),
    ...(effectiveMaxOutputTokens !== undefined ? { limit: effectiveMaxOutputTokens } : {}),
  }
  const chapterZh = isSingle ? `第 ${firstChapter} 章` : `第 ${firstChapter}–${lastChapter} 章`
  const chapterEn = isSingle ? `Chapter ${firstChapter}` : `Chapters ${firstChapter}–${lastChapter}`
  const detailPartsZh = [
    ...(modelName ? [`模型 ${modelName}`] : []),
    ...(effectiveMaxOutputTokens !== undefined ? [`当前单次输出上限 ${effectiveMaxOutputTokens} tokens`] : []),
  ]
  const detailZh = detailPartsZh.length > 0 ? `（${detailPartsZh.join('，')}）` : ''
  const reasoningZh = reasoningActive ? '，深度思考会占用单次输出额度' : ''
  const logZh = `蓝图输出超限：${chapterZh}超出单次输出上限${detailZh}${reasoningZh}。请到设置调大最大输出${reasoningActive ? '、关闭深度思考' : ''}，或切换到输出上限更高的模型后点击「继续导入」。`
  const detailPartsEn = [
    ...(modelName ? [`model ${modelName}`] : []),
    ...(effectiveMaxOutputTokens !== undefined ? [`max output ${effectiveMaxOutputTokens} tokens`] : []),
    ...(reasoningActive ? ['reasoning shares this output budget'] : []),
  ]
  const detailEn = detailPartsEn.length > 0 ? ` (${detailPartsEn.join('; ')})` : ''
  const logEn = `Blueprint output limit exceeded: ${chapterEn} exceeded the single-response output limit${detailEn}. In Settings, raise max output${reasoningActive ? ', turn off reasoning,' : ''} or switch to a higher-limit model, then click Continue import.`
  return {
    note: catalogNote(key, params),
    logZh,
    logEn,
  }
}

function resolveImportPriorBlueprints(
  frozen: ImportGenerationContext | undefined,
): readonly PriorBlueprintSummary[] {
  return frozen?.priorBlueprints ?? []
}

function extractReplayBatchChapterNumbers(text: string): number[] | null {
  const recovered = recoverStructuredJsonPunctuation(text).trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(recovered)
  const candidate = fenced ? fenced[1]!.trim() : recovered
  if (!candidate || !/^[{[]/u.test(candidate)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return null
  }
  const items = isRecord(parsed) && Array.isArray(parsed.blueprints)
    ? parsed.blueprints
    : Array.isArray(parsed)
      ? parsed
      : null
  if (!items || items.length === 0) return null
  const numbers: number[] = []
  for (const item of items) {
    if (!isRecord(item)) return null
    const value = item.chapterNumber
    const chapterNumber = typeof value === 'number'
      ? value
      : typeof value === 'string' && /^[1-9]\d*$/u.test(value.trim())
        ? Number(value.trim())
        : Number.NaN
    if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) return null
    numbers.push(chapterNumber)
  }
  return [...new Set(numbers)].sort((left, right) => left - right)
}

function chunkChaptersByMaxBatchSize(
  chapters: readonly ImportedChapter[],
): ImportedChapter[][] {
  const batches: ImportedChapter[][] = []
  for (let index = 0; index < chapters.length; index += IMPORT_RUN_BLUEPRINT_BATCH_SIZE) {
    batches.push(chapters.slice(index, index + IMPORT_RUN_BLUEPRINT_BATCH_SIZE))
  }
  return batches
}

function recoverImportReplayBatches(
  orderedChapters: readonly ImportedChapter[],
  context: WorkflowContext,
): ImportedChapter[][] | null {
  const recoveryView = context.data.importRecoveryView as MainGenerationRunView | undefined
  const removedModel = context.data.importRecoveryRemovedModel === true
  const snapshots = recoveryView ? (recoveryView.candidates ?? recoveryView.artifacts) : []
  const batches: ImportedChapter[][] = []
  let offset = 0
  let skippedCompleted = false
  for (const snapshot of snapshots) {
    if (snapshot.status !== 'completed' || !snapshot.text.trim()) continue
    const numbers = extractReplayBatchChapterNumbers(snapshot.text)
    if (!numbers || numbers.length === 0 || offset + numbers.length > orderedChapters.length) {
      skippedCompleted = true
      continue
    }
    if (skippedCompleted && batches.length === 0 && numbers.length < orderedChapters.length) {
      return chunkChaptersByMaxBatchSize(orderedChapters)
    }
    const slice = orderedChapters.slice(offset, offset + numbers.length)
    if (slice.every((chapter, index) => chapter.number === numbers[index])) {
      batches.push(slice)
      offset += slice.length
      if (offset === orderedChapters.length) return batches
    } else {
      skippedCompleted = true
    }
  }
  if (!removedModel) return null
  if (offset > 0 && !skippedCompleted) {
    return [...batches, ...chunkChaptersByMaxBatchSize(orderedChapters.slice(offset))]
  }
  return chunkChaptersByMaxBatchSize(orderedChapters)
}

export class InferBlueprintsPerChapterCommand extends BaseWorkflowCommand<void> {
  private static readonly MAX_CHAPTERS_PER_OPERATION = 50
  private static readonly MAX_ITEMS_PER_BATCH = IMPORT_RUN_BLUEPRINT_BATCH_SIZE

  constructor(
    generationDependencies?: WorkflowGenerationRuntimeDependencies,
    private readonly commitBlueprintRange?: (
      request: BlueprintRangeCommitRequest,
    ) => Promise<BlueprintRangeCommitReceipt | ReferenceIsolatedBlueprintReceipt>,
    private readonly referenceIsolated = false,
    private readonly allowSlotSplitHandoff = false,
  ) {
    super(generationDependencies)
  }

  async execute(params: CommandExecuteParams): Promise<void> {
    if (!params.context.data.importGenerationSlot && Array.isArray(params.context.data.chapters)) {
      const writingLanguage = workflowWritingLanguage(params.context)
      const fallbackConfigSummary = this.referenceIsolated
        ? promptLanguageText(writingLanguage, '（参考书独立拆解，不引用本书设定）', '(isolated reference analysis without current book setup)')
        : (typeof params.context.data.novelConfigSummary === 'string' ? params.context.data.novelConfigSummary : undefined)
      const precheck = planImportBlueprintBatches(
        params.context.data.chapters as ImportedChapter[],
        params.context.generationModelId,
        {
          configSummary: fallbackConfigSummary,
          planningSkillContent: params.context.writingSkills?.planning?.content,
          writingLanguage,
        },
      )
      if (precheck.oversizedChapters.length > 0) {
        throw authorError(params.context.interfaceLocale, {
          note: blueprintChapterOversizedNote(precheck.oversizedChapters[0]!.number),
        })
      }
    }
    return this.executeWithGenerationRuntime(params, () => this.executeWithinGeneration(params), { operation: 'import-blueprints', promptKeys: ['infer_single_chapter_blueprint'], skillStages: ['planning'], output: 'structured-data', ...(this.allowSlotSplitHandoff ? { recoverPendingBlueprintSplit: true } : {}), ...importGenerationSelection(params.context, 'blueprints') })
  }

  private async executeWithinGeneration({ context, callbacks }: CommandExecuteParams): Promise<void> {
    const projectSession = requireWorkflowProjectSession(context)
    const frozen = frozenImportContext(context)
    const writingLanguage = frozen?.core.writingLanguage ?? workflowWritingLanguage(context)
    const text = (zhCNText: string, enUSText: string) => workflowUiText(context, zhCNText, enUSText)
    const project = useProjectStore.getState().currentProject
    if (!project || !sameProjectSessionContext(
      projectSession,
      projectSessionContextFromProject(project),
    )) throw authorError(context.interfaceLocale, { note: catalogNote('error.importBlueprintProjectChanged') })

    const chapters = frozen?.chapters ?? context.data.chapters as ImportedChapter[]
    const isolated = frozen?.referenceIsolated === true || this.referenceIsolated
    let configSummary: string
    if (frozen) {
      configSummary = JSON.stringify(frozen.core)
    } else if (isolated) {
      configSummary = promptLanguageText(writingLanguage, '（参考书独立拆解，不引用本书设定）', '(isolated reference analysis without current book setup)')
    } else {
      configSummary = (context.data.novelConfigSummary as string)
        || promptLanguageText(writingLanguage, '（配置概要不可用）', '(configuration summary unavailable)')
    }
    if (!chapters || chapters.length === 0) throw authorError(context.interfaceLocale, { note: catalogNote('error.importNoChapters') })

    const template = frozen ? frozen.prompts.infer_single_chapter_blueprint
      : await resolvePromptTemplate('infer_single_chapter_blueprint', projectSession, writingLanguage)
    if (!template) throw authorError(context.interfaceLocale, { note: catalogNote('error.importBlueprintTemplateMissing') })

    if (chapters.length > InferBlueprintsPerChapterCommand.MAX_CHAPTERS_PER_OPERATION) {
      throw authorError(context.interfaceLocale, { note: catalogNote('error.importBlueprintTooManyChapters',
        { count: chapters.length, limit: InferBlueprintsPerChapterCommand.MAX_CHAPTERS_PER_OPERATION },
      ) })
    }
    const orderedChapters = [...chapters].sort((left, right) => left.number - right.number)
    const startChapter = orderedChapters[0]?.number
    const endChapter = orderedChapters.at(-1)?.number
    if (
      startChapter === undefined
      || endChapter === undefined
      || orderedChapters.some((chapter, index) => chapter.number !== startChapter + index)
    ) {
      throw authorError(context.interfaceLocale, { note: catalogNote('error.importBlueprintRangeNotContiguous') })
    }

    const priorBlueprints = resolveImportPriorBlueprints(frozen)
    const recoveredBatches = recoverImportReplayBatches(orderedChapters, context)
    let plannedBatches: ImportedChapter[][]
    if (recoveredBatches) {
      plannedBatches = recoveredBatches
    } else {
      const planningModelId = trimmedImportRecoveryModelId(context) ?? context.generationModelId
      const planned = planImportBlueprintBatches(orderedChapters, planningModelId, {
        configSummary,
        savedBlueprints: priorBlueprints,
        planningSkillContent: context.writingSkills?.planning?.content,
        templateContent: template.content,
        taskGuidance: template.taskGuidance,
        systemRole: template.systemRole,
        writingLanguage,
      })
      if (planned.oversizedChapters.length > 0) {
        throw authorError(context.interfaceLocale, {
          note: blueprintChapterOversizedNote(planned.oversizedChapters[0]!.number),
        })
      }
      plannedBatches = planned.batches
    }
    const estimatedCalls = plannedBatches.length
    callbacks.log(text(
      `开始分批推演蓝图（共 ${chapters.length} 章，预计至多 ${estimatedCalls} 次调用）...`,
      `Inferring blueprints in batches (${chapters.length} ${chapters.length === 1 ? 'chapter' : 'chapters'}; at most ${estimatedCalls} model ${estimatedCalls === 1 ? 'call' : 'calls'})...`,
    ))
    callbacks.setProgress(5)

    const blueprintsBeforeGlobal = context.data.importBlueprintsBeforeGlobal !== false
    const contract: StructuredBatchContract<ImportedChapter, ChapterBlueprint> = {
      buildTask: ({ items, validatedPrefix }) => {
        const activeChapterNumbers = items.map(item => item.number)
        const previous = mergePriorBlueprints(priorBlueprints, validatedPrefix, items[0]?.number)
        callbacks.log(text(
          `  正在推演第 ${activeChapterNumbers[0]}–${activeChapterNumbers.at(-1)} 章...`,
          `  Inferring Chapters ${activeChapterNumbers[0]}–${activeChapterNumbers.at(-1)}...`,
        ))
        callbacks.setProgress(5 + Math.round((validatedPrefix.length / orderedChapters.length) * 80))
        return buildBlueprintInferenceTask({
          template,
          writingLanguage,
          items,
          previous,
          configSummary,
          chapterHeading: chapter => importedChapterHeading(writingLanguage, chapter, context),
          chapterTitle: chapter => importedPromptTitle(chapter, context),
          activeChapterNumbers,
          purpose: 'import-chapter-blueprints',
          blueprintsBeforeGlobal,
        })
      },
      buildCompactSingleTask: ({ item, validatedPrefix, diagnostic }) => {
        const previous = mergePriorBlueprints(priorBlueprints, validatedPrefix, item.number)
        callbacks.log(diagnostic
          ? text(
              `  正在按校验诊断重试第 ${item.number} 章...`,
              `  Retrying Chapter ${item.number} with validation feedback...`,
            )
          : text(
              `  正在为第 ${item.number} 章执行精简重试...`,
              `  Retrying Chapter ${item.number} with a more compact output...`,
            ))
        return buildBlueprintInferenceTask({
          template,
          writingLanguage,
          items: [item],
          previous,
          configSummary,
          chapterHeading: chapter => importedChapterHeading(writingLanguage, chapter, context),
          chapterTitle: chapter => importedPromptTitle(chapter, context),
          activeChapterNumbers: [item.number],
          purpose: 'import-chapter-blueprints',
          blueprintsBeforeGlobal,
          compactOutput: !diagnostic,
          diagnostic,
        })
      },
      inputKey: chapter => chapter.number,
      outputKey: blueprint => blueprint.chapterNumber,
      decode: (content, items) => {
        const chapters = items.map(item => item.number)
        const { blueprints, droppedRelationshipHints } = blueprintsBeforeGlobal
          ? parseImportBlueprintSemanticResponseText(content, chapters)
          : { blueprints: parseBlueprintSemanticResponseText(content, chapters), droppedRelationshipHints: undefined }
        return blueprints.map(blueprint => {
          const { chapterNumber, relationshipHints } = blueprint
          const dropped = droppedRelationshipHints?.get(chapterNumber)
          if (dropped) {
            callbacks.log(text(
              `第 ${chapterNumber} 章有 ${dropped} 条关系提示涉及未出场人物，已忽略（保留 ${relationshipHints.length} 条）。`,
              `Chapter ${chapterNumber}: ignored ${dropped} relationship ${dropped === 1 ? 'hint' : 'hints'} referencing off-stage characters (${relationshipHints.length} kept).`,
            ))
          }
          return {
            ...withoutBlueprintBridge(blueprint),
            ...(blueprintsBeforeGlobal ? { newCharacterCandidates: [] } : {}),
            userGuidance: '',
            notes: '',
            notesUpdatedAt: '',
          }
        })
      },
      validateItem: validateBlueprintSemanticItem,
    }

    const execution = this.requireGenerationExecution()
    const planningSession = injectWritingSkillIntoSession(execution.session, context, 'planning')
    const initialCompactSingle = execution.mainOwned
      && orderedChapters.length === 1
      && context.data.importBlueprintRetryMode === 'compact-single'
    const logLengthSplit = (items: readonly ImportedChapter[]) => {
      callbacks.log(text(
        `  第 ${items[0]!.number}–${items.at(-1)!.number} 章输出超出单次上限，正在自动拆分为更小批次继续推演...`,
        `  Chapters ${items[0]!.number}–${items.at(-1)!.number} exceeded the single-response output limit; splitting into smaller batches to continue...`,
      ))
    }
    let handoffSplitAt: number | undefined
    const batch = await createStructuredBatchExecutor({
      contract,
      session: planningSession,
      writingLanguage,
      allowPostDispatchContextLengthSplit: false,
      onBeforePostDispatchLengthRecovery: async recovery => {
        this.assertNotCancelled(context)
        const currentImportSelection = importGenerationSelection(context, 'blueprints')
        if (execution.mainOwned && currentImportSelection) {
          if (orderedChapters.length > 1) {
            if (this.allowSlotSplitHandoff && context.mainGenerationRunHandle) {
              const splitResult = await ipc.invokeWithProjectSession(projectSession, 'import-generation:split-blueprint-slot', {
                handle: context.mainGenerationRunHandle,
                execution: currentImportSelection.importExecution,
              })
              handoffSplitAt = splitResult.splitAt
              if (recovery.kind === 'split') {
                logLengthSplit(recovery.items)
              } else {
                callbacks.log(text(
                  `  第 ${recovery.item.number} 章输出超出单次上限，正在将第 ${orderedChapters[0]!.number}–${orderedChapters.at(-1)!.number} 章拆分为独立小批继续推演...`,
                  `  Chapter ${recovery.item.number} exceeded the single-response output limit; splitting Chapters ${orderedChapters[0]!.number}–${orderedChapters.at(-1)!.number} into smaller batches to continue...`,
                ))
              }
              return 'handoff'
            }
            return 'stop'
          }
          if (recovery.kind === 'compact-single' && recovery.validatedCount === 0) {
            const previousRetryMode = context.data.importBlueprintRetryMode
            context.data.importBlueprintRetryMode = 'compact-single'
            try {
              await this.advanceMainGenerationRun({
                operation: 'import-blueprints',
                promptKeys: ['infer_single_chapter_blueprint'],
                skillStages: ['planning'],
                output: 'structured-data',
                importBlueprintRetryMode: 'compact-single',
                ...currentImportSelection,
              })
            } catch (error) {
              context.data.importBlueprintRetryMode = previousRetryMode
              throw error
            }
            return context.data.importBlueprintRetryMode === 'compact-single'
              ? 'continue-fresh-run'
              : 'retry-normal-fresh-run'
          }
          return 'stop'
        }
        if (recovery.kind === 'split') {
          logLengthSplit(recovery.items)
        }
        return 'continue'
      },
      onAttempt: receipt => this.reportGenerationPromptBudget(callbacks, receipt),
    }).execute({
      items: orderedChapters,
      batches: plannedBatches,
      limits: {
        maxBatchItems: InferBlueprintsPerChapterCommand.MAX_ITEMS_PER_BATCH,
        maxCompactSingleFallbacks: orderedChapters.length,
      },
      ...(initialCompactSingle ? { initialCompactSingleKeys: [orderedChapters[0]!.number] } : {}),
      signal: execution.signal,
    })
    if (!batch.ok) {
      if (handoffSplitAt !== undefined) {
        throw new ImportBlueprintBatchSplitRequestedError(handoffSplitAt)
      }
      if (batch.failure.terminal) throw batch.failure.terminal
      if (batch.failure.code === 'invalid_output') await this.discardRejectedImportOutput(callbacks)
      const errorCode = codeOf(batch.failure.failure)
      if (errorCode) callbacks.log(text(`蓝图推演停止原因：${errorCode}`, `Blueprint inference stop reason: ${errorCode}`))
      if (batch.failure.detail) callbacks.log(text(`蓝图推演诊断：${batch.failure.detail}`, `Blueprint inference diagnostic: ${batch.failure.detail}`))
      const reason = failureText(context.interfaceLocale, batch.failure.failure)
      callbacks.log(text(`蓝图推演没完成：${reason}`, `Blueprint inference did not finish: ${reason}`))
      if (batch.failure.code === 'limit_exceeded' && batch.failure.reason === 'output_limit') {
        const outputLimit = describeBlueprintOutputLimitFailure(
          orderedChapters,
          batch.validatedItems,
          batch.failure.failedItemKeys,
          batch.receipt.attempts,
          context,
        )
        callbacks.log(text(outputLimit.logZh, outputLimit.logEn))
        throw authorError(context.interfaceLocale, { note: outputLimit.note })
      }
      const stopped = errorCode && importStopFailure(errorCode, batch.failure.code === 'deadline', importRunPurpose(context))
      if (stopped) throw authorError(context.interfaceLocale, stopped)
      if (errorCode) throw authorError(context.interfaceLocale, titledFailure(note('蓝图推演失败', 'Blueprint inference failed.', 'ブループリントの推定に失敗しました。'), batch.failure.failure))
      throw authorError(context.interfaceLocale, { note: catalogNote(importRunPurpose(context) === 'author-manuscript'
        ? 'error.authorBlueprintNotInferred' : 'error.importBlueprintNotInferred') })
    }

    this.assertNotCancelled(context)
    const authorTitles = new Map(importRunPurpose(context) === 'author-manuscript'
      ? orderedChapters.map(chapter => [chapter.number, authorChapterTitle(chapter, context.data.importTitlesRepeat === true)]) : [])
    const commitRequest: BlueprintRangeCommitRequest = {
        mode: 'replace-range',
        operationId: `import-blueprints-${frozen?.slot.runId ?? context.runId}-${startChapter}-${endChapter}`,
        ...(context.mainGenerationRunHandle ? { generationRunHandle: context.mainGenerationRunHandle } : {}),
        startChapter,
        endChapter,
        blueprints: batch.items.map(blueprint => ({ ...blueprint, title: authorTitles.get(blueprint.chapterNumber) || blueprint.title })),
      }
    let commitReceipt: BlueprintRangeCommitReceipt | ReferenceIsolatedBlueprintReceipt
    if (this.commitBlueprintRange) {
      commitReceipt = await this.commitBlueprintRange(commitRequest)
    } else {
      const commit = await ipc.invokeWithProjectSession(
        projectSession,
        'db:blueprint-commit-range',
        commitRequest,
        context.projectPath,
      )
      if (!commit.success || !commit.receipt) {
        throw authorError(context.interfaceLocale, titledFallback(note('导入的蓝图没保存', 'The imported blueprints were not saved.', '取り込んだブループリントは保存されていません。'), specificWriteFailure(commit)))
      }
      commitReceipt = commit.receipt
    }
    if (isReferenceIsolatedBlueprintReceipt(commitReceipt)) {
      if (commitReceipt.blueprints.length !== orderedChapters.length) {
        throw authorError(context.interfaceLocale, { note: catalogNote('error.importBlueprintReceiptIncomplete') })
      }
      context.data.blueprintCommitReceipt = commitReceipt
      callbacks.log(text(
        `参考细纲样本已隔离归档：共 ${commitReceipt.blueprints.length} 章，未写入本书蓝图`,
        `Archived ${commitReceipt.blueprints.length} isolated reference outline ${commitReceipt.blueprints.length === 1 ? 'sample' : 'samples'} without writing to this book’s blueprints`,
      ))
      callbacks.setProgress(100)
      return
    }
    if (commitReceipt.snapshot.length !== orderedChapters.length) {
      throw authorError(context.interfaceLocale, { note: catalogNote('error.importBlueprintReceiptIncomplete') })
    }
    context.data.blueprintCommitReceipt = commitReceipt
    try {
      const syncReceipt = await retryDirectoryCharacterSync(
        commitReceipt.characterSyncOperation.operationId,
        context.projectPath,
        projectSession,
        context.interfaceLocale,
      )
      context.data.blueprintCharacterSyncReceipt = syncReceipt
    } catch {
      throw new ImportBlueprintPostCommitSyncError(commitReceipt, context.interfaceLocale)
    }

    const committedChapterCount = commitReceipt.snapshot.length
    callbacks.log(text(
      `蓝图推演完成：${committedChapterCount} 章已一次提交`,
      `Blueprint inference complete: ${committedChapterCount} ${committedChapterCount === 1 ? 'chapter was' : 'chapters were'} committed in one operation`,
    ))
    callbacks.setProgress(100)
    this.notifyRefresh(['fileTree', 'blueprints'], context.projectPath, projectSession)
  }
}
