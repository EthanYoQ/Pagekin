import type { LocalizedText } from '../../../i18n/core'
import { useEffect, useRef } from 'react'
import { AlertCircle, RefreshCw, RotateCcw } from 'lucide-react'
import { catalogNote, failureText, reasonOf } from '../../../i18n/app-errors'
import { finalizationStepErrorMessage, getChapterFinalizeScope } from '../../../services/workflows/workflow-utils'
import {
  describeFinalizationRefreshError,
  planFinalizationRetry,
  type RegenerableFinalizationStepKey,
} from '../../../shared/finalization-step-error'
import { postProcessStepName } from '../../../shared/run-step-names'
import type { ErrorDisplayLocale } from '../../../i18n/types'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { Button } from '../../ui/Button'
import { usePostProcessStatus } from '../../ui/use-post-process-status'
import { isChapterFinalizing } from './chapter-lifecycle'
import { usePostProcessRegenerationState, type StepRefreshOverlay } from './use-post-process-regeneration'

function stepDetail(presentation: 'success' | 'pending' | 'failed' | 'retired', error: string | undefined, text: LocalizedText, locale: ErrorDisplayLocale): string {
  if (presentation === 'success') return text('完成', 'Done', '完了')
  if (presentation === 'retired') return text('这一步来自旧版本，现在的定稿流程已不再运行它，无需处理。', 'This step is from an earlier version and is no longer part of finalization. Nothing to do here.', 'このステップは旧バージョンのもので、現在の定稿では実行されません。対応は不要です。')
  if (presentation === 'pending') return text('处理中', 'In progress', '処理中')
  return error ? finalizationStepErrorMessage(locale, error, text) : text('失败', 'Failed', '失敗')
}

function refreshFailureDetail(failureCode: string | null, text: LocalizedText, locale: ErrorDisplayLocale): string {
  if (!failureCode) {
    return text(
      '重新生成未完成，已保留原有结果。',
      'Regeneration did not finish; existing result kept.',
      '再生成を完了できませんでした。元の結果は保持されています。',
    )
  }
  const reason = describeFinalizationRefreshError(failureCode, text)
    ?? failureText(locale, reasonOf(failureCode) ?? { note: catalogNote('error.unregisteredCode') })
  return text(
    `重新生成未完成：${reason} 已保留原有结果。`,
    `Regeneration did not finish: ${reason} Existing result kept.`,
    `再生成を完了できませんでした：${reason} 元の結果は保持されています。`,
  )
}

function isRegenerableStep(key: string): key is RegenerableFinalizationStepKey {
  return key === 'chapter_notes' || key === 'character_cards'
}

