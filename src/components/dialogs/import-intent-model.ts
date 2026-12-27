import type { LocalizedText } from '../../i18n/core'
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
  targetMode: 'new' | 'current'
  intent: ImportIntent
  chapterCount: number
  text: LocalizedText
}): string {
  const { importing, purpose, targetMode, intent, chapterCount, text } = params
  if (importing) {
    return purpose === 'author-manuscript'
      ? text('导入中...', 'Importing...', '取り込み中…')
      : text('处理中...', 'Running...', '処理中…')
  }
  if (purpose === 'author-manuscript') {
    return text(
      `确认导入（${chapterCount} 章）`,
      `Confirm import (${chapterCount} ${pluralEn(chapterCount, 'chapter')})`,
      `取り込みを確定（${chapterCount}章）`,
    )
  }
  if (targetMode === 'current') {
    return text(
      `导入当前项目（${chapterCount} 章）`,
      `Import into current project (${chapterCount} ${pluralEn(chapterCount, 'chapter')})`,
      `現在のプロジェクトに取り込む（${chapterCount}章）`,
    )
  }
  if (intent === 'style-only') {
    return text(
      `开始提取文风（${chapterCount} 章）`,
      `Extract style (${chapterCount} ${pluralEn(chapterCount, 'chapter')})`,
      `文体を抽出（${chapterCount}章）`,
    )
  }
  return text(
    `开始拆解参考书（${chapterCount} 章）`,
    `Start reference analysis (${chapterCount} ${pluralEn(chapterCount, 'chapter')})`,
    `参考書の分析を開始（${chapterCount}章）`,
  )
}

export function describeAuthorConfirmation(
  loading: boolean,
  preview: AuthorManuscriptImportPreview | null,
  text: LocalizedText,
): string {
  if (loading) {
    return text('正在核对章节连续性与项目权威状态…', 'Checking chapter continuity and project authority…', '章の連続性とプロジェクトの定稿の状態を確認しています。')
  }
  if (preview?.classification === 'ready') {
    return text(
      `确认后将新增 ${preview.newChapterNumbers.length} 章权威定稿；下一章为第 ${preview.nextChapterNumber} 章。确认前不会写入项目。`,
      `Confirmation will add ${preview.newChapterNumbers.length} authoritative finalized ${pluralEn(preview.newChapterNumbers.length, 'chapter')}; the next chapter will be ${preview.nextChapterNumber}. The project is not changed before confirmation.`,
      `確定すると${preview.newChapterNumbers.length}章分の正式な定稿を追加し、次は第${preview.nextChapterNumber}章になります。確定するまでプロジェクトには書き込みません。`,
    )
  }
  if (preview?.classification === 'exact-duplicate') {
    return text('全部章节已存在且内容相同；确认后也不会重复发布。', 'All chapters already exist with identical content. Confirmation will not republish them.', 'すべての章が同じ内容で登録済みです。確定しても再公開されません。')
  }
  return text('当前清单不能导入，请按上方提示修正。', 'This manifest cannot be imported. Follow the guidance above to correct it.', 'この一覧のままでは取り込めません。上の案内に従って修正してください。')
}

export function formatAuthorInferenceLabels(selection: AuthorModuleSelection, text: LocalizedText): string[] {
  return [
    selection.style ? text('文风', 'style', '文体') : '',
    selection.global ? text('设定与角色', 'settings and cast', '設定と登場人物') : '',
    selection.blueprints ? text('逐章蓝图', 'chapter blueprints', '章別ブループリント') : '',
  ].filter(Boolean)
}
