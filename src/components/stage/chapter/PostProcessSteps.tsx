import type { LocalizedText } from '../../../i18n/core'
import { useEffect, useRef, useState } from 'react'
import type { MissingFinalChapter } from '../../../shared/ipc-channels'
import { ipc } from '../../../services/ipc-client'
import { globalEventBus } from '../../../shared/event-bus'
import { sameProjectSessionContext } from '../../../shared/project-session-context'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'
import { ChevronRight, RefreshCw } from 'lucide-react'
import type { FinalizedCharacterRepairRecord } from '../../../shared/finalization-character-repair'
import type { FinalizationGenerationRecovery } from '../../../shared/finalization-generation'
import { pluralEn } from '../../../shared/plural-en'
import { catalogNote, failureText, reasonOf } from '../../../i18n/app-errors'
import { finalizationStepErrorMessage, getChapterFinalizeScope } from '../../../services/workflows/workflow-utils'
import { whitelistedCharacterValidationCode } from '../../../services/workflows/character-repair-diagnostics'
import {
  describeFinalizationRefreshError,
  isRegenerableFinalizationStep,
  planFinalizationRetry,
  type RegenerableFinalizationStepKey,
} from '../../../shared/finalization-step-error'
import { postProcessStepName } from '../../../shared/run-step-names'
import type { ErrorDisplayLocale } from '../../../i18n/types'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { Button } from '../../ui/Button'
import { usePostProcessStatus, type PostProcessStatusSnapshot } from '../../ui/use-post-process-status'
import { RepairDiagnosticsDetails } from '../run/CharacterRepairCard'
import { hasRunningProjectWorkflow, repairKindLabel, useCharacterRepairs } from '../run/use-character-repairs'
import { isChapterFinalizing } from './chapter-lifecycle'
import { usePostProcessRegenerationState, type StepRefreshOverlay } from './use-post-process-regeneration'

function repairStepDetail(repair: FinalizedCharacterRepairRecord, repairing: boolean, text: LocalizedText): string {
  if (repairing) return text('补修中…', 'Repairing…', '補修中…')
  if (repair.kind === 'partial') {
    const count = repair.failedItems.length
    return text(
      `部分完成 · 有待修项（${count} 项）`,
      `Partially complete · ${count} ${pluralEn(count, 'item')} ${pluralEn(count, 'needs', 'need')} repair`,
      `一部完了・要補修（${count}件）`,
    )
  }
  return repairKindLabel(repair.kind, text)
}

function stepDetail(presentation: 'success' | 'pending' | 'failed' | 'retired', error: string | undefined, text: LocalizedText, locale: ErrorDisplayLocale): string {
  if (presentation === 'success') return text('完成', 'Done', '完了')
  if (presentation === 'retired') return text('这一步来自旧版本，现在的定稿流程已不再运行它，无需处理。', 'This step is from an earlier version and is no longer part of finalization. Nothing to do here.', 'このステップは旧バージョンのもので、現在の定稿では実行されません。対応は不要です。')
  if (presentation === 'pending') return text('处理中', 'In progress', '処理中')
  return error ? finalizationStepErrorMessage(locale, error, text) : text('失败', 'Failed', '失敗')
}

function refreshFailureReason(failureCode: string | null, text: LocalizedText, locale: ErrorDisplayLocale): string {
  if (!failureCode) {
    return text(
      '重新生成未完成，请稍后重试或检查模型设置。',
      'Regeneration did not finish. Try again later or check model settings.',
      '再生成を完了できませんでした。しばらくしてから再試行するか、モデル設定を確認してください。',
    )
  }
  return describeFinalizationRefreshError(failureCode, text)
    ?? failureText(locale, reasonOf(failureCode) ?? { note: catalogNote('error.unregisteredCode') })
}

type CopyIssue = MissingFinalChapter['status'] | 'unavailable' | 'checking'

function copyIssueDetail(issue: CopyIssue, text: LocalizedText) {
  if (issue === 'checking') return text('正在检查定稿检索状态…', 'Checking search for this chapter…', '定稿済みの章の検索状態を確認中…')
  if (issue === 'unavailable') return text('暂时无法确认定稿检索状态。请到知识库重新检查。', 'Could not check search for this chapter. Check again in the knowledge base.', '定稿済みの章の検索状態を確認できませんでした。ナレッジベースで再確認してください。')
  return issue === 'recoverable'
    ? text('已导入过，当前缺少副本。请到知识库恢复检索。', 'Previously imported. The copy is missing. Restore search in the knowledge base.', '取り込み済みですが、コピーがありません。ナレッジベースで検索を復元してください。')
    : text('已导入过，当前无法自动恢复检索。请到知识库查看原因。', 'Previously imported. Search cannot be restored automatically. See the knowledge base for details.', '取り込み済みですが、検索を自動復元できません。ナレッジベースで詳細を確認してください。')
}

