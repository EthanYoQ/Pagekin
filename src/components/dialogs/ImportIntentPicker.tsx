import { BookOpen, Check, Clock, Feather, FileText, Zap } from 'lucide-react'
import { IMPORT_RUN_BLUEPRINT_BATCH_SIZE } from '../../shared/import-run'
import { pluralEn } from '../../shared/plural-en'
import type { StyleSampleSelectionStats } from '../../shared/style-sample-selection'
import type { ModularImportCostEstimate } from '../../services/workflows/import-workflow'
import { useLocaleStore } from '../../stores/locale-store'
import { Check as Checkbox } from '../ui/Check'
import { Label } from '../ui/Label'
import {
  hasSelectedReferenceModules,
  type AuthorModuleSelection,
  type ImportIntent,
  type ReferenceModuleSelection,
} from './import-intent-model'

export interface ImportIntentPickerProps {
  intent: ImportIntent
  referenceModules: ReferenceModuleSelection
  authorModules: AuthorModuleSelection
  inspectedChapterCount?: number
  onChangeIntent: (intent: ImportIntent) => void
  onChangeReferenceModules: (next: ReferenceModuleSelection) => void
  onChangeAuthorModules: (next: AuthorModuleSelection) => void
}

export function ImportIntentPicker({
  intent,
  referenceModules,
  authorModules,
  inspectedChapterCount,
  onChangeIntent,
  onChangeReferenceModules,
  onChangeAuthorModules,
}: ImportIntentPickerProps) {
  const text = useLocaleStore(s => s.text)
  const blueprintCalls = inspectedChapterCount
    ? Math.ceil(inspectedChapterCount / IMPORT_RUN_BLUEPRINT_BATCH_SIZE)
    : null
  const noReferenceModules = intent === 'reference-decompose' && !hasSelectedReferenceModules(referenceModules)

  const cards: Array<{
    id: ImportIntent
    testId: string
    icon: typeof Feather
    title: string
    desc: string
  }> = [
    {
      id: 'style-only',
      testId: 'import-intent-style-only',
      icon: Feather,
      title: text('只学文风与写法（推荐）', 'Learn writing style only (Recommended)', '文体と書き方だけ学ぶ（おすすめ）'),
      desc: text(
        '按分位抽取最多 5 个有效样章，仅调用 1 次模型，提取后先预览核对再确认写入本书文风，不写知识库、设定或蓝图。',
        'Samples up to 5 qualified chapters in 1 model call. Preview and confirm before applying to writing style, with zero knowledge-base, setup, or blueprint pollution.',
        '有効な章を最大5章まで分位抽出し1回だけ分析します。適用前にプレビュー確認でき、ナレッジベース・設定・ブループリントを汚しません。',
      ),
    },
    {
      id: 'reference-decompose',
      testId: 'import-purpose-reference',
      icon: BookOpen,
      title: text('拆解参考书供借鉴或查阅', 'Decompose reference book for study', '参考書を分析して参照・研究する'),
      desc: text(
        '按需勾选拆解模块，结果保存在独立档案里，不会自动改写本书设定、角色与蓝图。',
        'Pick only the modules you want. Results stay isolated and never overwrite this book’s setup, cast, or blueprints.',
        '必要な分析項目だけを選択。結果は隔離保存され、作品の設定・人物・ブループリントを上書きしません。',
      ),
    },
    {
      id: 'author-manuscript',
      testId: 'import-purpose-author',
      icon: FileText,
      title: text('导入我自己的原稿继续写', 'Import my manuscript to continue writing', '自分の原稿を取り込んで続きを書く'),
      desc: text(
        '按章号导入为不可变权威定稿，用于连续性与后续写作，不会进入参考语料。',
        'Imports chapters by number as immutable authoritative finalized text for continuity and drafting, separate from reference corpus.',
        '章番号順に変更できない正式な定稿として取り込み、整合性維持と続きの執筆に使います。',
      ),
    },
  ]

  return (
    <div>
      <Label>{text('导入方式', 'Import mode', '取り込み方法')}</Label>
      <div
        className="import-intent-list"
        role="group"
        aria-label={text('导入方式', 'Import mode', '取り込み方法')}
      >
        {cards.map(card => {
          const Icon = card.icon
          const selected = intent === card.id
          return (
            <button
              key={card.id}
              type="button"
              className="import-intent-card"
              aria-pressed={selected}
              data-testid={card.testId}
              onClick={() => onChangeIntent(card.id)}
            >
              <Icon size={16} className="import-intent-icon" aria-hidden />
              <span className="import-intent-body">
                <span className="import-intent-head">
                  <span className="import-intent-title">{card.title}</span>
                </span>
                <span className="import-intent-desc" data-testid={selected ? 'import-purpose-explanation' : undefined}>{card.desc}</span>
              </span>
              {selected && <Check size={15} className="import-intent-check" aria-hidden />}
            </button>
          )
        })}
      </div>

      {intent === 'reference-decompose' && (
        <div className="import-modules-box" data-testid="reference-modules-option">
          <p className="import-modules-title">{text('选择要拆解的内容', 'Choose modules to run', '分析する項目を選択')}</p>
          <div className="import-modules-grid">
            <Checkbox
              checked={referenceModules.style}
              onChange={checked => onChangeReferenceModules({ ...referenceModules, style: checked })}
              label={(
                <span>
                  <span>{text('文风与节奏', 'Writing style & rhythm', '文体とリズム')}</span>
                  <span className="import-module-meta">{text('预计 1 次调用', 'Est. 1 call', '目安 1回')}</span>
                </span>
              )}
            />
            <Checkbox
              checked={referenceModules.knowledge}
              onChange={checked => onChangeReferenceModules({ ...referenceModules, knowledge: checked })}
              label={(
                <span>
                  <span>{text('参考知识与设定查阅', 'Reference knowledge index', '参考資料の検索用索引')}</span>
                  <span className="import-module-meta">{text('独立参考语料，不混入写稿', 'Isolated corpus; excluded from drafting', '執筆には混入しない参考専用')}</span>
                </span>
              )}
            />
            <Checkbox
              checked={referenceModules.global}
              onChange={checked => onChangeReferenceModules({ ...referenceModules, global: checked })}
              label={(
                <span>
                  <span>{text('宏观结构与设定借鉴', 'Macro structure & world study', '全体構成と世界観の分析')}</span>
                  <span className="import-module-meta">{text('预计 1 次调用', 'Est. 1 call', '目安 1回')}</span>
                </span>
              )}
            />
            <Checkbox
              checked={referenceModules.blueprints}
              onChange={checked => onChangeReferenceModules({ ...referenceModules, blueprints: checked })}
              label={(
                <span>
                  <span>{text('逐章细纲样本', 'Chapter outline samples', '章別プロット見本')}</span>
                  <span className="import-module-meta" data-testid="reference-blueprints-calls">
                    {blueprintCalls !== null
                      ? text(`预计 ${blueprintCalls} 次调用`, `Est. ${blueprintCalls} ${pluralEn(blueprintCalls, 'call')}`, `目安 ${blueprintCalls}回`)
                      : text(`每 ${IMPORT_RUN_BLUEPRINT_BATCH_SIZE} 章约 1 次调用`, `~1 call per ${IMPORT_RUN_BLUEPRINT_BATCH_SIZE} ${pluralEn(IMPORT_RUN_BLUEPRINT_BATCH_SIZE, 'chapter')}`, `${IMPORT_RUN_BLUEPRINT_BATCH_SIZE}章ごとに約1回`)}
                  </span>
                </span>
              )}
            />
          </div>
          {noReferenceModules ? (
            <p className="import-modules-hint" data-tone="danger" role="alert">
              {text('请至少勾选一项要拆解的内容。', 'Select at least one module to run.', '分析する項目を1つ以上選んでください。')}
            </p>
          ) : (
            <p className="import-modules-hint" data-testid="reference-isolation-notice">
              {text(
                '拆解结果隔离保存在本次运行档案中，不会写入本书设定、角色或蓝图；完成后可按需复制到本书。',
                'Results stay isolated in this run’s archive and never overwrite this book’s setup, cast, or blueprints. Copy what you need after it finishes.',
                '分析結果はこの実行アーカイブに隔離保存され、作品設定・登場人物・ブループリントには自動反映されません。完了後に必要な項目だけコピーできます。',
              )}
            </p>
          )}
        </div>
      )}

      {intent === 'author-manuscript' && (
        <div className="import-modules-box" data-testid="author-inference-option">
          <p className="import-modules-title">
            {text('导入定稿后同时反推（只补空白，不覆盖已有内容）', 'Also infer after importing finalized chapters (fills empty fields only)', '定稿の取り込み後に未入力の項目を推定（既存内容は上書きしません）')}
          </p>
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
      )}
    </div>
  )
}

