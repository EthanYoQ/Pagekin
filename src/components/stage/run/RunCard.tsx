import type { LocalizedText } from '../../../i18n/core'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, CircleCheck, CircleDashed, CircleMinus, CircleX, Pause, Play, TriangleAlert } from 'lucide-react'
import { finalizationGap, finalizationGapAction, finalizationGapLabel, finalizationGapTitle, stoppedBatchGap, type FinalizationGap } from '../../../shared/finalization-gap'
import { failureText } from '../../../i18n/app-errors'
import type { ConfirmationPauseDetail } from '../../../services/workflows/workflow-confirmation-pause'
import { formatPromptBudgetFailure, PROMPT_BUDGET_FAILURE_CODE } from '../../../services/generation/prompt-budget-failure'
import { copyLocale, errorLocaleForRun, localize } from '../../../i18n/core'
import { pluralEn } from '../../../shared/plural-en'
import { knowledgeUseText, type UsedMaterial } from '../../../shared/knowledge-use'
import { runStepName } from '../../../shared/run-step-names'
import { useLLMStore } from '../../../stores/llm-store'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowReasoningStore } from '../../../stores/workflow-reasoning-store'
import { useWorkflowStore, type WorkflowRun, type WorkflowStep } from '../../../stores/workflow-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { runProgress, stepWait, type StepWait } from '../../../stores/navigation/stage-progress'
import { CharacterProposalSelectionPanel } from '../../characters/CharacterProposalSelectionPanel'
import { pendingMaterialGroups } from '../../../services/character-proposal-choices'
import { materialCharacterGroups, materialGroupsComplete } from '../../../shared/material-character-groups'
import { finalizationGapReasons } from '../../run/finalization-gap-reasons'
import { isCurrentSessionRun, openArchitectureFor, openNovelConfigurationFor, runFailure, useResumePlotOutline } from '../../run/run-failure'
import { ACTIVE_RUN_STATUSES, splitThinking } from '../../run/run-output'
import { useNow } from '../../run/use-now'
import { useReviewWaitLines, type WaitLine } from '../../run/use-review-wait'
import { useWorkflowConfirmation, type WorkflowConfirmation } from '../../run/use-workflow-confirmation'
import { Button } from '../../ui/Button'
import MarkdownContent from '../../ui/MarkdownContent'
import { Notice } from '../../ui/Notice'
import { ProgressRing } from '../ProgressRing'
import { ImportSuggestions } from './ImportSuggestions'
import { clockTime, durationText, stepDuration } from './run-format'
import { useResumeImportRun } from './use-resume-import-run'

const STATUS_TEXT: Record<WorkflowRun['status'], [string, string, string]> = {
  idle: ['未开始', 'Not started', '未着手'],
  running: ['运行中', 'Running', '実行中'],
  waiting: ['等你确认', 'Needs you', '確認待ち'],
  paused: ['已暂停', 'Paused', '一時停止中'],
  cancelling: ['正在取消，等当前操作退出', 'Cancelling; waiting for the current operation', 'キャンセル中、現在の操作の終了待ち'],
  completed: ['已完成', 'Complete', '完了'],
  failed: ['失败', 'Failed', '失敗'],
  cancelled: ['已取消', 'Cancelled', 'キャンセル済み'],
  awaiting_confirmation: ['待确认', 'Needs confirmation', '確認待ち'],
}

function runMeta(run: WorkflowRun, model: string | undefined, text: LocalizedText, locale: Parameters<typeof clockTime>[1]): string {
  const started = text(`${clockTime(run.createdAt, locale)} 开始`, `Started ${clockTime(run.createdAt, locale)}`, `${clockTime(run.createdAt, locale)}開始`)
  const percent = `${Math.round(runProgress(run) * 100)}%`
  const gap = finalizationGap(run)
  const pausePending = run.type === 'novel_import'
    ? text('当前这批存好后暂停', 'Pausing after this batch', 'このバッチの保存後に一時停止')
    : text('本章写完后暂停', 'Pausing after this chapter', 'この章の執筆後に一時停止')
  const status = gap ? finalizationGapLabel(gap, text)
    : run.status === 'running' && run.pauseRequested ? pausePending
    : run.status === 'running' || run.status === 'waiting' ? percent
      : run.type === 'novel_import' && run.status === 'cancelled' && run.pausedAtSafeBoundary
        ? text(...STATUS_TEXT.paused)
        : text(...STATUS_TEXT[run.status])
  return [started, model, status].filter(Boolean).join(' · ')
}

