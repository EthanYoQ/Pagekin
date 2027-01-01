import { useRef, useState, type ReactNode } from 'react'
import { ChevronRight, Copy } from 'lucide-react'
import type { FinalizedCharacterRepairRecord } from '../../../shared/finalization-character-repair'
import { availableGenerationModelId, isGenerationModel, routeStageModel } from '../../../shared/model-stage-routing'
import { pluralEn } from '../../../shared/plural-en'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { Button } from '../../ui/Button'
import { InlineConfirm } from '../../ui/InlineConfirm'
import { RecoveryShell } from './RunRecoveryList'
import { copyRepairDiagnostics, hasRunningProjectWorkflow, repairKindLabel, type CharacterRepairsState } from './use-character-repairs'

export function RepairDiagnosticsDetails({
  record,
  className = 'run-repair-details',
  bodyClassName = 'run-repair-diag',
  showSummary = false,
  extraAction,
}: {
  record: FinalizedCharacterRepairRecord
  className?: string
  bodyClassName?: string
  showSummary?: boolean
  extraAction?: ReactNode
}) {
  const text = useLocaleStore(s => s.text)
  return (
    <details className={className}>
      <summary className="pi-focusable">
        <ChevronRight size={13} aria-hidden />
        <span>{text('查看诊断信息', 'View diagnostics', '診断情報を見る')}</span>
      </summary>
      <div className={bodyClassName}>
        {showSummary && <p>{record.summary}</p>}
        <p className="run-repair-diag-code">
          {text('错误码：', 'Code: ', 'エラーコード：')}<code>{record.failureCode}</code>
        </p>
        {record.failedItems.length > 0 && (
          <ul className="run-repair-diag-items">
            {record.failedItems.map((item, index) => (
              <li key={`${item.characterId ?? item.characterName}:${item.field ?? ''}:${item.code}:${index}`}>
                <strong>{item.characterName}</strong>
                {item.field && <span>{` · ${item.field}`}</span>}
                <span>{` (${item.code})`}</span>
                <p>{item.reason}</p>
              </li>
            ))}
          </ul>
        )}
        {record.rawExcerpt && <pre className="run-raw-pre">{record.rawExcerpt}</pre>}
        <div className="run-repair-diag-actions">
          <Button variant="text" size="sm" onClick={() => void copyRepairDiagnostics(record, text)}>
            <Copy size={13} aria-hidden />{text('复制诊断信息', 'Copy diagnostics', '診断情報をコピー')}
          </Button>
          {extraAction}
        </div>
      </div>
    </details>
  )
}

