import type { GenerationTask } from '../generation/generation-harness'
import type { WritingLanguage } from '../../shared/writing-language'
import { blueprintSemanticGenerationContract } from '../../shared/blueprint-semantic-contract'
import {
  planBlueprintInferenceBatches,
  resolveInitialBlueprintBatchSize,
  utf8ByteLength,
} from '../../shared/finalized-blueprint-inference'
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../../shared/generation-owner-contract'
import { IMPORT_RUN_BLUEPRINT_BATCH_SIZE } from '../../shared/import-run'
import type { ModelProfile } from '../../shared/ipc-channels'
import { computeModelExecutionRevision } from '../../shared/model-execution-revision'
import { contextWindowOutputCap, resolveContextWindow } from '../../shared/model-profile-draft'
import {
  availableGenerationModelId,
  parseStageModelIds,
  routeStageModel,
  stageOfOperation,
  type StageModelIds,
} from '../../shared/model-stage-routing'
import {
  resolveModelProfileBudgetCapabilities,
  resolveModelProfileCapabilities,
  resolveModelProfileReasoningMapping,
} from '../../shared/provider-presets'
import {
  hasPresetReasoningMapping,
  isAutoProbeRecordFresh,
  isMatchingAutoProbeRecord,
} from '../../shared/reasoning-auto-probe'
import { resolveReasoningPolicy } from '../../shared/reasoning-policy'
import type { CreativeStrategy, GenerationReasoningStage } from '../../shared/reasoning-types'
import { useLLMStore } from '../../stores/llm-store'
import { useProjectStore } from '../../stores/project-store'
import { blueprintCastGuidance, promptChapterHeading, promptLanguageText } from '../prompt-language'
import { ImportPromptBuilder } from '../prompts/prompt-builder'
import { composePromptSystemRole, type PromptTemplate } from '../prompt-templates'

const TEMPLATE_BASE_OVERHEAD_BYTES = 4096
const NOVEL_CONFIG_SUMMARY_PLACEHOLDER = '{{novel_config_summary}}'
const CHAPTER_CONTENT_PLACEHOLDER = '{{chapter_content}}'
const NOVEL_CONFIG_SUMMARY_PLACEHOLDER_BYTES = utf8ByteLength(NOVEL_CONFIG_SUMMARY_PLACEHOLDER)
const CHAPTER_CONTENT_PLACEHOLDER_BYTES = utf8ByteLength(CHAPTER_CONTENT_PLACEHOLDER)
const MAX_PRIOR_BLUEPRINTS = 10
export const ESTIMATED_PLANNED_PRIOR_BLUEPRINT_BYTES: Readonly<Record<WritingLanguage, number>> = Object.freeze({
  'zh-CN': 768,
  'en-US': 512,
})

export interface BlueprintInferenceChapter {
  number: number
  title: string
  content: string
  wordCount: number
}

export interface PriorBlueprintSummary {
  readonly chapterNumber: number
  readonly title: string
  readonly keyEvents: string
  readonly purpose?: string
  readonly endState?: string
}

export function mergePriorBlueprints(
  frozenPrior: readonly PriorBlueprintSummary[] | undefined,
  validatedPrefix: readonly PriorBlueprintSummary[],
  beforeChapterNumber?: number,
): PriorBlueprintSummary[] {
  const byChapter = new Map<number, PriorBlueprintSummary>()
  for (const item of frozenPrior ?? []) {
    if (beforeChapterNumber !== undefined && item.chapterNumber >= beforeChapterNumber) continue
    byChapter.set(item.chapterNumber, item)
  }
  for (const item of validatedPrefix) {
    if (beforeChapterNumber !== undefined && item.chapterNumber >= beforeChapterNumber) continue
    byChapter.set(item.chapterNumber, item)
  }
  return [...byChapter.values()].sort((left, right) => left.chapterNumber - right.chapterNumber)
}

export interface BlueprintModelBatchProfile {
  readonly modelId: string | null
  readonly modelRevision: string | null
  readonly contextWindowTokens: number
  readonly maxOutputTokens: number | undefined
  readonly reasoningActive: boolean
  readonly initialBatchSize: number
}