export function RunCard({ run, caption, focused, primary = false, confirmationActive = true }: {
  run: WorkflowRun
  caption?: string
  focused?: boolean
  primary?: boolean
  confirmationActive?: boolean
}) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.locale)
  const titleId = useId()
  const ref = useRef<HTMLElement>(null)
  const live = ACTIVE_RUN_STATUSES.has(run.status)
  const confirmation = useWorkflowConfirmation(run)
  const batch = run.type === 'batch_generate'
  const novelImport = run.type === 'novel_import'
  const model = useLLMStore(s => s.models.find(candidate => candidate.id === run.generationModelId)?.name)

  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [focused])

  const store = useWorkflowStore.getState
  return (
    <article ref={ref} className="run-card" data-state={run.status} aria-labelledby={titleId}>
      <header className="run-card-head">
        <div className="run-card-heading">
          {caption && <p className="run-card-kicker">{caption}</p>}
          <div className="run-card-titleline">
            {confirmation && <span className="run-badge" data-tone="accent">{text('等你确认', 'Needs you', '確認待ち')}</span>}
            {!confirmation && run.status === 'awaiting_confirmation' && confirmationActive && (
              <span className="run-badge" data-tone="warn">{text('待确认', 'Needs confirmation', '確認待ち')}</span>
            )}
            <h3 id={titleId} className="run-card-title">{run.title}</h3>
          </div>
          <p className="run-card-meta">{runMeta(run, model, text, locale)}</p>
        </div>
        {live && (
          <div className="run-card-actions">
            {batch && run.status === 'running' && !run.pauseRequested && (
              <Button variant="icon" size="sm" aria-label={text('暂停批量创作', 'Pause batch writing', '一括執筆を一時停止')}
                title={text('写完当前这一章后暂停', 'Pause after the current chapter', 'この章を書き終えたら一時停止')} onClick={() => store().pauseWorkflow(run.id)}>
                <Pause size={14} aria-hidden />
              </Button>
            )}
            {novelImport && run.status === 'running' && !run.pauseRequested && (
              <Button variant="icon" size="sm" aria-label={text('暂停拆书任务', 'Pause breakdown', '分析を一時停止')}
                title={text('当前这批保存后暂停', 'Pause after saving the current batch', '現在のバッチ保存後に一時停止')} onClick={() => store().pauseWorkflow(run.id)}>
                <Pause size={14} aria-hidden />
              </Button>
            )}
            {batch && run.status === 'paused' && (
              <Button variant="icon" size="sm" aria-label={text('继续批量创作', 'Resume batch writing', '一括執筆を再開')} onClick={() => store().resumeWorkflow(run.id)}>
                <Play size={14} aria-hidden />
              </Button>
            )}
            {run.status !== 'cancelling' && (
              <Button variant="text" size="sm" aria-label={text(`取消「${run.title}」`, `Cancel “${run.title}”`, `「${run.title}」をキャンセル`)} onClick={() => store().cancelWorkflow(run.id)}>
                {text('取消', 'Cancel', 'キャンセル')}
              </Button>
            )}
          </div>
        )}
      </header>
      {confirmation && <RunConfirmation confirmation={confirmation} primary={primary} text={text} />}
      <RunDetails run={run} primary={primary} confirmationActive={confirmationActive} />
    </article>
  )
}

