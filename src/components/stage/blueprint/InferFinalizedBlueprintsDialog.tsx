import { RotateCcw, Sparkles, TriangleAlert } from 'lucide-react'
import { useDraftUnits } from '../../../hooks/useDraftUnits'
import { FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE } from '../../../shared/finalized-blueprint-inference'
import { pluralEn } from '../../../shared/plural-en'
import type { InterfaceLocale } from '../../../i18n/types'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'
import type { FinalizedBlueprintInferenceController } from './use-finalized-blueprint-inference'

const MAX_INLINE_CHAPTER_NUMBERS = 12

function formatChapterNumberSummary(
  chapterNumbers: readonly number[],
  locale: InterfaceLocale,
): string {
  const shown = chapterNumbers.slice(0, MAX_INLINE_CHAPTER_NUMBERS)
  const rest = chapterNumbers.length - shown.length
  if (locale === 'en-US') {
    const list = shown.join(', ')
    return rest > 0
      ? `${chapterNumbers.length} ${pluralEn(chapterNumbers.length, 'chapter')}: chapters ${list}, and ${rest} more`
      : `${chapterNumbers.length} ${pluralEn(chapterNumbers.length, 'chapter')}: ${pluralEn(shown.length, 'chapter')} ${list}`
  }
  if (locale === 'ja-JP') {
    const list = shown.join('、')
    return rest > 0
      ? `全${chapterNumbers.length}章：第${list}章ほか${rest}章`
      : `全${chapterNumbers.length}章：第${list}章`
  }
  const list = shown.join('、')
  return rest > 0
    ? `共 ${chapterNumbers.length} 章：第 ${list} 章及另外 ${rest} 章`
    : `共 ${chapterNumbers.length} 章：第 ${list} 章`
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
      description={text(
        '从已定稿全文补齐缺失蓝图，不会覆盖已有蓝图，逐批自动保存。',
        'Fill missing blueprints from the full finalized chapters without overwriting existing ones. Saved batch by batch.',
        '定稿全文から不足分のみを補完します。既存のブループリントは上書きせず、バッチごとに自動保存します。',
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
            {text('开始反推', 'Start inference', '推定を開始')}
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
              '无法读取待反推的定稿章节',
              'Could not load finalized chapters',
              '定稿章を読み込めませんでした',
            )}
            actions={(
              <Button variant="text" size="sm" onClick={() => void inference.reload()}>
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
              '当前没有可反推的定稿章节',
              'No finalized chapters ready to infer',
              '現在推定できる定稿章はありません',
            )}
          >
            {text(
              '缺蓝图的章节正在重开修改，请先定稿再反推。',
              'Chapters without blueprints may currently be reopened for editing. Finalize them first.',
              'ブループリントのない章が再編集中の可能性があります。先に定稿を完了してください。',
            )}
          </Notice>
        ) : (
          <>
            <div className="stage-bp-infer-summary">
              <div className="stage-bp-infer-stat">
                <span className="stage-bp-infer-label">
                  {text('待补章节', 'Missing chapters', '対象となる章')}
                </span>
                <strong className="stage-bp-infer-value">
                  {formatChapterNumberSummary(chapterNumbers, interfaceLocale)}
                </strong>
              </div>
              <div className="stage-bp-infer-stat">
                <span className="stage-bp-infer-label">
                  {text('请求批次', 'Estimated batches', '予定リクエスト数')}
                </span>
                <strong className="stage-bp-infer-value">
                  {text(
                    `预计分 ${batchCount} 批请求`,
                    `Estimated ${batchCount} ${pluralEn(batchCount, 'batch', 'batches')}`,
                    `予定 ${batchCount} 回に分割`,
                  )}
                </strong>
                <span className="stage-bp-infer-sub">
                  {planningModelName
                    ? text(
                        `按「${planningModelName}」上限动态分批，每批最多 ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE} 章`,
                        `Sized to "${planningModelName}", up to ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE} ${pluralEn(FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE, 'chapter')} per batch`,
                        `「${planningModelName}」の上限に合わせて最大${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE}章ずつ分割`,
                      )
                    : text(
                        `按规划模型上限动态分批，每批最多 ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE} 章`,
                        `Sized to the planning model, up to ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE} ${pluralEn(FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE, 'chapter')} per batch`,
                        `計画モデルの上限に合わせて最大${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE}章ずつ分割`,
                      )}
                </span>
              </div>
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
              <Button variant="text" size="sm" onClick={inference.openModelSettings}>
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
              <Button variant="text" size="sm" onClick={inference.openModelSettings}>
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