function RepairRow({ record, repairs, busy, hasModel }: {
  record: FinalizedCharacterRepairRecord
  repairs: CharacterRepairsState
  busy: boolean
  hasModel: boolean
}) {
  const text = useLocaleStore(s => s.text)
  const [confirming, setConfirming] = useState(false)
  const markButtonRef = useRef<HTMLButtonElement>(null)
  const isRepairing = repairs.activeFinalizationId === record.finalizationId
  const names = [...new Set(record.failedItems.map(item => item.characterName.trim()).filter(Boolean))]
  const trimmedTitle = record.chapterTitle.trim()
  const chapterHeading = trimmedTitle
    ? text(`第 ${record.chapterNumber} 章 · ${trimmedTitle}`, `Chapter ${record.chapterNumber} · ${trimmedTitle}`, `第${record.chapterNumber}章 · ${trimmedTitle}`)
    : text(`第 ${record.chapterNumber} 章`, `Chapter ${record.chapterNumber}`, `第${record.chapterNumber}章`)

  return (
    <li className="run-repair-item" data-kind={record.kind} data-chapter={record.chapterNumber}>
      <div className="run-repair-item-head">
        <span className="run-repair-chapter">{chapterHeading}</span>
        <span className="run-repair-status" data-active={isRepairing || undefined}>
          {isRepairing ? text('补修中…', 'Repairing…', '補修中…') : repairKindLabel(record.kind, text)}
        </span>
      </div>
      <p className="run-repair-summary">{record.summary}</p>
      {names.length > 0 && (
        <p className="run-repair-chars">{text('涉及角色：', 'Characters: ', '対象の人物：')}{names.join(text('、', ', ', '、'))}</p>
      )}
      <div className="run-card-buttons">
        {confirming ? (
          <InlineConfirm
            message={text(
              `标记后第 ${record.chapterNumber} 章将从待修清单移出，角色状态保持现状。`,
              `Chapter ${record.chapterNumber} will leave the repair list; character states stay as they are.`,
              `第${record.chapterNumber}章を未補修一覧から外します。人物状態は現在のまま残ります。`,
            )}
            confirmLabel={text('确认已处理', 'Mark handled', '処理済みにする')}
            cancelLabel={text('取消', 'Cancel', 'キャンセル')}
            onConfirm={() => { setConfirming(false); void repairs.markHandled(record) }}
            onCancel={() => setConfirming(false)}
            returnFocusRef={markButtonRef}
          />
        ) : (
          <>
            <Button variant="secondary" size="sm" disabled={busy || !hasModel} aria-busy={isRepairing || undefined} onClick={() => void repairs.repairOne(record)}>
              {isRepairing ? text('补修中…', 'Repairing…', '補修中…') : text('补修此章', 'Repair chapter', 'この章を補修')}
            </Button>
            <Button variant="text" size="sm" disabled={busy} onClick={() => navigate({ kind: 'chapter', chapterNumber: record.chapterNumber })}>
              {text('查看该章', 'Open chapter', 'この章を開く')}
            </Button>
            <Button ref={markButtonRef} variant="text" size="sm" disabled={busy} onClick={() => setConfirming(true)}>
              {text('标记已处理', 'Mark handled', '処理済みにする')}
            </Button>
          </>
        )}
      </div>
      <RepairDiagnosticsDetails record={record} />
    </li>
  )
}