export function RunDetails({ run, primary = true, confirmationActive = true }: { run: WorkflowRun; primary?: boolean; confirmationActive?: boolean }) {
  const text = useLocaleStore(s => s.text)
  const gap = finalizationGap(run)
  const showImportOutcome = run.type === 'novel_import'
    && (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled')
  return (
    <>
      <RunSteps run={run} live={ACTIVE_RUN_STATUSES.has(run.status)} confirmationActive={confirmationActive} text={text} />
      {run.status === 'failed' && <RunFailureNotice run={run} primary={primary} />}
      {run.status === 'awaiting_confirmation' && confirmationActive && run.confirmationPause && <RunConfirmationPauseNotice pause={run.confirmationPause} />}
      {run.type === 'novel_import' && run.status === 'cancelled' && <RunCancelledImportNotice run={run} primary={primary} />}
      {showImportOutcome && <ImportSuggestions run={run} />}
      {gap && <FinalizationGapNotice gap={gap} text={text} />}
    </>
  )
}

function RunConfirmation({ confirmation, primary, text }: { confirmation: WorkflowConfirmation; primary: boolean; text: LocalizedText }) {
  const { proposal, blocked, ready, nextStepName } = confirmation
  const groups = proposal ? materialCharacterGroups(proposal.batch) : []
  const pendingGroupCount = proposal ? pendingMaterialGroups(proposal.batch, proposal.choices, groups).length : 0
  const groupsReady = !proposal || materialGroupsComplete(groups, proposal.choices.materialGroups)
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  return (
    <section className="run-confirm" aria-label={text('需要你确认', 'Needs your confirmation', '確認が必要です')}>
      {proposal && (
        <>
          <p className="run-confirm-summary">{text(`${proposal.batch.items.length} 个角色候选`, `${proposal.batch.items.length} character ${pluralEn(proposal.batch.items.length, 'candidate')}`, `人物の候補${proposal.batch.items.length}人`)}</p>
          <div className="run-proposals">
            <CharacterProposalSelectionPanel batch={proposal.batch} choices={proposal.choices}
              disabled={!ready} onChange={proposal.onChange} />
          </div>
        </>
      )}
      {(blocked || !groupsReady) && <p className="run-note" role="status">{blocked || (
        groups.length >= 2 && pendingGroupCount > 0
          ? text(
              `还有 ${pendingGroupCount} 组同名角色待决定，可逐组选择或使用上方快捷处理`,
              `${pendingGroupCount} same-name ${pluralEn(pendingGroupCount, 'group')} still pending. Choose per group or use the quick actions above.`,
              `未決定の同名グループが残り${pendingGroupCount}組あります。個別に選ぶか上の一括操作を使ってください`,
            )
          : text(
              '请先核对上方的同名角色，选择合并或分别保留。', 'Review the matching names above and choose whether to merge or keep them separate.',
              '上の同名の人物を確認し、まとめるか別々に残すかを選択してください。',
            )
      )}</p>}
      <p className="run-confirm-next">{text('下一步：', 'Next: ', '次のステップ：')}{runStepName(interfaceLocale, nextStepName)}</p>
      <Button variant={primary ? 'primary' : 'secondary'} className="run-confirm-button" disabled={!ready || !groupsReady} onClick={confirmation.confirm}>
        {confirmation.confirmLabel}
      </Button>
    </section>
  )
}

function RunSteps({ run, live, confirmationActive, text }: { run: WorkflowRun; live: boolean; confirmationActive: boolean; text: LocalizedText }) {
  const reasoning = useWorkflowReasoningStore(s => live ? s.entries[run.id]?.text ?? '' : '')
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const gap = finalizationGap(run) !== null
  return (
    <ol className="run-steps" aria-label={text('步骤', 'Steps', 'ステップ')}>
      {run.steps.map((step, index) => {
        const current = live && index === run.currentStepIndex
        const openByDefault = current && step.status === 'running'
        return (
          <RunStep
            key={step.id}
            step={step}
            gap={gap}
            confirmationActive={confirmationActive}
            runStatus={run.status}
            runPausedAtSafeBoundary={run.type === 'novel_import' && run.pausedAtSafeBoundary === true}
            runLocale={run.uiLocale}
            live={live && step.status === 'running'}
            reasoning={current ? reasoning : ''}
            open={open[step.id] ?? openByDefault}
            onToggle={() => setOpen(previous => ({ ...previous, [step.id]: !(previous[step.id] ?? openByDefault) }))}
            text={text}
          />
        )
      })}
    </ol>
  )
}

function StepIcon({ step, gap }: { step: WorkflowStep; gap: boolean }) {
  if (gap) return <TriangleAlert className="run-step-icon" data-tone="warn" size={16} aria-hidden />
  switch (step.status) {
    case 'completed': return <CircleCheck className="run-step-icon" data-tone="ok" size={16} aria-hidden />
    case 'awaiting_confirmation': return <TriangleAlert className="run-step-icon" data-tone="warn" size={16} aria-hidden />
    case 'failed': return <CircleX className="run-step-icon" data-tone="danger" size={16} aria-hidden />
    case 'cancelled': return <CircleMinus className="run-step-icon" data-tone="todo" size={16} aria-hidden />
    case 'running': return <ProgressRing className="run-step-icon" size={16} stroke={2} ratio={Math.max(0.08, (step.progress ?? 0) / 100)} />
    default: return <CircleDashed className="run-step-icon" data-tone="todo" size={16} aria-hidden />
  }
}

function stepMeta(step: WorkflowStep, text: LocalizedText, pausedAtSafeBoundary = false): string {
  if (step.status === 'completed') return stepDuration(step.startedAt, step.completedAt, text)
  if (step.status === 'awaiting_confirmation') return text('待确认', 'Needs confirmation', '確認待ち')
  if (step.status === 'skipped') return text('已跳过', 'Skipped', 'スキップ済み')
  if (step.status === 'failed') return text('失败', 'Failed', '失敗')
  if (step.status === 'cancelled') {
    return pausedAtSafeBoundary
      ? text('已暂停', 'Paused', '一時停止中')
      : text('已取消', 'Cancelled', 'キャンセル済み')
  }
  if (step.status === 'running' && step.progress !== undefined
    && step.generationActivity?.operation !== 'review-chapter'
    && step.generationActivity?.operation !== 'refine-from-review') return `${step.progress}%`
  return ''
}

function StepNote({ note, toggleLabel, listLabel, items, text }: {
  note: string
  toggleLabel: string
  listLabel: string
  items: ReactNode[]
  text: LocalizedText
}) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  return (
    <>
      <div className="run-step-use">
        <p className="run-step-note" role="status">{note}</p>
        {items.length > 0 && (
          <button type="button" className="run-step-use-toggle pi-focusable" aria-expanded={open} aria-controls={open ? listId : undefined}
            aria-label={toggleLabel} onClick={() => setOpen(!open)}>
            {text('查看', 'View', '表示')}<ChevronRight className="run-step-chevron" size={12} aria-hidden />
          </button>
        )}
      </div>
      {open && items.length > 0 && <ul id={listId} className="run-step-materials" aria-label={listLabel}>{items}</ul>}
    </>
  )
}

