import { Sparkles } from 'lucide-react'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  finalizedBlueprintInferenceBatches,
  type FinalizedChapterWithoutBlueprint,
} from '../../../services/finalized-blueprint-inference'
import { pluralEn } from '../../../shared/plural-en'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'

interface InferFinalizedBlueprintsDialogProps {
  isOpen: boolean
  onClose: () => void
  chapters: readonly FinalizedChapterWithoutBlueprint[]
  loading: boolean
  error: string | null
  launching: boolean
  launchError: string | null
  onConfirm: (chapters: readonly FinalizedChapterWithoutBlueprint[]) => void | Promise<void>
  onRetry: () => void | Promise<unknown>
}

export default function InferFinalizedBlueprintsDialog(props: InferFinalizedBlueprintsDialogProps) {
  const text = useLocaleStore(state => state.text)
  const { chapters, loading, error, launching } = props
  const count = chapters.length
  const estimatedCalls = finalizedBlueprintInferenceBatches(chapters).length

  return (
    <InkDialog
      open={props.isOpen}
      onOpenChange={open => { if (!open) props.onClose() }}
      title={text(
        '为缺蓝图的定稿章反推蓝图',
        'Infer blueprints for finalized chapters without one',
        'ブループリントのない定稿章のブループリントを推定',
      )}
      description={text(
        '只给已经定稿、目前还没有蓝图的章反推蓝图。已有蓝图、草稿和正文不会改动。',
        'Infer blueprints only for finalized chapters that do not have one yet. Existing blueprints, drafts, and manuscript text are not changed.',
        'ブループリントがまだない定稿章だけを対象に、本文からブループリントを推定します。既存のブループリント、草稿、本文は変更されません。',
      )}
      footer={(
        <>
          {count > 0 && !loading && !error && (
            <span className="stage-bp-dialog-note">{text(
              `共 ${count} 章 · 预计 ${estimatedCalls} 次模型调用`,
              `${count} ${pluralEn(count, 'chapter')} · about ${estimatedCalls} model ${pluralEn(estimatedCalls, 'call')}`,
              `${count}章 · モデル呼び出しは約${estimatedCalls}回`,
            )}</span>
          )}
          <Button variant="secondary" onClick={props.onClose}>
            {text('取消', 'Cancel', 'キャンセル')}
          </Button>
          <Button
            variant="primary"
            disabled={launching || loading || Boolean(error) || count === 0}
            aria-busy={launching || undefined}
            onClick={() => void props.onConfirm(chapters)}
          >
            <Sparkles size={15} aria-hidden />
            {launching
              ? text('启动中…', 'Starting…', '起動中…')
              : text('开始反推', 'Start inference', '推定を開始')}
          </Button>
        </>
      )}
    >
      <div className="stage-bp-dialog-body">
        {loading && (
          <p className="stage-bp-dialog-hint">{text('正在核对定稿章节…', 'Checking finalized chapters…', '定稿章を確認しています…')}</p>
        )}
        {error && (
          <Notice
            tone="warn"
            title={text('读不到定稿章列表', 'Could not read the finalized chapters', '定稿章の一覧を読み込めません')}
            actions={!loading
              ? <Button variant="secondary" size="sm" onClick={() => void props.onRetry()}>{text('重试', 'Retry', '再試行')}</Button>
              : undefined}
          >
            {error}
          </Notice>
        )}
        {!loading && !error && count === 0 && (
          <p className="stage-bp-dialog-hint">{text(
            '没有缺蓝图的定稿章了。',
            'No finalized chapters are missing a blueprint.',
            'ブループリントのない定稿章はありません。',
          )}</p>
        )}
        {!loading && !error && count > 0 && (
          <>
            <ul className="stage-bp-infer-list" aria-label={text('将反推的章节', 'Chapters to infer', '推定する章')}>
              {chapters.map(chapter => (
                <li key={chapter.chapterNumber} className="stage-bp-infer-row">
                  <span className="stage-bp-infer-number">
                    {text(`第 ${chapter.chapterNumber} 章`, `Chapter ${chapter.chapterNumber}`, `第${chapter.chapterNumber}章`)}
                  </span>
                  {chapter.title && <span className="stage-bp-infer-title">{chapter.title}</span>}
                </li>
              ))}
            </ul>
            <p className="stage-bp-dialog-hint">{text(
              `将全部 ${count} 章分批反推，每批最多 ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE} 章；每批保存一次，中途失败或停止时已保存的保留，再点一次只补剩下的。`,
              `All ${count} ${pluralEn(count, 'chapter')} will be inferred in batches of up to ${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE}. Each batch is saved as it finishes; if it fails or stops, saved batches are kept and clicking again fills only the rest.`,
              `全${count}章を最大${FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE}章ずつに分けて推定します。各バッチは完了ごとに保存され、途中で失敗・停止しても保存済みは残り、もう一度選ぶと残りだけを補います。`,
            )}</p>
          </>
        )}
        {props.launchError && <p className="stage-dialog-error" role="alert">{props.launchError}</p>}
      </div>
    </InkDialog>
  )
}