export interface BlueprintModelBatchProfileOptions {
  readonly operation?: 'import-blueprints' | 'infer-finalized-blueprints'
  readonly stage?: GenerationReasoningStage
  readonly writingLanguage?: WritingLanguage
  readonly creativeStrategy?: CreativeStrategy
  readonly maxBatchSize?: number
  readonly modelState?: {
    readonly models: readonly ModelProfile[]
    readonly defaultModelId: string | null
    readonly stageModelIds: StageModelIds
  }
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

function isRoutableModelCandidate(candidate: unknown): candidate is ModelProfile {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
  return 'id' in candidate
    && typeof candidate.id === 'string'
    && 'purposes' in candidate
    && Array.isArray(candidate.purposes)
}

function sanitizeModelRoutingState(
  rawState: BlueprintModelBatchProfileOptions['modelState'] | ReturnType<typeof useLLMStore.getState> | undefined,
): {
  readonly models: readonly ModelProfile[]
  readonly defaultModelId: string | null
  readonly stageModelIds: StageModelIds
} {
  const models = Array.isArray(rawState?.models)
    ? rawState.models.filter(isRoutableModelCandidate)
    : []
  const defaultModelId = typeof rawState?.defaultModelId === 'string'
    ? rawState.defaultModelId
    : null
  const stageModelIds = parseStageModelIds(rawState?.stageModelIds)
  return { models, defaultModelId, stageModelIds }
}

function isKnownDefaultReasoningModelName(modelName: unknown): boolean {
  if (typeof modelName !== 'string') return false
  const normalized = modelName.trim().toLowerCase()
  if (!normalized) return false
  const baseName = normalized.split('/').at(-1) ?? normalized
  if (/(?:^|[-_.:])(?:instruct|non-?thinking|no-?think)(?:$|[-_.:])/u.test(baseName)) {
    return false
  }
  if (/^o[134](?:$|[-_.:])/u.test(baseName)) return true
  if (/(?:^|[-_.:])(?:deepseek[-_.]?r1|r1[-_.]?distill|qwq|reasoner|thinking)(?:$|[-_.:])/u.test(baseName)) {
    return true
  }
  if (/(?:^|[-_.:])(?:coder|max|plus|turbo|vl)(?:$|[-_.:])/u.test(baseName)) {
    return false
  }
  if (/^qwen3(?:\.\d+)?(?:$|[-_.:](?:\d+(?:\.\d+)?b|a\d+b)(?:$|[-_.:]))/u.test(baseName)) {
    return true
  }
  return false
}

function resolveBlueprintModelMaxOutputTokens(model: ModelProfile): number | undefined {
  const verifiedBudget = resolveModelProfileBudgetCapabilities(model)
  const verifiedCaps = resolveModelProfileCapabilities(model)
  const caps = [
    positiveInteger(model.maxTokens),
    positiveInteger(model.capabilities?.maxOutputTokens),
    positiveInteger(verifiedBudget?.maxOutputTokens),
    positiveInteger(verifiedCaps?.maxOutputTokens),
  ].filter((value): value is number => value !== undefined)
  if (caps.length === 0) return undefined
  const unconstrained = Math.min(...caps)
  const window = resolveContextWindow(model)
  return Math.min(unconstrained, contextWindowOutputCap(window))
}

function resolveBlueprintReasoningActive(
  model: ModelProfile,
  creativeStrategy?: CreativeStrategy,
  stage: GenerationReasoningStage = 'extraction',
): boolean {
  const policy = resolveReasoningPolicy({ model, creativeStrategy, stage })
  if (policy.status !== 'unsupported') {
    return policy.effective !== 'off'
  }
  const autoProbe = model.reasoningAutoProbe
  if (autoProbe && isMatchingAutoProbeRecord(model) && isAutoProbeRecordFresh(autoProbe)) {
    if (autoProbe.status === 'non-reasoning') return false
    if (autoProbe.status === 'uncontrollable' || autoProbe.status === 'unobservable') return true
  }
  if (resolveModelProfileReasoningMapping(model) !== undefined || hasPresetReasoningMapping(model)) {
    return true
  }
  if (resolveModelProfileCapabilities(model)?.reasoning === true) return true
  if (model.capabilities?.reasoning === true) return true
  if (model.capabilities?.reasoning === false && model.capabilitySources?.reasoning === 'manual') {
    return false
  }
  return isKnownDefaultReasoningModelName(model.modelName)
}

export function resolveBlueprintModelBatchProfile(
  preferredModelId?: string | null,
  options?: BlueprintModelBatchProfileOptions,
): BlueprintModelBatchProfile {
  const state = sanitizeModelRoutingState(options?.modelState ?? useLLMStore.getState())
  const operation = options?.operation ?? 'import-blueprints'
  const stage = options?.stage ?? 'extraction'
  const normalizedPreferredModelId = typeof preferredModelId === 'string' ? preferredModelId : null
  const modelId = availableGenerationModelId(state.models, normalizedPreferredModelId)
    ?? routeStageModel(stageOfOperation(operation), state).modelId
  const model = modelId ? state.models.find(candidate => candidate.id === modelId) : undefined
  const contextWindowTokens = model ? resolveContextWindow(model).tokens : DEFAULT_CONTEXT_WINDOW_TOKENS
  const maxOutputTokens = model ? resolveBlueprintModelMaxOutputTokens(model) : undefined
  const creativeStrategy = options?.creativeStrategy
    ?? useProjectStore.getState().currentProject?.novelConfig?.creativeStrategy
  const reasoningActive = model ? resolveBlueprintReasoningActive(model, creativeStrategy, stage) : false
  const initialBatchSize = resolveInitialBlueprintBatchSize({
    maxOutputTokens,
    reasoningActive,
    writingLanguage: options?.writingLanguage,
    maxBatchSize: options?.maxBatchSize,
  })
  return {
    modelId: model?.id ?? null,
    modelRevision: model && typeof model.baseUrl === 'string'
      ? computeModelExecutionRevision(model)
      : null,
    contextWindowTokens,
    maxOutputTokens,
    reasoningActive,
    initialBatchSize,
  }
}

export interface ImportBlueprintBatchBudgetInput extends BlueprintInferenceBudgetEstimatorInput {
  priorPlannedChapterNumbers?: readonly number[]
  contextWindowTokens?: number
  maxBatchSize?: number
  maxOutputTokens?: number | null
  reasoningActive?: boolean
}

export function planImportBlueprintBatches<T extends { number: number; content: string }>(
  chapters: readonly T[],
  generationModelId: string | undefined,
  budget?: ImportBlueprintBatchBudgetInput,
): {
  batches: T[][]
  oversizedChapters: T[]
} {
  const estimator = budget ? createBlueprintInferenceBudgetEstimator(budget) : undefined
  const plannedNumbers = budget?.priorPlannedChapterNumbers?.length
    ? [...budget.priorPlannedChapterNumbers, ...chapters.map(chapter => chapter.number)]
    : chapters.map(chapter => chapter.number)
  const modelProfile = resolveBlueprintModelBatchProfile(generationModelId, {
    operation: 'import-blueprints',
    writingLanguage: budget?.writingLanguage,
  })
  const contextWindowTokens = typeof budget?.contextWindowTokens === 'number'
    && Number.isFinite(budget.contextWindowTokens)
    && budget.contextWindowTokens > 0
    ? budget.contextWindowTokens
    : modelProfile.contextWindowTokens
  const maxBatchSize = typeof budget?.maxBatchSize === 'number'
    && Number.isSafeInteger(budget.maxBatchSize)
    && budget.maxBatchSize >= 1
    ? budget.maxBatchSize
    : IMPORT_RUN_BLUEPRINT_BATCH_SIZE
  const maxOutputTokens = budget && budget.maxOutputTokens !== undefined
    ? budget.maxOutputTokens
    : modelProfile.maxOutputTokens
  const reasoningActive = budget?.reasoningActive !== undefined
    ? budget.reasoningActive
    : modelProfile.reasoningActive
  const plan = planBlueprintInferenceBatches(
    chapters.map(chapter => ({
      chapter,
      chapterNumber: chapter.number,
      contentBytes: utf8ByteLength(chapter.content),
    })),
    {
      contextWindowTokens,
      maxBatchSize,
      maxOutputTokens,
      reasoningActive,
      writingLanguage: budget?.writingLanguage,
      ...(estimator
        ? {
            extraPromptBytesForBatch: estimator.forPlannedChapters(plannedNumbers),
            chapterByteMultiplier: estimator.chapterByteMultiplier,
          }
        : {}),
    },
  )
  return {
    batches: plan.batches.map(items => items.map(entry => entry.chapter)),
    oversizedChapters: plan.oversizedChapters.map(entry => entry.chapter),
  }
}

export interface BlueprintInferenceBudgetEstimatorInput {
  configSummary?: string
  savedBlueprints?: readonly PriorBlueprintSummary[]
  maxPriorBlueprints?: number
  reserveMissingPriorSlots?: boolean
  planningSkillContent?: string
  templateContent?: string
  taskGuidance?: string
  systemRole?: string
  writingLanguage?: WritingLanguage
}

export interface BlueprintInferenceBudgetEstimator {
  readonly chapterByteMultiplier: number
  extraPromptBytesForBatch(firstChapterNumber: number, maxPriorBlueprints?: number): number
  forPlannedChapters(plannedChapterNumbers: readonly number[]): (firstChapterNumber: number) => number
}

function priorBlueprintSummary(item: PriorBlueprintSummary): string {
  return item.keyEvents.trim() || (item.purpose ?? '').trim() || (item.endState ?? '').trim()
}

function formatPriorBlueprintLine(
  item: PriorBlueprintSummary,
  writingLanguage: WritingLanguage,
): string {
  return promptLanguageText(
    writingLanguage,
    `${promptChapterHeading(writingLanguage, item.chapterNumber, item.title)}：${priorBlueprintSummary(item)}`,
    `${promptChapterHeading(writingLanguage, item.chapterNumber, item.title)} — ${priorBlueprintSummary(item)}`,
  )
}

function formatPriorBlueprints(
  previous: readonly PriorBlueprintSummary[],
  writingLanguage: WritingLanguage,
): string {
  return mergePriorBlueprints(previous, [])
    .slice(-MAX_PRIOR_BLUEPRINTS)
    .map(item => formatPriorBlueprintLine(item, writingLanguage))
    .join('\n')
}

function countPlaceholderOccurrences(text: string | undefined, placeholder: string): number {
  if (!text) return 0
  let count = 0
  for (
    let index = text.indexOf(placeholder);
    index !== -1;
    index = text.indexOf(placeholder, index + placeholder.length)
  ) {
    count += 1
  }
  return count
}

function computeInvariantPromptOverhead(input: {
  configSummary?: string
  planningSkillContent?: string
  templateContent?: string
  taskGuidance?: string
  systemRole?: string
}): {
  readonly baseBytes: number
  readonly novelConfigSummaryOccurrences: number
  readonly chapterByteMultiplier: number
} {
  const renderedGuidance = input.taskGuidance?.trim() ? input.taskGuidance : ''
  const templateConfigCount = countPlaceholderOccurrences(
    input.templateContent,
    NOVEL_CONFIG_SUMMARY_PLACEHOLDER,
  )
  const guidanceConfigCount = countPlaceholderOccurrences(
    renderedGuidance,
    NOVEL_CONFIG_SUMMARY_PLACEHOLDER,
  )
  const templateChapterCount = countPlaceholderOccurrences(
    input.templateContent,
    CHAPTER_CONTENT_PLACEHOLDER,
  )
  const guidanceChapterCount = countPlaceholderOccurrences(
    renderedGuidance,
    CHAPTER_CONTENT_PLACEHOLDER,
  )
  const hasTemplateContent = typeof input.templateContent === 'string' && input.templateContent.length > 0
  const novelConfigSummaryOccurrences = hasTemplateContent
    ? templateConfigCount + guidanceConfigCount
    : 1 + guidanceConfigCount
  const chapterByteMultiplier = Math.max(
    1,
    hasTemplateContent
      ? templateChapterCount + guidanceChapterCount
      : 1 + guidanceChapterCount,
  )
  const rawTemplateBytes = utf8ByteLength(input.templateContent ?? '')
    + utf8ByteLength(renderedGuidance)
    + utf8ByteLength(input.systemRole ?? '')
  const literalTemplateBytes = Math.max(
    0,
    rawTemplateBytes
      - (templateConfigCount + guidanceConfigCount) * NOVEL_CONFIG_SUMMARY_PLACEHOLDER_BYTES
      - (templateChapterCount + guidanceChapterCount) * CHAPTER_CONTENT_PLACEHOLDER_BYTES,
  )
  const extraTemplateBytes = Math.max(0, literalTemplateBytes - TEMPLATE_BASE_OVERHEAD_BYTES)
  const configBytes = input.configSummary ? utf8ByteLength(input.configSummary) : 0
  const skillBytes = input.planningSkillContent ? utf8ByteLength(input.planningSkillContent) : 0
  return {
    baseBytes: novelConfigSummaryOccurrences * configBytes + skillBytes + extraTemplateBytes,
    novelConfigSummaryOccurrences,
    chapterByteMultiplier,
  }
}

function countNumbersBefore(
  sortedNumbers: readonly number[],
  target: number,
): number {
  let low = 0
  let high = sortedNumbers.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (sortedNumbers[mid]! < target) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

function countPriorBlueprints(
  sortedBlueprints: readonly PriorBlueprintSummary[],
  firstChapterNumber: number,
): number {
  let low = 0
  let high = sortedBlueprints.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (sortedBlueprints[mid]!.chapterNumber < firstChapterNumber) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

function normalizePriorBlueprintLimit(value: number | undefined): number {
  if (value === undefined) return MAX_PRIOR_BLUEPRINTS
  if (Number.isNaN(value) || value <= 0) return 0
  if (!Number.isFinite(value)) return MAX_PRIOR_BLUEPRINTS
  return Math.min(MAX_PRIOR_BLUEPRINTS, Math.floor(value))
}

export function createBlueprintInferenceBudgetEstimator(
  input: BlueprintInferenceBudgetEstimatorInput,
): BlueprintInferenceBudgetEstimator {
  const writingLanguage = input.writingLanguage ?? 'zh-CN'
  const defaultPriorLimit = normalizePriorBlueprintLimit(input.maxPriorBlueprints)
  const reserveMissingPriorSlots = input.reserveMissingPriorSlots === true
  const plannedLineBytes = ESTIMATED_PLANNED_PRIOR_BLUEPRINT_BYTES[writingLanguage]
  const invariant = computeInvariantPromptOverhead(input)
  const sortedBlueprints = mergePriorBlueprints(input.savedBlueprints, [])
  const lineByteCache = new Map<number, number>()
  const priorBytesByWindow = new Map<number, number>()

  const priorBytesForWindow = (count: number, maxPriorBlueprints: number): number => {
    const limit = normalizePriorBlueprintLimit(maxPriorBlueprints)
    if (count <= 0 || !(limit > 0)) return 0
    const cacheKey = count * (MAX_PRIOR_BLUEPRINTS + 1) + limit
    const cached = priorBytesByWindow.get(cacheKey)
    if (cached !== undefined) return cached
    const start = Math.max(0, count - limit)
    let totalBytes = count - start - 1
    for (let index = start; index < count; index += 1) {
      let lineBytes = lineByteCache.get(index)
      if (lineBytes === undefined) {
        lineBytes = utf8ByteLength(formatPriorBlueprintLine(sortedBlueprints[index]!, writingLanguage))
        lineByteCache.set(index, lineBytes)
      }
      totalBytes += lineBytes
    }
    priorBytesByWindow.set(cacheKey, totalBytes)
    return totalBytes
  }

  const plannedBytesFor = (savedCount: number, plannedCount: number): number => (
    plannedCount > 0
      ? plannedCount * plannedLineBytes + (savedCount > 0 ? plannedCount : plannedCount - 1)
      : 0
  )

  const conservativePriorBytes = (
    firstChapterNumber: number,
    limit: number,
    priorCount: number,
    survivingSaved: number,
    plannedOnly: number,
    savedBytes: number,
  ): number => {
    const windowStart = Math.max(1, firstChapterNumber - limit)
    const totalWindowChapters = Math.max(0, firstChapterNumber - windowStart)
    const missingSlots = Math.max(0, totalWindowChapters - (survivingSaved + plannedOnly))
    const paddedCurrentBytes = savedBytes + plannedBytesFor(survivingSaved, plannedOnly + missingSlots)
    let windowSavedCount = 0
    for (let index = priorCount - 1; index >= 0 && windowSavedCount < totalWindowChapters; index -= 1) {
      if (sortedBlueprints[index]!.chapterNumber < windowStart) break
      windowSavedCount += 1
    }
    const windowSavedBytes = priorBytesForWindow(priorCount, windowSavedCount)
    const windowTotalBytes = windowSavedBytes + plannedBytesFor(windowSavedCount, totalWindowChapters - windowSavedCount)
    return Math.max(paddedCurrentBytes, windowTotalBytes)
  }

  const extraPromptBytesForBatch = (
    firstChapterNumber: number,
    maxPriorBlueprints?: number,
  ): number => {
    const limit = maxPriorBlueprints === undefined
      ? defaultPriorLimit
      : normalizePriorBlueprintLimit(maxPriorBlueprints)
    if (invariant.novelConfigSummaryOccurrences <= 0 || !(limit > 0)) {
      return invariant.baseBytes
    }
    const priorCount = countPriorBlueprints(sortedBlueprints, firstChapterNumber)
    const survivingSaved = Math.min(priorCount, limit)
    const savedBytes = priorBytesForWindow(priorCount, survivingSaved)
    const previousBytes = reserveMissingPriorSlots
      ? conservativePriorBytes(firstChapterNumber, limit, priorCount, survivingSaved, 0, savedBytes)
      : savedBytes
    return invariant.baseBytes + invariant.novelConfigSummaryOccurrences * previousBytes
  }

  const forPlannedChapters = (
    plannedChapterNumbers: readonly number[],
  ): ((firstChapterNumber: number) => number) => {
    const sortedPlanned = [...new Set(plannedChapterNumbers)].sort((left, right) => left - right)
    return (firstChapterNumber: number) => {
      if (invariant.novelConfigSummaryOccurrences <= 0 || !(defaultPriorLimit > 0)) {
        return invariant.baseBytes
      }
      const priorCount = countPriorBlueprints(sortedBlueprints, firstChapterNumber)
      const earlierPlannedCount = countNumbersBefore(sortedPlanned, firstChapterNumber)
      let savedIndex = priorCount - 1
      let plannedIndex = earlierPlannedCount - 1
      let slots = 0
      let survivingSaved = 0
      let plannedOnly = 0
      while (slots < defaultPriorLimit && (savedIndex >= 0 || plannedIndex >= 0)) {
        const savedChapter = savedIndex >= 0 ? sortedBlueprints[savedIndex]!.chapterNumber : -Infinity
        const plannedChapter = plannedIndex >= 0 ? sortedPlanned[plannedIndex]! : -Infinity
        if (savedChapter > plannedChapter) {
          survivingSaved += 1
          savedIndex -= 1
        } else if (plannedChapter > savedChapter) {
          plannedOnly += 1
          plannedIndex -= 1
        } else {
          survivingSaved += 1
          savedIndex -= 1
          plannedIndex -= 1
        }
        slots += 1
      }
      const savedBytes = priorBytesForWindow(priorCount, survivingSaved)
      const previousBytes = reserveMissingPriorSlots
        ? conservativePriorBytes(
            firstChapterNumber,
            defaultPriorLimit,
            priorCount,
            survivingSaved,
            plannedOnly,
            savedBytes,
          )
        : savedBytes + plannedBytesFor(survivingSaved, plannedOnly)
      return invariant.baseBytes + invariant.novelConfigSummaryOccurrences * previousBytes
    }
  }

  return {
    chapterByteMultiplier: invariant.chapterByteMultiplier,
    extraPromptBytesForBatch,
    forPlannedChapters,
  }
}

export function buildBlueprintInferenceTask<TChapter extends BlueprintInferenceChapter>(input: {
  template: PromptTemplate
  writingLanguage: WritingLanguage
  items: readonly TChapter[]
  previous: readonly PriorBlueprintSummary[]
  configSummary: string
  chapterHeading: (chapter: TChapter) => string
  chapterTitle: (chapter: TChapter) => string
  activeChapterNumbers: readonly number[]
  purpose: string
  blueprintsBeforeGlobal?: boolean
  compactOutput?: boolean
  diagnostic?: { code: string; path: string; field: string }
}): GenerationTask {
  const { template, writingLanguage, items, previous, configSummary } = input
  const source = items.map(chapter => promptLanguageText(
    writingLanguage,
    `【${input.chapterHeading(chapter)}】\n${chapter.content}`,
    `[${input.chapterHeading(chapter)}]\n${chapter.content}`,
  )).join('\n\n')
  const prior = formatPriorBlueprints(previous, writingLanguage)
    || promptLanguageText(writingLanguage, '（无）', '(none)')
  const diagnosticNotice = input.diagnostic
    ? promptLanguageText(
        writingLanguage,
        `\n【上次合同违规】code=${input.diagnostic.code} path=${input.diagnostic.path} field=${input.diagnostic.field}。丢弃上次输出，按上述合同完整重建；relationships 的 from/to 必须逐字复制本项 characters 中已有的姓名，未出场人物的关系直接删除或传 []。`,
        `\n[Previous contract violation] code=${input.diagnostic.code} path=${input.diagnostic.path} field=${input.diagnostic.field}. Discard the previous output and rebuild the complete item under the contract above; every relationships from/to entry must exactly copy a name from this item's characters array, or omit that relationship / use [].`,
      )
    : input.compactOutput
      ? promptLanguageText(
          writingLanguage,
          '\n【精简输出要求】上次回复触发单次输出长度上限。请保持所有必填 JSON 字段完整合法，但显著压缩每个文本字段的篇幅（keyEvents 控制在 2–3 句核心事件，purpose 与 suspenseHook 各用 1 句简述，characters 只保留本章实际出场人物，relationships 仅保留核心关系或传 []），不要冗长铺陈。',
          '\n[Compact output requirement] The previous reply hit the single-response output length limit. Keep every required JSON field valid and complete, but tighten every text field substantially (keep keyEvents to 2-3 core sentences, purpose and suspenseHook to 1 concise sentence each, include only characters on-stage in this chapter, and keep only essential relationships or use []).',
        )
      : ''
  const castGuidance = blueprintCastGuidance(writingLanguage)
  const prompt = new ImportPromptBuilder(template, writingLanguage)
    .withChapterContent(source)
    .withChapterNumber(items[0]?.number ?? 1)
    .withChapterTitle(items.map(input.chapterTitle).filter(Boolean).join(', '))
    .withNovelConfigSummary(promptLanguageText(
      writingLanguage,
      `${configSummary}\n\n【已验证前缀】\n${prior}`,
      `${configSummary}\n\n[Previously validated prefix]\n${prior}`,
    ))
    .build()
    + promptLanguageText(
      writingLanguage,
      '\n\n【最终不可变输出合同】\n本合同取代上述模板中的任何旧 JSON 示例或字段名，不得沿用缺少字段的旧示例。\n',
      '\n\n[Final immutable output contract]\nThis contract replaces every older JSON example or field name in the template.\n',
    )
    + `${blueprintSemanticGenerationContract(writingLanguage)}\n`
    + (template.content.includes(castGuidance) ? '' : `${castGuidance}\n`)
    + promptLanguageText(
      writingLanguage,
      `${input.blueprintsBeforeGlobal ? '导入蓝图阶段统一由后续全书角色阶段生成完整角色卡，因此每项的 newCharacterCandidates 必须固定返回 []。\n' : ''}本批必须且只能完整返回以下 chapterNumber：${input.activeChapterNumbers.join('、')}。`,
      `${input.blueprintsBeforeGlobal ? 'During import, full character cards are extracted in the dedicated global cast stage, so newCharacterCandidates must always be [] for every item.\n' : ''}Return complete items for exactly these chapterNumber values: ${input.activeChapterNumbers.join(', ')}.`,
    )
    + diagnosticNotice
  return {
    purpose: input.purpose,
    reasoningStage: 'extraction',
    output: 'structured-data',
    messages: [
      {
        role: 'system',
        content: composePromptSystemRole({
          systemRole: template.systemRole || promptLanguageText(
            writingLanguage,
            '你是一位专业的小说结构分析师。',
            'You are a professional fiction-structure analyst.',
          ),
        }, writingLanguage),
      },
      { role: 'user', content: prompt },
    ],
  }
}