function StepMaterials({ step, text }: { step: WorkflowStep; text: LocalizedText }) {
  const knowledgeUse = step.status === 'failed' && step.knowledgeUse?.kind === 'no-material' ? undefined : step.knowledgeUse
  const stopped = step.status === 'cancelled' || step.status === 'failed'
  const materials: UsedMaterial[] = knowledgeUse?.kind === 'used' ? knowledgeUse.materials : []
  return (
    <StepNote note={knowledgeUse ? knowledgeUseText(knowledgeUse, text, stopped) : ''} text={text}
      toggleLabel={text('查看用到的创作资料', 'View the planning material used', '使った創作資料を表示')}
      listLabel={text('用到的创作资料', 'Planning material used', '使った創作資料')}
      items={materials.map(({ name, openings }, index) => (
        <li key={index}>
          <p className="run-step-material-name">{name}</p>
          {openings.map((opening, at) => <p key={at} className="run-step-material-opening">{opening}</p>)}
        </li>
      ))} />
  )
}

function StepReplacedReplies({ replies = [], text }: { replies?: readonly string[]; text: LocalizedText }) {
  return (
    <StepNote note={replies.length ? text('AI 重写过这一段，已用重写后的文字', 'AI rewrote this passage; the rewritten text was used', 'AIがこの部分を書き直したため、書き直した文章を使いました') : ''} text={text}
      toggleLabel={text('查看被换掉的文字', 'View the replaced text', '置き換えられた文章を表示')}
      listLabel={text('被换掉的文字', 'Replaced text', '置き換えられた文章')}
      items={replies.map((reply, index) => (
        <li key={index}>
          {replies.length > 1 && <p className="run-step-material-name">{text(`第 ${index + 1} 段`, `Passage ${index + 1}`, `${index + 1}か所目`)}</p>}
          <p className="run-step-replaced-text">{reply}</p>
        </li>
      ))} />
  )
}

type StructuredJsonInfo =
  | { kind: 'none' }
  | { kind: 'blueprints'; count: number }
  | { kind: 'generic' }

function inspectRawJson(content: string): StructuredJsonInfo {
  const trimmed = content.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { kind: 'none' }
  }
  try {
    const parsed = JSON.parse(trimmed) as { blueprints?: unknown }
    if (
      parsed
      && typeof parsed === 'object'
      && !Array.isArray(parsed)
      && Array.isArray(parsed.blueprints)
    ) {
      return { kind: 'blueprints', count: parsed.blueprints.length }
    }
    return { kind: 'generic' }
  } catch {
    return { kind: 'none' }
  }
}

const IMPORT_DIALOG_CLAUSE_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/，(?:再)?到「小说拆解与仿写」继续(?:导入)?(?:，不行就重新导入)?。/gu, '。'],
  [/\s*请?到「小说拆解与仿写」继续(?:导入)?(?:，不行就重新导入)?。/gu, ''],
  [/,\s*then continue (?:the import )?in Novel breakdown & imitation\./gu, '.'],
  [/\s*Continue (?:the import )?in Novel breakdown & imitation(?:, or import again if that fails)?\./gu, ''],
  [/確認し、「小説の分析と模倣」で取り込みを再開してください。/gu, '確認してください。'],
  [/ディスクを空けて、「小説の分析と模倣」で再開してください。/gu, 'ディスクを空けてください。'],
  [/\s*「小説の分析と模倣」で取り込みを再開(?:し、できなければ取り込み直)?してください。/gu, ''],
]

