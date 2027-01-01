import { useId } from 'react'
import { pluralEn } from '../../shared/plural-en'
import type { CreativeStrategy } from '../../shared/reasoning-types'
import type { StyleSampleSelectionStats } from '../../shared/style-sample-selection'
import { resolveWritingLanguage, type WritingLanguage } from '../../shared/writing-language'
import { resolveBlueprintModelBatchProfile } from '../../services/workflows/blueprint-inference-task'
import type { ModularImportCostEstimate } from '../../services/workflows/import-workflow'
import { useLLMStore } from '../../stores/llm-store'
import { useLocaleStore } from '../../stores/locale-store'
import { useProjectStore } from '../../stores/project-store'
import { Check as Checkbox } from '../ui/Check'
import {
  hasSelectedReferenceModules,
  type AuthorModuleSelection,
  type ImportIntent,
  type ReferenceModuleSelection,
} from './import-intent-model'

export function ImportIntentStep({
  intent,
  onChangeIntent,
}: {
  intent: ImportIntent
  onChangeIntent: (intent: ImportIntent) => void
}) {
  const text = useLocaleStore(s => s.text)
  const groupName = useId()

  const cards: Array<{
    id: ImportIntent
    testId: string
    title: string
    desc: string
  }> = [
    {
      id: 'style-only',
      testId: 'import-intent-style-only',
      title: text('只学文风', 'Learn writing style', '文体だけ学ぶ'),
      desc: text(
        '分 5 章取样，只调用 1 次模型，提取后先预览再确认写入，不改设定与蓝图。',
        'Samples up to 5 chapters in 1 call. Preview and confirm before applying, without touching setup or blueprints.',
        '最大5章を抽出して1回だけ呼び出します。確認後に適用し、設定やブループリントは変更しません。',
      ),
    },
    {
      id: 'reference-decompose',
      testId: 'import-purpose-reference',
      title: text('拆解参考书', 'Decompose reference book', '参考書を分析'),
      desc: text(
        '按需勾选拆解项，结果单独存放，不改本书设定、角色与蓝图。',
        'Pick only the modules you want. Results stay separate and never overwrite this book.',
        '必要な分析項目だけを選択。結果は別に保存し、作品の設定やブループリントは上書きしません。',
      ),
    },
    {
      id: 'author-manuscript',
      testId: 'import-purpose-author',
      title: text('导入我的原稿', 'Import my manuscript', '自分の原稿を取り込む'),
      desc: text(
        '按章导入为定稿，接着往下写，不会混入参考资料。',
        'Imports chapters in order as finalized text to keep writing, separate from reference material.',
        '章番号順に定稿として取り込んで続きを執筆できます。参考資料には混ざりません。',
      ),
    },
  ]

  return (
    <fieldset className="import-intent-fieldset">
      <legend>{text('导入方式', 'Import mode', '取り込み方法')}</legend>
      <div className="import-intent-grid">
        {cards.map(card => {
          const selected = intent === card.id
          return (
            <label
              key={card.id}
              className="import-intent-card"
              data-testid={card.testId}
              data-selected={selected || undefined}
            >
              <input
                type="radio"
                name={groupName}
                value={card.id}
                checked={selected}
                onChange={() => onChangeIntent(card.id)}
              />
              <span className="import-intent-body">
                <span className="import-intent-title">{card.title}</span>
                <span
                  className="import-intent-desc"
                  data-testid={selected ? 'import-purpose-explanation' : undefined}
                >
                  {card.desc}
                </span>
              </span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

export function ReferenceModulesList({
  referenceModules,
  inspectedChapterCount,
  writingLanguage: writingLanguageProp,
  creativeStrategy: creativeStrategyProp,
  onChangeReferenceModules,
}: {
  referenceModules: ReferenceModuleSelection
  inspectedChapterCount?: number
  writingLanguage?: WritingLanguage
  creativeStrategy?: CreativeStrategy
  onChangeReferenceModules: (next: ReferenceModuleSelection) => void
}) {
  const text = useLocaleStore(s => s.text)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const stageModelIds = useLLMStore(s => s.stageModelIds)
  const currentWritingLanguage = useProjectStore(s => resolveWritingLanguage(s.currentProject?.novelConfig?.writingLanguage))
  const currentCreativeStrategy = useProjectStore(s => s.currentProject?.novelConfig?.creativeStrategy)
  const writingLanguage = writingLanguageProp ?? currentWritingLanguage
  const creativeStrategy = writingLanguageProp !== undefined
    ? creativeStrategyProp
    : (creativeStrategyProp ?? currentCreativeStrategy)
  const blueprintBatchSize = resolveBlueprintModelBatchProfile(undefined, {
    operation: 'import-blueprints',
    writingLanguage,
    creativeStrategy,
    modelState: { models, defaultModelId, stageModelIds },
  }).initialBatchSize
  const blueprintCalls = inspectedChapterCount
    ? Math.ceil(inspectedChapterCount / blueprintBatchSize)
    : null
  const noReferenceModules = !hasSelectedReferenceModules(referenceModules)

  return (
    <div className="import-modules-section" data-testid="reference-modules-option">
      <span className="import-section-label">{text('拆解哪些内容', 'What to analyze', '分析する内容')}</span>
      <div className="pi-check-list">
        <div className="pi-check-row">
          <Checkbox
            checked={referenceModules.style}
            onChange={checked => onChangeReferenceModules({ ...referenceModules, style: checked })}
            label={(
              <>
                <span className="pi-check-title">{text('文风与节奏', 'Writing style & rhythm', '文体とリズム')}</span>
                <span className="pi-check-desc">{text('提炼叙事节奏与句式特点，调用 1 次。', 'Captures pacing and sentence craft, 1 call.', '語りのリズムと文体の特徴を抽出します（1回呼び出し）。')}</span>
              </>
            )}
          />
        </div>
        <div className="pi-check-row">
          <Checkbox
            checked={referenceModules.global}
            onChange={checked => onChangeReferenceModules({ ...referenceModules, global: checked })}
            label={(
              <>
                <span className="pi-check-title">{text('宏观结构与设定', 'Macro structure & world study', '全体構成と世界観')}</span>
                <span className="pi-check-desc">{text('整理主线架构与世界观借鉴，调用 1 次。', 'Summarizes story arc and worldbuilding notes, 1 call.', '大枠の構成と世界観の参考資料をまとめます（1回呼び出し）。')}</span>
              </>
            )}
          />
        </div>
        <div className="pi-check-row">
          <Checkbox
            checked={referenceModules.knowledge}
            onChange={checked => onChangeReferenceModules({ ...referenceModules, knowledge: checked })}
            label={(
              <>
                <span className="pi-check-title">{text('设定查阅资料', 'Reference lookup material', '設定の参照資料')}</span>
                <span className="pi-check-desc">{text('建立独立参考资料索引，不混入写稿。', 'Builds an isolated reference index excluded from drafting.', '執筆には混ざらない独立した参考資料の索引を作成します。')}</span>
              </>
            )}
          />
        </div>
        <div className="pi-check-row">
          <Checkbox
            checked={referenceModules.blueprints}
            onChange={checked => onChangeReferenceModules({ ...referenceModules, blueprints: checked })}
            label={(
              <>
                <span className="pi-check-title">{text('逐章细纲样本', 'Chapter outline samples', '章別プロット見本')}</span>
                <span className="pi-check-desc" data-testid="reference-blueprints-calls">
                  {blueprintCalls !== null
                    ? text(`提炼每章情节结构与伏笔，调用 ${blueprintCalls} 次。`, `Extracts chapter plot structure and setups, ${blueprintCalls} ${pluralEn(blueprintCalls, 'call')}.`, `各章の構成と伏線を抽出します（${blueprintCalls}回呼び出し）。`)
                    : text(
                        `提炼每章情节结构与伏笔，每 ${blueprintBatchSize} 章约调用 1 次。`,
                        blueprintBatchSize === 1
                          ? 'Extracts chapter plot structure and setups, ~1 call per chapter.'
                          : `Extracts chapter plot structure and setups, ~1 call per ${blueprintBatchSize} ${pluralEn(blueprintBatchSize, 'chapter')}.`,
                        `各章の構成と伏線を抽出します（${blueprintBatchSize}章ごとに約1回呼び出し）。`,
                      )}
                </span>
              </>
            )}
          />
        </div>
      </div>
      {noReferenceModules ? (
        <p className="import-field-error" role="alert">
          {text('请至少勾选一项要拆解的内容。', 'Select at least one item to analyze.', '分析する項目を1つ以上選んでください。')}
        </p>
      ) : (
        <p className="import-modules-hint" data-testid="reference-isolation-notice">
          {text(
            '拆解结果单独保存，不会改动本书设定、角色或蓝图；完成后可按需复制到本书。',
            'Results stay separate and never overwrite this book’s setup, cast, or blueprints. Copy what you need afterward.',
            '分析結果は別に保存され、作品の設定・人物・ブループリントは変更しません。完了後に必要な箇所だけコピーできます。',
          )}
        </p>
      )}
    </div>
  )
}

export function AuthorModulesRow({
  authorModules,
  onChangeAuthorModules,
}: {
  authorModules: AuthorModuleSelection
  onChangeAuthorModules: (next: AuthorModuleSelection) => void
}) {
  const text = useLocaleStore(s => s.text)
  return (
    <div className="import-modules-section" data-testid="author-inference-option">
      <div className="import-section-head">
        <span className="import-section-label">{text('定稿后顺带补全', 'Also fill after finalizing', '定稿後にあわせて補完')}</span>
        <span className="import-section-hint">{text('只补空白', 'Empty fields only', '未入力のみ')}</span>
      </div>
      <div className="import-modules-author-grid">
        <Checkbox
          checked={authorModules.style}
          onChange={checked => onChangeAuthorModules({ ...authorModules, style: checked })}
          label={text('文风', 'Writing style', '文体')}
        />
        <Checkbox
          checked={authorModules.global}
          onChange={checked => onChangeAuthorModules({ ...authorModules, global: checked })}
          label={text('设定与角色', 'Settings & cast', '作品設定と登場人物')}
        />
        <Checkbox
          checked={authorModules.blueprints}
          onChange={checked => onChangeAuthorModules({ ...authorModules, blueprints: checked })}
          label={text('逐章蓝图', 'Chapter blueprints', '章別ブループリント')}
        />
      </div>
    </div>
  )
}

export function ImportStyleSampleNote({
  costEstimate,
  styleSample,
}: {
  costEstimate: ModularImportCostEstimate | null
  styleSample?: StyleSampleSelectionStats
}) {
  const text = useLocaleStore(s => s.text)
  if (!costEstimate || costEstimate.styleTokens <= 0 || !styleSample) return null
  return (
    <div className="import-sample-note" data-testid="style-sample-report">
      {styleSample.usedShortFallback ? (
        <p>{text(
          `未检测到达到有效长度的正文章节，将退回采用 ${styleSample.selectedCount} 个短样章，调用 1 次模型；也可以重新选择文件。`,
          `No full-length chapters found. Using ${styleSample.selectedCount} short ${pluralEn(styleSample.selectedCount, 'sample')} (1 call); you can also choose different files.`,
          `十分な長さの章が見つかりませんでした。短い${styleSample.selectedCount}章で代用します（1回呼び出し）。別ファイルを選び直すこともできます。`,
        )}</p>
      ) : styleSample.usedHeadingFallback ? (
        <p>{text(
          `未检测到常规正文章节，将退回采用 ${styleSample.selectedCount} 个序章或附加章节作样章，调用 1 次模型；也可以重新选择文件。`,
          `Only front or back matter chapters were found. Using ${styleSample.selectedCount} ${pluralEn(styleSample.selectedCount, 'chapter')} for style sampling (1 call); you can also choose different files.`,
          `通常の本文章が見つかりませんでした。序章・あとがき等の${styleSample.selectedCount}章で代用します（1回呼び出し）。別ファイルを選び直すこともできます。`,
        )}</p>
      ) : (
        <p>{text(
          `已选取 ${styleSample.selectedCount} 个有效样章，调用 1 次模型。`,
          `Selected ${styleSample.selectedCount} qualified ${pluralEn(styleSample.selectedCount, 'sample')}, 1 model call.`,
          `有効なサンプルを${styleSample.selectedCount}章選びました（1回呼び出し）。`,
        )}</p>
      )}
      {!styleSample.usedShortFallback && !styleSample.usedHeadingFallback && styleSample.skippedShortChapters > 0 && (
        <p>{text(
          `另有 ${styleSample.skippedShortChapters} 章因正文过短未采用。`,
          `${styleSample.skippedShortChapters} other ${pluralEn(styleSample.skippedShortChapters, 'chapter')} skipped for being too short.`,
          `ほかに${styleSample.skippedShortChapters}章は本文が短いため除外しました。`,
        )}</p>
      )}
      {!styleSample.usedShortFallback && !styleSample.usedHeadingFallback && styleSample.skippedFrontOrBackMatter > 0 && (
        <p>{text(
          `另有 ${styleSample.skippedFrontOrBackMatter} 章序章或感言类内容已跳过。`,
          `${styleSample.skippedFrontOrBackMatter} front or back matter ${pluralEn(styleSample.skippedFrontOrBackMatter, 'chapter')} skipped.`,
          `ほかに序章・あとがき等${styleSample.skippedFrontOrBackMatter}章を除外しました。`,
        )}</p>
      )}
    </div>
  )
}