const kTokens = (tokens: number) => `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`

export function ImportCostSummary({
  authorNewChapters,
  authorInference,
  authorInferenceLabels,
  costEstimate,
  styleSample,
}: {
  authorNewChapters: number | null
  authorInference: boolean
  authorInferenceLabels: readonly string[]
  costEstimate: ModularImportCostEstimate | null
  styleSample?: StyleSampleSelectionStats
}) {
  const text = useLocaleStore(s => s.text)
  return (
    <>
      {authorNewChapters !== null && (
        <div data-testid="author-import-workload" className="import-estimate-box">
          <div className="import-estimate-head">
            <Zap size={13} className="import-estimate-icon" aria-hidden />
            <span className="import-estimate-title">
              {text('AI 工作量', 'AI workload', 'AIの処理量')}
            </span>
          </div>
          <div className="import-estimate-list">
            <p>{text(
              `新增 ${authorNewChapters} 章通常需 ${authorNewChapters * 2} 次 AI 请求（每章剧情要点、角色状态各一次），重试另计。`,
              `Adding ${authorNewChapters} new ${pluralEn(authorNewChapters, 'chapter')} usually takes ${authorNewChapters * 2} AI requests (plot notes and character state for each). Retries add more.`,
              `${authorNewChapters}章の追加には通常${authorNewChapters * 2}回のAIリクエストが必要です（各章のプロットの要点と人物の状態に各1回）。再試行は別途加算されます。`,
            )}</p>
            {authorInference && (
              <p>{text(
                `已勾选反推：${authorInferenceLabels.join('、')}（只补空白）。`,
                `Inference enabled: ${authorInferenceLabels.join(', ')} (empty fields only).`,
                `推定対象：${authorInferenceLabels.join('・')}（未入力のみ）。`,
              )}</p>
            )}
          </div>
        </div>
      )}

      {costEstimate && (
        <div className="import-estimate-box" data-testid="reference-cost-estimate">
          <div className="import-estimate-head">
            <Zap size={13} className="import-estimate-icon" aria-hidden />
            <span className="import-estimate-title">
              {text('预估 AI 消耗', 'Estimated AI usage', 'AIの推定使用量')}
            </span>
          </div>
          <div className="import-estimate-list">
            {costEstimate.styleTokens > 0 && styleSample && (
              <div data-testid="style-sample-report">
                {styleSample.usedShortFallback ? (
                  <p>{text(
                    `未检测到达到有效长度的正文章节，将退回采用 ${styleSample.selectedCount} 个短样章，预计调用 1 次模型；你也可以重新选择文件。`,
                    `No full-length prose chapters were found. Falling back to ${styleSample.selectedCount} short ${pluralEn(styleSample.selectedCount, 'sample')} (1 model call); you may choose different files.`,
                    `十分な長さの本文章が見つかりませんでした。短い${styleSample.selectedCount}章で代用します（モデル呼び出し1回）。別ファイルを選び直すこともできます。`,
                  )}</p>
                ) : styleSample.usedHeadingFallback ? (
                  <p>{text(
                    `未检测到常规正文章节，将退回采用 ${styleSample.selectedCount} 个序章或附加章节作为样章，预计调用 1 次模型；你也可以重新选择文件。`,
                    `Only front or back matter chapters were found. Falling back to ${styleSample.selectedCount} ${pluralEn(styleSample.selectedCount, 'chapter')} for style sampling (1 model call); you may choose different files.`,
                    `通常の本文章が見つかりませんでした。序章・あとがき等の${styleSample.selectedCount}章をサンプルとして代用します（モデル呼び出し1回）。別ファイルを選び直すこともできます。`,
                  )}</p>
                ) : (
                  <p>{text(
                    `已选取 ${styleSample.selectedCount} 个有效样章，预计调用 1 次模型。`,
                    `Selected ${styleSample.selectedCount} qualified ${pluralEn(styleSample.selectedCount, 'sample')}; estimated 1 model call.`,
                    `有効なサンプルを${styleSample.selectedCount}章選択しました（モデル呼び出し目安1回）。`,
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
                    `${styleSample.skippedFrontOrBackMatter} front/back matter ${pluralEn(styleSample.skippedFrontOrBackMatter, 'chapter')} skipped.`,
                    `ほかに序章・あとがき等${styleSample.skippedFrontOrBackMatter}章を除外しました。`,
                  )}</p>
                )}
              </div>
            )}
            {costEstimate.styleTokens > 0 && (
              <div>{text(`· 文风提取：~${kTokens(costEstimate.styleTokens)}（1 次调用）`, `Style extraction: ~${kTokens(costEstimate.styleTokens)} (1 call)`, `· 文体抽出：約${kTokens(costEstimate.styleTokens)}（1回）`)}</div>
            )}
            {costEstimate.globalTokens > 0 && (
              <div>{text(`· 宏观拆解：~${kTokens(costEstimate.globalTokens)}（1 次调用）`, `Macro analysis: ~${kTokens(costEstimate.globalTokens)} (1 call)`, `· 全体構成の分析：約${kTokens(costEstimate.globalTokens)}（1回）`)}</div>
            )}
            {costEstimate.blueprintTokens > 0 && (
              <div>{text(`· 细纲样本：~${kTokens(costEstimate.blueprintTokens)}（${costEstimate.blueprintCalls} 次调用）`, `Chapter outlines: ~${kTokens(costEstimate.blueprintTokens)} (${costEstimate.blueprintCalls} ${pluralEn(costEstimate.blueprintCalls, 'call')})`, `· 章別プロット見本：約${kTokens(costEstimate.blueprintTokens)}（${costEstimate.blueprintCalls}回）`)}</div>
            )}
            {costEstimate.estimatedCalls > 0 ? (
              <div>{text(
                `· 总计：~${kTokens(costEstimate.estimatedTokens)}（共 ${costEstimate.estimatedCalls} 次模型调用）`,
                `Total: ~${kTokens(costEstimate.estimatedTokens)} (${costEstimate.estimatedCalls} model ${pluralEn(costEstimate.estimatedCalls, 'call')})`,
                `· 合計：約${kTokens(costEstimate.estimatedTokens)}（計${costEstimate.estimatedCalls}回）`,
              )}</div>
            ) : (
              <div>{text(
                '· 参考知识索引：仅建立独立参考知识索引，不调用生成模型。',
                'Reference knowledge index: builds an isolated knowledge index only, with no generation model calls.',
                '· 参考ナレッジ索引：独立した参考索引のみを作成し、生成モデルは呼び出しません。',
              )}</div>
            )}
          </div>
          <div className="import-estimate-foot">
            <Clock size={11} aria-hidden />
            {text(
              `预计耗时 ~${costEstimate.estimatedMinutes} 分钟（因模型速度而异）`,
              `About ${costEstimate.estimatedMinutes} ${pluralEn(costEstimate.estimatedMinutes, 'minute')}, depending on model speed`,
              `所要時間の目安：約${costEstimate.estimatedMinutes}分（モデルの速度によります）`,
            )}
          </div>
        </div>
      )}
    </>
  )
}