export function CharacterRepairCard({ repairs, primary = true }: { repairs: CharacterRepairsState; primary?: boolean }) {
  const text = useLocaleStore(s => s.text)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const workflowBusy = useWorkflowStore(s => hasRunningProjectWorkflow(s.activeRuns, projectPath))
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const stageModelIds = useLLMStore(s => s.stageModelIds)
  const [confirmingAll, setConfirmingAll] = useState(false)
  const markAllRef = useRef<HTMLButtonElement>(null)
  const generationModels = models.filter(isGenerationModel)
  const defaultRoute = routeStageModel('finalization', { models, defaultModelId, stageModelIds })
  const defaultRouteModel = defaultRoute.modelId ? generationModels.find(model => model.id === defaultRoute.modelId) : undefined
  const defaultRouteName = defaultRouteModel ? (defaultRouteModel.name || defaultRouteModel.modelName) : ''
  const activeSelection = availableGenerationModelId(models, repairs.selectedModelId) ?? ''
  const hasModel = Boolean(activeSelection || defaultRoute.modelId)
  const busy = repairs.batchRunning || repairs.batchHandling || repairs.activeFinalizationId !== null || repairs.handlingFinalizationId !== null
  const blocked = busy || workflowBusy
  const count = repairs.records.length
  if (count === 0) return null

  const meta = repairs.progress
    ? text(
      `正在按章号升序补修 · ${repairs.progress.completed} / ${repairs.progress.total}${repairs.progress.currentChapter ? `（第 ${repairs.progress.currentChapter} 章）` : ''}`,
      `Repairing in chapter order · ${repairs.progress.completed} / ${repairs.progress.total}${repairs.progress.currentChapter ? ` (Ch. ${repairs.progress.currentChapter})` : ''}`,
      `章番号の昇順に補修中 · ${repairs.progress.completed} / ${repairs.progress.total}${repairs.progress.currentChapter ? `（第${repairs.progress.currentChapter}章）` : ''}`,
    )
    : undefined

  const notes = [
    text(
      '切换模型后按章号从低到高补修，不会覆盖后章已生成状态或你的手改',
      'Repairs run in ascending chapter order with the chosen model and never overwrite later states or your manual edits.',
      '選択したモデルで章番号の昇順に補修します。後の章の状態や手動編集は上書きされません',
    ),
    ...(workflowBusy ? [text('当前有正在进行的任务，完成后即可补修', 'Another task is running; repair is available once it finishes.', '実行中のタスクがあります。完了後に補修できます')] : []),
    ...(repairs.loadError ? [text(
      '待修清单刷新失败，以下可能不是最新状态',
      'Could not refresh the repair list; items below may be outdated.',
      '補修一覧の更新に失敗しました。表示は最新でない可能性があります',
    )] : []),
  ]

  return (
    <RecoveryShell
      state="character-repairs"
      kicker={text('待补修', 'Needs repair', '要補修')}
      title={text(`角色状态待补修 · ${count} 章`, `Character state repairs · ${count} ${pluralEn(count, 'chapter')}`, `人物状態の補修待ち · ${count}章`)}
      meta={meta}
      text={text}
      notes={notes}
    >
      {repairs.loadError && (
        <div className="run-card-buttons">
          <Button variant="secondary" size="sm" disabled={repairs.loading} onClick={() => void repairs.reload()}>
            {text('重新加载', 'Reload', '再読み込み')}
          </Button>
        </div>
      )}
      <label className="pi-field run-repair-model">
            <span>{text('本次补修模型', 'Model for repair', '今回の補修モデル')}</span>
            <select
              className="pi-input"
              aria-label={text('本次补修模型', 'Model for repair', '今回の補修モデル')}
              value={activeSelection}
              disabled={blocked || generationModels.length === 0}
              onChange={event => repairs.setSelectedModelId(event.target.value)}
            >
              <option value="">
                {defaultRouteName
                  ? text(`跟随定稿后处理默认模型（${defaultRouteName}）`, `Follow post-finalization default (${defaultRouteName})`, `定稿後処理の既定モデル（${defaultRouteName}）`)
                  : text('跟随定稿后处理默认模型', 'Follow post-finalization default', '定稿後処理の既定モデル')}
              </option>
              {generationModels.map(model => <option key={model.id} value={model.id}>{model.name || model.modelName}</option>)}
            </select>
          </label>
          <div className="run-card-buttons">
            {repairs.batchRunning ? (
              <Button variant="secondary" size="sm" disabled={repairs.pauseRequested} onClick={repairs.requestPause}>
                {repairs.pauseRequested ? text('本章完成后暂停…', 'Pausing after this chapter…', 'この章の完了後に一時停止…') : text('暂停补修', 'Pause repair', '補修を一時停止')}
              </Button>
            ) : confirmingAll ? (
              <InlineConfirm
                message={text(
                  `将全部 ${count} 章从待修清单移出，角色状态保持现状。`,
                  `Remove all ${count} ${pluralEn(count, 'chapter')} from the repair list; character states stay as they are.`,
                  `全${count}章を未補修一覧から外します。人物状態は現在のまま残ります。`,
                )}
                confirmLabel={text('确认全部已处理', 'Mark all handled', 'すべて処理済みにする')}
                cancelLabel={text('取消', 'Cancel', 'キャンセル')}
                onConfirm={() => { setConfirmingAll(false); void repairs.markAllHandled() }}
                onCancel={() => setConfirmingAll(false)}
                returnFocusRef={markAllRef}
              />
            ) : (
              <>
                <Button variant={primary && !workflowBusy ? 'primary' : 'secondary'} size="sm" disabled={blocked || !hasModel} onClick={() => void repairs.repairAll()}>
                  {text('一键补修全部', 'Repair all', 'すべて補修')}
                </Button>
                {count >= 2 && (
                  <Button ref={markAllRef} variant="text" size="sm" disabled={blocked} onClick={() => setConfirmingAll(true)}>
                    {text('全部标记已处理', 'Mark all handled', 'すべて処理済みにする')}
                  </Button>
                )}
              </>
            )}
          </div>
      <ul className="run-repair-list" aria-label={text('角色状态待补修章节', 'Chapters needing character state repair', '人物状態の補修待ち章')}>
        {repairs.records.map(record => <RepairRow key={record.finalizationId} record={record} repairs={repairs} busy={blocked} hasModel={hasModel} />)}
      </ul>
    </RecoveryShell>
  )
}