function stripImportDialogRedirect(line: string | undefined): string | undefined {
  if (!line) return undefined
  let cleaned = line
  for (const [pattern, replacement] of IMPORT_DIALOG_CLAUSE_REPLACEMENTS) {
    cleaned = cleaned.replace(pattern, replacement)
  }
  cleaned = cleaned.trim()
  return cleaned || undefined
}

function isBlueprintStepFailure(step: WorkflowStep | undefined): boolean {
  if (!step || step.status !== 'failed') return false
  return step.name.key === 'import.blueprints'
    || step.failure?.code === 'AUTHOR_BLUEPRINT_NOT_INFERRED'
}

function RunStep({ step, gap, confirmationActive, runStatus, runPausedAtSafeBoundary = false, runLocale, live, reasoning, open, onToggle, text }: {
  step: WorkflowStep
  gap: boolean
  confirmationActive: boolean
  runStatus: WorkflowRun['status']
  runPausedAtSafeBoundary?: boolean
  runLocale: WorkflowRun['uiLocale']
  live: boolean
  reasoning: string
  open: boolean
  onToggle: () => void
  text: LocalizedText
}) {
  const output = useMemo(() => splitThinking(step.result), [step.result])
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const locale = errorLocaleForRun(runLocale, interfaceLocale)
  const thinking = reasoning || output.thinking
  const rawFailed = step.failureCode === PROMPT_BUDGET_FAILURE_CODE && step.promptBudgetReport
    ? formatPromptBudgetFailure(step.promptBudgetReport, copyLocale(locale))
    : step.failure || step.status === 'failed' ? failureText(locale, step.failure) : undefined
  const blueprintFailureSummary = isBlueprintStepFailure(step)
    ? localize(locale, '蓝图没生成出来', 'Blueprints were not generated', 'ブループリントを生成できませんでした')
    : undefined
  const cleanedRawFailed = blueprintFailureSummary ? stripImportDialogRedirect(rawFailed) : rawFailed
  const failed = blueprintFailureSummary ?? rawFailed
  const failedDetail = blueprintFailureSummary && cleanedRawFailed && cleanedRawFailed !== blueprintFailureSummary
    ? cleanedRawFailed
    : undefined
  const hideLiveStructured = live && step.generationActivity?.operation === 'refine-from-review'
  const visibleContent = hideLiveStructured ? '' : output.content
  const confirmationText = confirmationActive && step.confirmationNote
    ? failureText(interfaceLocale, { note: step.confirmationNote })
    : undefined
  const hasDetail = Boolean((hideLiveStructured ? false : output.raw) || thinking || failed || failedDetail || confirmationText)
  const expanded = hasDetail && open
  const reviewing = runStatus === 'running' && step.generationActivity?.operation === 'review-chapter'
  const row = (
    <>
      <StepIcon step={step} gap={gap} />
      <span className="run-step-name">{runStepName(interfaceLocale, step.name)}</span>
      <span className="run-step-meta">{stepMeta(step, text, runPausedAtSafeBoundary)}</span>
      {hasDetail && <ChevronRight className="run-step-chevron" size={14} aria-hidden />}
    </>
  )
  return (
    <li className="run-step" data-status={step.status}>
      {hasDetail
        ? <button type="button" className="run-step-row pi-focusable" aria-expanded={expanded} onClick={onToggle}>{row}</button>
        : <div className="run-step-row">{row}</div>}
      <StepMaterials step={step} text={text} />
      <StepReplacedReplies replies={step.replacedReplies} text={text} />
      {live && (reviewing ? <ReviewWait step={step} runStatus={runStatus} text={text} /> : <StepWait step={step} runStatus={runStatus} text={text} />)}
      {expanded && (
        <div className="run-step-detail">
          {thinking && (
            <details className="run-thinking" open={!visibleContent}>
              <summary>{live && !visibleContent
                ? <ThinkingLabel step={step} runStatus={runStatus} text={text} />
                : text('思考过程', 'Thinking process', '思考過程')}</summary>
              <p className="run-thinking-text">{thinking}</p>
            </details>
          )}
          {visibleContent && <StepOutput content={visibleContent} live={live} stepKey={step.name.key} stepStatus={step.status} text={text} />}
          {confirmationText && <p className="run-step-note">{confirmationText}</p>}
          {failed && <p className="run-step-error">{failed}</p>}
          {failedDetail && <p className="run-step-error">{failedDetail}</p>}
        </div>
      )}
    </li>
  )
}