function useMissingFinalCopy(chapterNumber: number, draftId: number | undefined, imported: boolean) {
  const project = useProjectStore(s => s.currentProject)
  const [check, setCheck] = useState<{ key: string; status?: CopyIssue }>()
  const key = `${project?.sessionLease}:${chapterNumber}:${draftId}`
  useEffect(() => {
    const session = captureProjectSession(project)
    if (!session || !imported || !draftId) return
    let latest = 0
    const load = async () => {
      const read = ++latest
      const chapters = await ipc.invokeWithProjectSession(session, 'kb:missing-final-chapters', session.projectPath, draftId).catch(() => null)
      if (latest !== read || !isProjectSessionCurrent(session)) return
      if (!Array.isArray(chapters)) {
        setCheck(previous => previous?.key === key && previous.status ? previous : { key, status: 'unavailable' })
        return
      }
      const item = chapters.find(chapter => chapter.chapterNumber === chapterNumber && chapter.draftId === draftId)
      setCheck({ key, status: item?.status })
    }
    void load()
    const off = globalEventBus.on('REFRESH_RESOURCE', event => {
      if (event.resources.includes('all') && sameProjectSessionContext(session, event.projectSession)) void load()
    })
    return () => { latest += 1; off() }
  }, [project, imported, chapterNumber, draftId, key])
  if (!imported || !draftId || !project) return
  return check?.key === key ? check.status : 'checking'
}

function isConfirmedNoCardsBaseline(repair: FinalizedCharacterRepairRecord | undefined, cardsRecovery: FinalizationGenerationRecovery | null | undefined, hasCardsBaseline: boolean): boolean {
  if (hasCardsBaseline) return false
  if (repair) return true
  if (!cardsRecovery || cardsRecovery.effect || String(cardsRecovery.view.status) === 'sealed') return false
  if (cardsRecovery.context.refreshMode !== true) return true
  const { identity, slot } = cardsRecovery.context
  if (identity?.identityStatus !== 'bound' || !Array.isArray(identity.characters)) return false
  return !identity.characters.some(c => c.fields.some(f => f.provenance.kind === 'derived' && f.provenance.source?.finalizationId === slot.source.finalizationId))
}

