import { ChevronRight, RotateCcw, Sparkles, TriangleAlert } from 'lucide-react'
import { useDraftUnits } from '../../../hooks/useDraftUnits'
import { pluralEn } from '../../../shared/plural-en'
import type { InterfaceLocale } from '../../../i18n/types'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'
import type { FinalizedBlueprintInferenceController } from './use-finalized-blueprint-inference'

const MAX_INLINE_CHAPTER_NUMBERS = 12

function formatInferIntroParagraph(
  chapterNumbers: readonly number[],
  locale: InterfaceLocale,
): string {
  const shown = chapterNumbers.slice(0, MAX_INLINE_CHAPTER_NUMBERS)
  const rest = chapterNumbers.length - shown.length
  if (locale === 'en-US') {
    const list = shown.join(', ')
    const range = rest > 0
      ? `chapters ${list}, and ${rest} more`
      : `${pluralEn(shown.length, 'chapter')} ${list}`
    return `Blueprints will be inferred for ${range}. Existing blueprints will not be overwritten.`
  }
  if (locale === 'ja-JP') {
    const list = shown.join('、')
    const range = rest > 0 ? `第${list}章ほか${rest}章` : `第${list}章`
    return `${range}のブループリントを補完します。既存のブループリントは上書きしません。`
  }
  const list = shown.join('、')
  const range = rest > 0 ? `第 ${list} 章及另外 ${rest} 章` : `第 ${list} 章`
  return `将为${range}补写蓝图，已有蓝图不会被覆盖。`
}