function ThinkingLabel({ step, runStatus, text }: { step: WorkflowStep; runStatus: WorkflowRun['status']; text: LocalizedText }) {
  const wait = stepWait(step, runStatus, useNow())
  return wait || runStatus !== 'running' || step.generationActivity?.diagnostics?.endReason
    ? text('思考过程', 'Thinking process', '思考過程')
    : text('思考中', 'Thinking', '思考中')
}

function waitLine(wait: StepWait, activity: WorkflowStep['generationActivity'], text: LocalizedText): string {
  const waited = durationText(wait.waitedMs, text)
  if (wait.on === 'step')
    return text(`这一步还在进行，已等 ${waited}`, `This step is still running, ${waited} so far`, `このステップを実行中（${waited}経過）`)
  if (!activity?.diagnostics || activity.operation === 'review-chapter')
    return text(`正在等模型回复，已等 ${waited}`, `Waiting for the model, ${waited} so far`, `モデルの応答待ち（${waited}経過）`)
  if (activity.diagnostics.lastOutputMs !== null)
    return text(`暂时没有新内容，已等 ${waited}，可取消`, `No new output for ${waited}. You can cancel.`, `新しい出力を待っています（${waited}経過）。キャンセルできます。`)
  if (activity.diagnostics.lastResponseMs !== null)
    return text(`收到数据但还没有内容，已等 ${waited}，可取消`, `Data received, no output yet. Waited ${waited}. You can cancel.`, `データを受信しましたが、まだ出力がありません（${waited}経過）。キャンセルできます。`)
  return text(`还没收到模型回复，已等 ${waited}，可取消`, `No response yet after ${waited}. You can cancel.`, `モデルからまだ応答がありません（${waited}経過）。キャンセルできます。`)
}

function ReviewWait({ step, runStatus, text }: { step: WorkflowStep; runStatus: WorkflowRun['status']; text: LocalizedText }) {
  const locale = useLocaleStore(s => s.locale)
  return <StepWait step={step} runStatus={runStatus} text={text} more={useReviewWaitLines(step, locale)} />
}

function StepWait({ step, runStatus, text, more = [] }: { step: WorkflowStep; runStatus: WorkflowRun['status']; text: LocalizedText; more?: WaitLine[] }) {
  const wait = stepWait(step, runStatus, useNow())
  const lines: WaitLine[] = [
    ...(runStatus === 'running' && step.activityText ? [{ key: 'activity', text: step.activityText }] : []),
    ...(wait ? [{ key: 'wait', text: waitLine(wait, step.generationActivity, text), ticking: true }] : []),
    ...more,
  ]
  if (lines.length === 0) return null
  return <div className="run-step-wait">{lines.map(line => <p key={line.key} role={line.ticking ? undefined : 'status'}>{line.text}</p>)}</div>
}

function StepOutput({ content, live, stepKey, stepStatus, text }: { content: string; live: boolean; stepKey: WorkflowStep['name']['key']; stepStatus: WorkflowStep['status']; text: LocalizedText }) {
  const ref = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const jsonInfo = useMemo<StructuredJsonInfo>(() => (live ? { kind: 'none' } : inspectRawJson(content)), [content, live])
  useEffect(() => {
    const box = ref.current
    if (live && box && pinned.current) box.scrollTop = box.scrollHeight
  }, [content, live])
  if (jsonInfo.kind !== 'none') {
    const failedStep = stepStatus === 'failed'
    let summary: string
    if (jsonInfo.kind === 'blueprints') {
      summary = jsonInfo.count > 0 && !failedStep
        ? text(`已生成 ${jsonInfo.count} 章蓝图`, `Generated ${jsonInfo.count} chapter ${pluralEn(jsonInfo.count, 'blueprint')}`, `${jsonInfo.count}章分のブループリントを生成しました`)
        : text('没有生成可用的蓝图', 'No usable blueprints were generated', '使えるブループリントを生成できませんでした')
    } else if (failedStep && stepKey === 'planning.generate-character-candidates') {
      summary = text('以下是模型返回的原始内容', 'Raw content returned by the model', 'モデルが返した元の内容です')
    } else if (failedStep) {
      summary = stepKey === 'import.blueprints'
        ? text('没有生成可用的蓝图', 'No usable blueprints were generated', '使えるブループリントを生成できませんでした')
        : text('模型返回了无法直接使用的格式', 'The model returned an unusable format', 'そのまま使えない形式で返されました')
    } else {
      summary = text('已返回结构化结果', 'Structured result returned', '構造化された結果を返しました')
    }
    return (
      <div className="run-output-frame">
        <p className="run-output-summary">{summary}</p>
        <details className="run-raw-output">
          <summary className="pi-focusable">
            <ChevronRight size={13} aria-hidden />
            <span>{text('原始输出', 'Raw output', '元の出力')}</span>
          </summary>
          <pre className="run-raw-pre">{content}</pre>
        </details>
      </div>
    )
  }
  return (
    <div className="run-output-frame">
      {live && <p className="run-output-label">{text('实时输出', 'Live output', 'リアルタイム出力')}</p>}
      <div
        ref={ref}
        className="run-output"
        onScroll={event => {
          const box = event.currentTarget
          pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40
        }}
      >
        <MarkdownContent content={content} streaming={live} />
      </div>
    </div>
  )
}