export default function PostProcessSteps({
  chapterNumber,
  draftId,
  publication,
  busy,
  onRetryStep,
  onRetryFailed,
  onRetryPublication,
  onRetryRefresh,
  onCancelRefresh,
}: {
  chapterNumber: number
  draftId?: number
  publication: 'pending' | 'published' | undefined
  busy: boolean
  onRetryStep: (stepKey: string) => void
  onRetryFailed: () => void
  onRetryPublication: () => void
  onRetryRefresh?: (stepKey: RegenerableFinalizationStepKey, retryRunId?: string) => void
  onCancelRefresh?: (stepKey: RegenerableFinalizationStepKey) => void
}) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(activeInterfaceLocale)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const finalizing = useWorkflowStore(s => isChapterFinalizing(s.activeRuns, projectPath, chapterNumber))
  const locked = busy || finalizing
  const { status, loading, steps } = usePostProcessStatus(getChapterFinalizeScope(chapterNumber), locked)
  const { overlays } = usePostProcessRegenerationState({ chapterNumber, draftId })
  const section = useRef<HTMLElement>(null)
  const requested = useStageStore(s => s.postProcessRequest?.chapterNumber === chapterNumber)
  const hasRows = publication !== undefined || steps.length > 0

  useEffect(() => {
    if (!requested || loading || !hasRows) return
    useStageStore.setState({ postProcessRequest: null })
    section.current!.scrollIntoView({ block: 'center' })
  }, [requested, loading, hasRows])

  if (loading && !publication) return null

  const plan = planFinalizationRetry(status?.steps ?? {})
  const rows: Array<{
    key: string
    label: string
    presentation: 'success' | 'pending' | 'failed' | 'retired'
    detail: string
    retry: () => void
    retryable: boolean
    retryLabel: string
    refresh?: StepRefreshOverlay & { stepKey: RegenerableFinalizationStepKey }
  }> = [
    ...(publication ? [{
      key: 'publication',
      label: text('正文文件', 'Manuscript file', '本文ファイル'),
      presentation: publication === 'published' ? 'success' as const : 'failed' as const,
      detail: publication === 'published'
        ? text('已写入项目目录', 'Written to the project folder', 'プロジェクトフォルダーに書き込みました。')
        : text('定稿已提交，正文文件还没写入', 'Finalization is committed; the manuscript file is not written yet', '定稿は保存済みですが、本文ファイルはまだ書き込まれていません。'),
      retry: onRetryPublication,
      retryable: true,
      retryLabel: text('重新写入正文', 'Write again', '本文を再度書き込む'),
    }] : []),
    ...steps.map(({ key, step, presentation: shown }) => {
      const presentation = plan.retired.has(key) ? 'retired' as const : shown
      const overlay = presentation === 'success' && isRegenerableStep(key) ? overlays[key] : undefined
      return {
        key,
        label: postProcessStepName(locale, key, step),
        presentation,
        detail: stepDetail(presentation, step.error, text, locale),
        retry: () => onRetryStep(key),
        retryable: plan.rows.has(key),
        retryLabel: text('重试', 'Retry', '再試行'),
        ...(overlay && isRegenerableStep(key) ? { refresh: { ...overlay, stepKey: key } } : {}),
      }
    }),
  ]
  if (!hasRows) return null
  const done = rows.filter(row => row.presentation === 'success').length
  const total = rows.filter(row => row.presentation !== 'retired').length
  const cardRetry = steps.some(row => row.presentation === 'failed' && plan.card.includes(row.key))

  return (
    <section ref={section} className="stage-ch-post" aria-label={text('定稿后处理', 'Post-finalization steps', '定稿後処理')}>
      <div className="stage-ch-post-head">
        <h2 className="stage-ch-post-title">
          {text('定稿后处理', 'After finalization', '定稿後処理')}
          <small>{finalizing && steps.length === 0
            ? text('处理中', 'In progress', '処理中')
            : text(`${done} / ${total} 完成`, `${done} / ${total} done`, `${done} / ${total} 完了`)}</small>
        </h2>
        {cardRetry && (
          <Button variant="secondary" size="sm" disabled={locked} onClick={onRetryFailed}>
            <RefreshCw size={13} aria-hidden />{text('重试失败步骤', 'Retry failed steps', '失敗したステップを再試行')}
          </Button>
        )}
      </div>
      <ol className="stage-ch-post-steps">
        {rows.map(row => (
          <li key={row.key} className="stage-ch-post-step" data-state={row.presentation} data-refresh={row.refresh?.state}>
            <b>{row.label}</b>
            <span className="stage-ch-post-detail">{row.detail}</span>
            {row.presentation === 'failed' && row.retryable && (
              <Button variant="text" size="sm" disabled={locked} onClick={row.retry}>{row.retryLabel}</Button>
            )}
            {row.refresh && (
              <div className="stage-ch-post-refresh" data-refresh-state={row.refresh.state}>
                {row.refresh.state === 'running' ? (
                  <>
                    <RefreshCw size={13} strokeWidth={1.75} className="stage-ch-post-spin" aria-hidden />
                    <span className="stage-ch-post-refresh-text">
                      {row.refresh.cancelling
                        ? text('正在取消重新生成… · 已保留原有结果', 'Cancelling regeneration… · Existing result kept', '再生成をキャンセル中…・元の結果は保持されています')
                        : text('正在重新生成… · 已保留原有结果', 'Regenerating… · Existing result kept', '再生成中…・元の結果は保持されています')}
                    </span>
                    {row.refresh.runId && onCancelRefresh && (
                      <Button
                        variant="text"
                        size="sm"
                        disabled={Boolean(row.refresh.cancelling)}
                        onClick={() => onCancelRefresh(row.refresh!.stepKey)}
                      >
                        {text('取消', 'Cancel', 'キャンセル')}
                      </Button>
                    )}
                  </>
                ) : row.refresh.state === 'cancelled' ? (
                  <>
                    <RotateCcw size={13} strokeWidth={1.75} className="stage-ch-post-refresh-icon" aria-hidden />
                    <span className="stage-ch-post-refresh-text">
                      {text('已取消重新生成 · 已保留原有结果', 'Regeneration cancelled · Existing result kept', '再生成をキャンセルしました・元の結果は保持されています')}
                    </span>
                    {onRetryRefresh && (
                      <Button
                        variant="text"
                        size="sm"
                        disabled={locked}
                        onClick={() => onRetryRefresh(row.refresh!.stepKey, row.refresh!.state === 'cancelled' ? row.refresh!.retryRunId : undefined)}
                      >
                        {text('重试', 'Retry', '再試行')}
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    <AlertCircle size={13} strokeWidth={1.75} className="stage-ch-post-refresh-icon" aria-hidden />
                    <span className="stage-ch-post-refresh-text">
                      {refreshFailureDetail(row.refresh.failureCode, text, locale)}
                    </span>
                    {onRetryRefresh && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={locked}
                        onClick={() => onRetryRefresh(row.refresh!.stepKey, row.refresh!.state === 'failed' ? row.refresh!.retryRunId : undefined)}
                      >
                        <RefreshCw size={12} aria-hidden />{text('重试', 'Retry', '再試行')}
                      </Button>
                    )}
                  </>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  )
}
