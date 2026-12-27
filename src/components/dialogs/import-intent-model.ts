import type { LocalizedText } from '../../i18n/core'
import type { ModularImportCostEstimate } from '../../services/workflows/import-workflow'
import type { AuthorManuscriptImportPreview } from '../../shared/author-manuscript-import'
import type { ImportPurpose, ImportRunModuleOptions } from '../../shared/import-run'
import { pluralEn } from '../../shared/plural-en'

export type ImportIntent = 'style-only' | 'reference-decompose' | 'author-manuscript'

export interface ReferenceModuleSelection {
  style: boolean
  knowledge: boolean
  global: boolean
  blueprints: boolean
}

export interface AuthorModuleSelection {
  style: boolean
  global: boolean
  blueprints: boolean
}

export function purposeForIntent(intent: ImportIntent): ImportPurpose {
  return intent === 'author-manuscript' ? 'author-manuscript' : 'reference'
}

export function referenceModulesFromOptions(options: ImportRunModuleOptions): ReferenceModuleSelection {
  if (options.styleOnly) {
    return { style: true, knowledge: false, global: false, blueprints: false }
  }
  return {
    style: options.skipStyle !== true,
    knowledge: options.skipKnowledge !== true,
    global: options.skipGlobal !== true,
    blueprints: options.skipBlueprints !== true,
  }
}

export function authorModulesFromRun(run: {
  authorInference?: boolean
  skipStyle?: boolean
  skipGlobal?: boolean
  skipBlueprints?: boolean
}): AuthorModuleSelection {
  if (!run.authorInference) {
    return { style: false, global: false, blueprints: false }
  }
  return {
    style: run.skipStyle !== true,
    global: run.skipGlobal !== true,
    blueprints: run.skipBlueprints !== true,
  }
}

export function authorOptionsForSelection(selection: AuthorModuleSelection): ImportRunModuleOptions {
  if (!hasSelectedAuthorModules(selection)) {
    return {
      authorInference: false,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    }
  }
  return {
    authorInference: true,
    skipStyle: !selection.style,
    skipGlobal: !selection.global,
    skipBlueprints: !selection.blueprints,
  }
}

export function persistedReferenceOptionsOf(run: ImportRunModuleOptions): ImportRunModuleOptions {
  if (run.styleOnly) {
    return {
      styleOnly: true,
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }
  }
  return {
    styleOnly: false,
    referenceIsolated: run.referenceIsolated === true,
    skipKnowledge: run.skipKnowledge === true,
    skipStyle: run.skipStyle === true,
    skipGlobal: run.skipGlobal === true,
    skipBlueprints: run.skipBlueprints === true,
  }
}

export function moduleOptionsForSelection(
  intent: ImportIntent,
  referenceModules: ReferenceModuleSelection,
  authorModules: AuthorModuleSelection,
): ImportRunModuleOptions {
  if (intent === 'style-only') {
    return {
      styleOnly: true,
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }
  }
  if (intent === 'reference-decompose') {
    return {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: !referenceModules.knowledge,
      skipStyle: !referenceModules.style,
      skipGlobal: !referenceModules.global,
      skipBlueprints: !referenceModules.blueprints,
    }
  }
  return {
    skipStyle: !authorModules.style,
    skipGlobal: !authorModules.global,
    skipBlueprints: !authorModules.blueprints,
  }
}

export function hasSelectedReferenceModules(selection: ReferenceModuleSelection): boolean {
  return selection.style || selection.knowledge || selection.global || selection.blueprints
}

export function hasSelectedAuthorModules(selection: AuthorModuleSelection): boolean {
  return selection.style || selection.global || selection.blueprints
}

export function formatImportPrimaryAction(params: {
  importing: boolean
  purpose: ImportPurpose
  intent: ImportIntent
  chapterCount: number
  text: LocalizedText
}): string {
  const { importing, purpose, intent, chapterCount, text } = params
  if (importing) {
    return purpose === 'author-manuscript'
      ? text('导入中…', 'Importing…', '取り込み中…')
      : text('处理中…', 'Running…', '処理中…')
  }
  if (purpose === 'author-manuscript') {
    return chapterCount > 0
      ? text(`导入 ${chapterCount} 章`, `Import ${chapterCount} ${pluralEn(chapterCount, 'chapter')}`, `${chapterCount}章を取り込む`)
      : text('导入原稿', 'Import manuscript', '原稿を取り込む')
  }
  if (intent === 'style-only') {
    return chapterCount > 0
      ? text(`提取文风（${chapterCount} 章）`, `Extract style (${chapterCount} ${pluralEn(chapterCount, 'chapter')})`, `文体を抽出（${chapterCount}章）`)
      : text('提取文风', 'Extract style', '文体を抽出')
  }
  return chapterCount > 0
    ? text(`开始拆解（${chapterCount} 章）`, `Start breakdown (${chapterCount} ${pluralEn(chapterCount, 'chapter')})`, `分析を開始（${chapterCount}章）`)
    : text('开始拆解', 'Start breakdown', '分析を開始')
}

export function describeAuthorConfirmation(
  loading: boolean,
  preview: AuthorManuscriptImportPreview | null,
  text: LocalizedText,
): string {
  if (loading) {
    return text('正在核对章节顺序与定稿状态…', 'Checking chapter order and finalized status…', '章の並びと定稿の状態を確認しています…')
  }
  if (preview?.classification === 'ready') {
    return text(
      `确认后新增 ${preview.newChapterNumbers.length} 章定稿，下一章是第 ${preview.nextChapterNumber} 章`,
      `Confirmation adds ${preview.newChapterNumbers.length} finalized ${pluralEn(preview.newChapterNumbers.length, 'chapter')}; next chapter is ${preview.nextChapterNumber}`,
      `確定すると${preview.newChapterNumbers.length}章の定稿を追加し、次は第${preview.nextChapterNumber}章になります`,
    )
  }
  if (preview?.classification === 'exact-duplicate') {
    return text('全部章节已是相同定稿，确认后不会重复导入', 'All chapters already exist with identical finalized text', 'すべての章が同じ内容で定稿済みのため重複取り込みは行いません')
  }
  return text('当前清单不能导入，请按上方提示修正', 'This list cannot be imported; follow the notice above', 'このままでは取り込めません。上の案内に従って修正してください')
}

export function formatAuthorInferenceLabels(selection: AuthorModuleSelection, text: LocalizedText): string[] {
  return [
    selection.style ? text('文风', 'style', '文体') : '',
    selection.global ? text('设定与角色', 'settings and cast', '設定と登場人物') : '',
    selection.blueprints ? text('逐章蓝图', 'chapter blueprints', '章別ブループリント') : '',
  ].filter(Boolean)
}

const kTokens = (tokens: number) => `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`

export function formatReferenceWorkloadLine(
  costEstimate: ModularImportCostEstimate | null,
  text: LocalizedText,
): string | null {
  if (!costEstimate) return null
  if (costEstimate.estimatedCalls <= 0) {
    return text('仅建立参考索引，不调用生成模型', 'Index only, no generation model calls', '索引のみ作成（生成モデル呼び出しなし）')
  }
  return text(
    `预计调用模型 ${costEstimate.estimatedCalls} 次 · 约 ${kTokens(costEstimate.estimatedTokens)}`,
    `Est. ${costEstimate.estimatedCalls} model ${pluralEn(costEstimate.estimatedCalls, 'call')} · ~${kTokens(costEstimate.estimatedTokens)}`,
    `モデル呼び出し目安 ${costEstimate.estimatedCalls}回 · 約${kTokens(costEstimate.estimatedTokens)}`,
  )
}