const openFinalizedChapter = ({ chapterNumber }: FinalizationGap) => navigate({ kind: 'chapter', chapterNumber, postProcess: true })

function RunConfirmationPauseNotice({ pause }: { pause: ConfirmationPauseDetail }) {
  const text = useLocaleStore(s => s.text)
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const { chapterNumber, notice } = pause
  return (
    <Notice
      tone="warn"
      title={text(
        `第 ${chapterNumber} 章草稿偏短，待确认`,
        `Chapter ${chapterNumber} short draft needs confirmation`,
        `第${chapterNumber}章の草稿は短めのため確認待ち`,
      )}
    >
      <p>{failureText(interfaceLocale, { note: notice })}</p>
    </Notice>
  )
}

function FinalizationGapNotice({ gap, text }: { gap: FinalizationGap; text: LocalizedText }) {
  const locale = useLocaleStore(activeInterfaceLocale)
  return (
    <Notice tone="warn" title={finalizationGapTitle(gap, text)}>
      {finalizationGapReasons(gap, locale, text).map(reason => <p key={reason}>{reason}</p>)}
      <div className="run-notice-actions">
        <Button variant="secondary" size="sm" onClick={() => openFinalizedChapter(gap)}>
          {finalizationGapAction(gap, text)}
        </Button>
      </div>
    </Notice>
  )
}

function importResumeLabel(
  mode: ReturnType<typeof useResumeImportRun>['resumeMode'],
  resuming: boolean,
  text: LocalizedText,
): string {
  if (mode === 'open-dialog') {
    return text('重新选择文件继续', 'Re-select files to resume', 'ファイルを選び直して再開')
  }
  if (resuming) {
    return text('正在从断点继续…', 'Resuming…', '中断箇所から再開中…')
  }
  return text('从断点继续', 'Resume from checkpoint', '中断箇所から再開')
}

function RunCancelledImportNotice({ run, primary }: { run: WorkflowRun; primary: boolean }) {
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const noticeLocale = errorLocaleForRun(run.uiLocale, interfaceLocale)
  const text = (zh: string, en: string, ja: string) => localize(noticeLocale, zh, en, ja)
  const importResume = useResumeImportRun(run)
  if (!importResume.canResume) return null
  const pausedAtCheckpoint = run.pausedAtSafeBoundary === true
  const title = pausedAtCheckpoint
    ? text('拆书已停在安全断点', 'Breakdown paused at a safe checkpoint', '安全な中断箇所で一時停止しました')
    : text('导入已停在安全断点', 'Import paused at a safe checkpoint', '安全な中断箇所で停止しました')
  const description = pausedAtCheckpoint
    ? text(
        '已完成的部分已保存，换模型或调整输出上限后可随时从断点继续。',
        'Completed parts are saved. Switch models or adjust the output limit, then resume from the checkpoint anytime.',
        '完了済みの部分は保存済みです。モデル変更や出力上限の調整後に、いつでも中断箇所から再開できます。',
      )
    : text(
        '已完成的部分已保存，可以直接接着跑完。',
        'Completed steps are saved. You can resume right from the checkpoint.',
        '完了済みの進捗は保存済みです。中断箇所からそのまま再開できます。',
      )
  return (
    <Notice tone="info" title={title}>
      <p>{description}</p>
      <div className="run-notice-actions">
        <Button
          variant={primary ? 'primary' : 'secondary'}
          size="sm"
          disabled={importResume.resuming}
          aria-busy={importResume.resuming || undefined}
          onClick={() => void importResume.resume()}
        >
          {importResumeLabel(importResume.resumeMode, importResume.resuming, text)}
        </Button>
      </div>
    </Notice>
  )
}