export default function PostProcessSteps({
  chapterNumber,
  draftId,
  publication,
  busy,
  postProcessStatus,
  overlays: preloadedOverlays,
  cardsRecovery: preloadedCardsRecovery,
  hasCardsBaseline: preloadedCardsBaseline,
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
  postProcessStatus?: PostProcessStatusSnapshot
  overlays?: Partial<Record<RegenerableFinalizationStepKey, StepRefreshOverlay>>
  cardsRecovery?: FinalizationGenerationRecovery | null
  hasCardsBaseline?: boolean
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
  const workflowBusy = useWorkflowStore(s => hasRunningProjectWorkflow(s.activeRuns, projectPath))
  const locked = busy || finalizing
  const fallbackPostStatus = usePostProcessStatus(
    getChapterFinalizeScope(chapterNumber),
    locked,
    postProcessStatus === undefined,
  )
  const { status, loading, refreshing, steps } = postProcessStatus ?? fallbackPostStatus
  const missingCopy = useMissingFinalCopy(chapterNumber, draftId, !finalizing && Boolean(status?.steps.kb_import?.ok))
  const fallbackRegen = usePostProcessRegenerationState({
    chapterNumber,
    draftId: preloadedOverlays === undefined && preloadedCardsRecovery === undefined ? draftId : undefined,
  })
  const overlays = preloadedOverlays ?? fallbackRegen.overlays
  const resolvedCardsRecovery = preloadedCardsRecovery !== undefined ? preloadedCardsRecovery : fallbackRegen.recoveries.character_cards
  const hasCardsBaseline = preloadedCardsBaseline ?? Boolean(resolvedCardsRecovery?.effect)
  const repairs = useCharacterRepairs()
  const chapterRepair = repairs.records.find(
    item => item.chapterNumber === chapterNumber && (draftId === undefined || item.draftId === draftId),
  )
  const confirmedNoCardsBaseline = isConfirmedNoCardsBaseline(chapterRepair, resolvedCardsRecovery, hasCardsBaseline)
  const repairingThisChapter = chapterRepair !== undefined && repairs.activeFinalizationId === chapterRepair.finalizationId
  const repairBusy = repairs.batchRunning || repairs.batchHandling || repairs.activeFinalizationId !== null || repairs.handlingFinalizationId !== null
  const section = useRef<HTMLElement>(null)
  const requested = useStageStore(s => s.postProcessRequest?.chapterNumber === chapterNumber)
  const hasRows = publication !== undefined || steps.length > 0 || chapterRepair !== undefined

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
    presentation: 'success' | 'pending' | 'failed' | 'retired' | 'warn'
    detail: string
    retry: () => void
    retryable: boolean
    retryLabel: string
    refresh?: StepRefreshOverlay & { stepKey: RegenerableFinalizationStepKey }
    repair?: FinalizedCharacterRepairRecord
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
      const missing = key === 'kb_import' && !plan.retired.has(key) && missingCopy
      const repair = key === 'character_cards' ? chapterRepair : undefined
      const presentation: 'success' | 'pending' | 'failed' | 'retired' | 'warn' = missing === 'checking'
        ? 'pending'
        : missing
          ? 'failed'
          : plan.retired.has(key)
            ? 'retired'
            : repair
              ? 'warn'
              : shown
      const overlay = isRegenerableFinalizationStep(key) ? overlays[key] : undefined
      return {
        key,
        label: postProcessStepName(locale, key, step),
        presentation,
        detail: missing
          ? copyIssueDetail(missing, text)
          : repair
            ? repairStepDetail(repair, repairingThisChapter, text)
            : key === 'kb_import' && presentation === 'success'
              ? text('定稿时已导入', 'Imported at finalization', '定稿時に取り込み済み')
              : stepDetail(presentation === 'warn' ? 'failed' : presentation, step.error, text, locale),
        retry: () => onRetryStep(key),
        retryable: !missing && !repair && plan.rows.has(key),
        retryLabel: text('重试', 'Retry', '再試行'),
        ...(overlay && isRegenerableFinalizationStep(key) ? { refresh: { ...overlay, stepKey: key } } : {}),
        ...(repair ? { repair } : {}),
      }
    }),
    ...(chapterRepair && !steps.some(entry => entry.key === 'character_cards') ? [{
      key: 'character_cards',
      label: postProcessStepName(locale, 'character_cards', { storedLabel: '' }),
      presentation: 'warn' as const,
      detail: repairStepDetail(chapterRepair, repairingThisChapter, text),
      retry: () => void repairs.repairOne(chapterRepair),
      retryable: false,
      retryLabel: text('补修此章', 'Repair chapter', 'この章を補修'),
      repair: chapterRepair,
    }] : []),
  ]
  if (!hasRows) return null
  const done = rows.filter(row => row.presentation === 'success' && !(row.key === 'character_cards' && confirmedNoCardsBaseline && row.refresh?.state === 'failed')).length
  const total = rows.filter(row => row.presentation !== 'retired').length
  const cardRetry = steps.some(row => row.presentation === 'failed' && !(row.key === 'character_cards' && chapterRepair) && plan.card.includes(row.key))
  const checkingStatus = loading || refreshing || missingCopy === 'checking'
  const summary = finalizing && steps.length === 0
    ? text('处理中', 'In progress', '処理中')
    : loading && !finalizing
      ? text('正在读取…', 'Loading…', '読み込み中…')
      : text(`${done} / ${total} 完成`, `${done} / ${total} done`, `${done} / ${total} 完了`)

  return (
    <section
      ref={section}
      className="stage-ch-post"
      aria-label={text('定稿后处理', 'Post-finalization steps', '定稿後処理')}
      aria-busy={checkingStatus || undefined}
    >
      <div className="stage-ch-post-head">
        <h2 className="stage-ch-post-title">
          {text('定稿后处理', 'After finalization', '定稿後処理')}
          <small>{summary}</small>
        </h2>
        {cardRetry && (
          <Button variant="secondary" size="sm" disabled={locked} onClick={onRetryFailed}>
            <RefreshCw size={13} aria-hidden />{text('重试失败步骤', 'Retry failed steps', '失敗したステップを再試行')}
          </Button>
        )}
      </div>
      <ol className="stage-ch-post-steps">
        {rows.map(row => {
          const repair = row.repair
          const rawRefresh = row.refresh
          const noBaselineRow = row.key === 'character_cards' && confirmedNoCardsBaseline
          const redundantValidationRefresh = Boolean(repair && !hasCardsBaseline && rawRefresh?.state === 'failed' && whitelistedCharacterValidationCode(rawRefresh.failureCode))
          const refresh = redundantValidationRefresh ? undefined : rawRefresh
          const rowDetail = refresh?.state === 'running'
            ? (refresh.cancelling
              ? text('正在取消…', 'Cancelling…', 'キャンセル中…')
              : text('重新生成中…', 'Regenerating…', '再生成中…'))
            : refresh?.state === 'failed'
              ? (noBaselineRow
                ? text('未生成角色状态，请检查模型设置或重试', 'Character states were not generated; check model settings or retry', '人物状態を生成できませんでした。モデル設定を確認するか再試行してください')
                : text('重新生成失败，原结果已保留', 'Regeneration failed; existing result kept', '再生成に失敗しました。元の結果は保持されています'))
              : refresh?.state === 'cancelled'
                ? (noBaselineRow
                  ? text('已取消生成角色状态', 'Character state generation cancelled', '人物状態の生成をキャンセルしました')
                  : text('已取消重新生成，原结果已保留', 'Regeneration cancelled; existing result kept', '再生成をキャンセルしました。元の結果は保持されています'))
                : row.detail
          return (
            <li key={row.key} className="stage-ch-post-step" data-state={row.presentation} data-refresh={refresh?.state}>
              {refresh?.state === 'running' || (repair && repairingThisChapter)
                ? <RefreshCw size={13} strokeWidth={1.75} className="stage-ch-post-spin" aria-hidden />
                : <span className="stage-ch-post-dot" aria-hidden />}
              <b>{row.label}</b>
              <span className="stage-ch-post-detail">{rowDetail}</span>
              {refresh?.state === 'running' ? (
                refresh.runId && onCancelRefresh ? (
                  <Button
                    variant="text"
                    size="sm"
                    disabled={Boolean(refresh.cancelling)}
                    onClick={() => onCancelRefresh(refresh.stepKey)}
                  >
                    {text('取消', 'Cancel', 'キャンセル')}
                  </Button>
                ) : null
              ) : repair ? (
                <Button
                  variant="text"
                  size="sm"
                  disabled={locked || repairBusy || workflowBusy}
                  title={workflowBusy ? text('当前有正在进行的任务，完成后即可补修', 'Another task is running; repair is available once it finishes.', '実行中のタスクがあります。完了後に補修できます') : undefined}
                  aria-busy={repairingThisChapter || undefined}
                  onClick={() => void repairs.repairOne(repair)}
                >
                  {repairingThisChapter ? text('补修中…', 'Repairing…', '補修中…') : text('补修此章', 'Repair chapter', 'この章を補修')}
                </Button>
              ) : refresh ? (
                onRetryRefresh ? (
                  <Button
                    variant="text"
                    size="sm"
                    disabled={locked}
                    onClick={() => onRetryRefresh(refresh.stepKey, refresh.retryRunId)}
                  >
                    {text('重试', 'Retry', '再試行')}
                  </Button>
                ) : null
              ) : row.presentation === 'failed' && row.retryable ? (
                <Button variant="text" size="sm" disabled={locked} onClick={row.retry}>{row.retryLabel}</Button>
              ) : null}
              {repair && (
                <RepairDiagnosticsDetails
                  record={repair}
                  className="stage-ch-post-reason"
                  bodyClassName="stage-ch-post-reason-body"
                  showSummary
                  extraAction={(
                    <Button variant="text" size="sm" onClick={() => navigate({ kind: 'run', facet: 'output' })}>
                      {text('前往待修清单', 'Open repair list', '補修一覧を開く')}
                    </Button>
                  )}
                />
              )}
              {refresh?.state === 'failed' && (
                <details className="stage-ch-post-reason">
                  <summary className="pi-focusable">
                    <ChevronRight size={13} aria-hidden />
                    <span>{text('查看原因', 'View reason', '理由を見る')}</span>
                  </summary>
                  <div className="stage-ch-post-reason-body">
                    <p>{refreshFailureReason(refresh.failureCode, text, locale)}</p>
                    <Button variant="text" size="sm" onClick={() => navigate({ kind: 'settings', section: 'llm' })}>
                      {text('去设置', 'Open Settings', '設定を開く')}
                    </Button>
                  </div>
                </details>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
}