export default function InferFinalizedBlueprintsDialog({
  inference,
}: {
  inference: FinalizedBlueprintInferenceController
}) {
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const text = useLocaleStore(state => state.text)
  const draftUnits = useDraftUnits()
  const {
    isOpen,
    loading,
    chapters,
    batchPlan,
    initialBatchSize,
    planningModelId,
    planningModelName,
    loadError,
    launchError,
  } = inference

  const oversizedSet = new Set(batchPlan.oversizedChapters.map(item => item.chapterNumber))
  const firstOversized = batchPlan.oversizedChapters[0]?.chapterNumber ?? null
  const chapterNumbers = chapters.map(item => item.chapterNumber)
  const batchCount = batchPlan.batches.length
  const canStart =
    !loading
    && !loadError
    && chapters.length > 0
    && Boolean(planningModelId)
    && firstOversized === null

  const primaryLabel = chapters.length > 0
    ? text(
        `补写 ${chapters.length} 章蓝图`,
        `Infer ${chapters.length} ${pluralEn(chapters.length, 'blueprint')}`,
        `${chapters.length}章のブループリントを補完`,
      )
    : text('补写蓝图', 'Infer blueprints', 'ブループリントを補完')

  return (
    <InkDialog
      open={isOpen}
      onOpenChange={nextOpen => {
        if (!nextOpen) inference.close()
      }}
      title={text(
        '为缺蓝图的定稿章反推蓝图',
        'Infer blueprints for finalized chapters',
        '定稿章の不足ブループリントを推定',
      )}
      footer={(
        <>
          <Button variant="secondary" onClick={inference.close}>
            {text('取消', 'Cancel', 'キャンセル')}
          </Button>
          <Button
            variant="primary"
            disabled={!canStart}
            onClick={inference.start}
          >
            <Sparkles size={15} aria-hidden />
            {primaryLabel}
          </Button>
        </>
      )}
    >
      <div className="stage-bp-dialog-body">
        {loading ? (
          <p className="stage-bp-dialog-hint" role="status">
            {text(
              '正在读取缺蓝图的已定稿章节…',
              'Loading finalized chapters without blueprints…',
              'ブループリントのない定稿章を読み込み中…',
            )}
          </p>
        ) : loadError ? (
          <Notice
            tone="danger"
            title={text(
              '无法读取待补写的定稿章节',
              'Could not load finalized chapters',
              '定稿章を読み込めませんでした',
            )}
            actions={(
              <Button variant="secondary" size="sm" onClick={() => void inference.reload()}>
                <RotateCcw size={13} aria-hidden />
                {text('重试', 'Retry', '再試行')}
              </Button>
            )}
          >
            {loadError}
          </Notice>
        ) : chapters.length === 0 ? (
          <Notice
            tone="info"
            title={text(
              '当前没有可补写的定稿章节',
              'No finalized chapters ready to infer',
              '現在補完できる定稿章はありません',
            )}
          >
            {text(
              '缺蓝图的章节正在重开修改，请先定稿再补写。',
              'Chapters without blueprints may currently be reopened for editing. Finalize them first.',
              'ブループリントのない章が再編集中の可能性があります。先に定稿を完了してください。',
            )}
          </Notice>
        ) : (
          <>
            <p className="stage-bp-infer-intro">
              {formatInferIntroParagraph(chapterNumbers, interfaceLocale)}
            </p>
            <div className="stage-bp-infer-batch">
              <p className="stage-bp-infer-batch-note">
                {text(
                  `分 ${batchCount} 次完成，每次自动保存。`,
                  `Completed in ${batchCount} ${pluralEn(batchCount, 'pass', 'passes')}, saved automatically after each.`,
                  `${batchCount}回に分けて完了し、毎回自動保存します。`,
                )}
              </p>
              <details className="stage-write-more">
                <summary>
                  <ChevronRight size={14} aria-hidden />
                  {text('为什么要分批', 'Why multiple passes?', '分割して実行する理由')}
                </summary>
                <p className="stage-bp-infer-batch-detail">
                  {planningModelName
                    ? initialBatchSize === 1
                      ? text(
                          `按「${planningModelName}」上下文与输出上限自动分组，每次处理 1 章，避免内容过长影响准确度。`,
                          `Grouped to fit “${planningModelName}” context and output limits, 1 chapter per pass to keep accuracy steady.`,
                          `「${planningModelName}」の上限に合わせて1章ずつ処理し、精度を保ちます。`,
                        )
                      : text(
                          `按「${planningModelName}」上下文与输出上限自动分组，每次最多处理 ${initialBatchSize} 章，避免内容过长影响准确度。`,
                          `Grouped to fit “${planningModelName}” context and output limits, up to ${initialBatchSize} ${pluralEn(initialBatchSize, 'chapter')} per pass to keep accuracy steady.`,
                          `「${planningModelName}」の上限に合わせて最大${initialBatchSize}章ずつ処理し、精度を保ちます。`,
                        )
                    : initialBatchSize === 1
                      ? text(
                          '按当前规划模型的上下文与输出上限自动分组，每次处理 1 章，避免内容过长影响准确度。',
                          'Grouped to fit the planning model’s context and output limits, 1 chapter per pass to keep accuracy steady.',
                          '計画モデルの上限に合わせて1章ずつ処理し、精度を保ちます。',
                        )
                      : text(
                          `按当前规划模型的上下文与输出上限自动分组，每次最多处理 ${initialBatchSize} 章，避免内容过长影响准确度。`,
                          `Grouped to fit the planning model’s context and output limits, up to ${initialBatchSize} ${pluralEn(initialBatchSize, 'chapter')} per pass to keep accuracy steady.`,
                          `計画モデルの上限に合わせて最大${initialBatchSize}章ずつ処理し、精度を保ちます。`,
                        )}
                </p>
              </details>
            </div>

            <ul
              className="stage-bp-infer-list"
              aria-label={text(
                '缺蓝图的已定稿章节列表',
                'Finalized chapters missing blueprints',
                'ブループリントのない定稿章の一覧',
              )}
            >
              {chapters.map(chapter => {
                const oversized = oversizedSet.has(chapter.chapterNumber)
                const titleText = chapter.title.trim() || text('未命名章节', 'Untitled chapter', '無題の章')
                return (
                  <li key={chapter.draftId} className="stage-bp-infer-row">
                    <span className="stage-bp-infer-no">{chapter.chapterNumber}</span>
                    <span className="stage-bp-infer-title">{titleText}</span>
                    <span className="stage-bp-infer-meta">
                      {draftUnits.amount(chapter.wordCount)}
                    </span>
                    {oversized && (
                      <span className="stage-bp-infer-flag">
                        <TriangleAlert
                          size={13}
                          strokeWidth={1.75}
                          className="stage-bp-infer-flag-icon"
                          aria-hidden
                        />
                        {text('超上限', 'Too long', '上限超過')}
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}

        {!planningModelId && (
          <Notice
            tone="warn"
            title={text(
              '没有可用的规划模型',
              'No planning model is available',
              '使える計画モデルがありません',
            )}
            actions={(
              <Button variant="secondary" size="sm" onClick={inference.openModelSettings}>
                {text('去设置', 'Open Settings', '設定を開く')}
              </Button>
            )}
          >
            {text(
              '请到「设置 → AI 模型」添加或指定规划模型。',
              'Add or assign a planning model in Settings > AI models first.',
              '先に「設定 → AIモデル」でモデルを追加または指定してください。',
            )}
          </Notice>
        )}

        {planningModelId && firstOversized !== null && (
          <Notice
            tone="warn"
            title={text(
              `第 ${firstOversized} 章超出当前模型上限`,
              `Chapter ${firstOversized} exceeds the current model limit`,
              `第${firstOversized}章が現在のモデルの上限を超えています`,
            )}
            actions={(
              <Button variant="secondary" size="sm" onClick={inference.openModelSettings}>
                {text('去设置', 'Open Settings', '設定を開く')}
              </Button>
            )}
          >
            {text(
              '请到「设置 → AI 模型」切换上限更大的规划模型。',
              'Switch to a longer-context planning model in Settings > AI models.',
              '「設定 → AIモデル」で上限の大きい計画モデルに切り替えてください。',
            )}
          </Notice>
        )}

        {launchError && (
          <p className="stage-dialog-error stage-bp-prewrap" role="alert">
            {launchError}
          </p>
        )}
      </div>
    </InkDialog>
  )
}