function RunFailureNotice({ run, primary }: { run: WorkflowRun; primary: boolean }) {
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const noticeLocale = errorLocaleForRun(run.uiLocale, interfaceLocale)
  const text = (zh: string, en: string, ja: string) => localize(noticeLocale, zh, en, ja)
  const { presentation, canResumeOutline, canRestartOutline } = runFailure(run, interfaceLocale)
  const current = useProjectStore(() => isCurrentSessionRun(run))
  const outline = useResumePlotOutline(run)
  const importResume = useResumeImportRun(run)
  const openConfig = presentation.action === 'open-novel-config' && presentation.actionLabel
  const gap = stoppedBatchGap(run)
  const hasActions = openConfig || canResumeOutline || canRestartOutline || importResume.canResume || gap
  const failedStep = run.steps.find(step => step.status === 'failed')
  const resumableImport = run.type === 'novel_import' && importResume.canResume
  const resumableBlueprintFailure = resumableImport && importResume.purpose === 'author-manuscript' && isBlueprintStepFailure(failedStep)
  const heading = resumableBlueprintFailure
    ? text('原稿已保存，还差蓝图', 'Manuscript saved; blueprints still missing', '原稿は保存済みですが、ブループリントが未作成です')
    : resumableImport
      ? text('拆解没有做完', 'Breakdown did not finish', '分析が完了しませんでした')
      : presentation.heading
  const cleanedReason = stripImportDialogRedirect(presentation.reason)
  const cleanedGuidance = stripImportDialogRedirect(presentation.guidance)
  const reasonDuplicatesHeading = cleanedReason === heading || cleanedReason === `${heading}。`
  const bodyLines = resumableImport
    ? [
        reasonDuplicatesHeading ? undefined : cleanedReason,
        text('已完成的部分已保存，可以从断点继续。', 'Completed parts are saved. You can resume from the checkpoint.', '完了済みの部分は保存済みです。中断箇所から再開できます。'),
        cleanedGuidance,
      ].filter((line, index, list): line is string => Boolean(line) && list.indexOf(line) === index)
    : [presentation.reason, presentation.persistence, presentation.guidance].filter((line): line is string => Boolean(line))
  return (
    <Notice tone="danger" title={heading}>
      {bodyLines.map(line => <p key={line}>{line}</p>)}
      {canResumeOutline && (
        <p>{text('写好的部分已保存，可以接着写。',
          'The finished part is saved. You can continue from there.', '書き終えた部分は保存済みです。続きから書けます。')}</p>
      )}
      {hasActions && (
        <div className="run-notice-actions">
          {importResume.canResume && (
            <Button
              variant={primary ? 'primary' : 'secondary'}
              size="sm"
              disabled={!current || importResume.resuming}
              aria-busy={importResume.resuming || undefined}
              onClick={() => void importResume.resume()}
            >
              {importResumeLabel(importResume.resumeMode, importResume.resuming, text)}
            </Button>
          )}
          {canResumeOutline && (
            <Button variant={primary ? 'primary' : 'secondary'} size="sm" disabled={!current || outline.resuming} onClick={() => void outline.resume()}>
              {outline.resuming ? text('正在从断点续写…', 'Resuming…', '中断箇所から再開中…') : text('继续生成情节大纲', 'Continue plot outline', 'プロットアウトラインの生成を続ける')}
            </Button>
          )}
          {canRestartOutline && (
            <Button variant={primary ? 'primary' : 'secondary'} size="sm" disabled={!current} onClick={() => openArchitectureFor(run)}>
              {text('打开架构页', 'Open Architecture', '物語の構成を開く')}
            </Button>
          )}
          {openConfig && (
            <Button variant="secondary" size="sm" disabled={!current} onClick={() => openNovelConfigurationFor(run)}>
              {presentation.actionLabel}
            </Button>
          )}
          {gap && (
            <Button variant="secondary" size="sm" disabled={!current} onClick={() => openFinalizedChapter(gap)}>
              {finalizationGapAction(gap, text)}
            </Button>
          )}
        </div>
      )}
      {hasActions && !current && (
        <p className="run-note">{text('这次运行属于另一次打开的作品，回到那部作品后才能继续。', 'This run belongs to another open session of the book. Switch back to it to continue.', 'この実行は別のセッションに属しています。元の作品に戻って続けてください。')}</p>
      )}
    </Notice>
  )
}
