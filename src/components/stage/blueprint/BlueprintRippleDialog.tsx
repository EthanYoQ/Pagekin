import { Fragment, useId, useMemo, useState } from 'react'
import { LoaderCircle, Lock, Sparkles } from 'lucide-react'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  MAX_BLUEPRINT_RIPPLE_CHAPTERS,
  type BlueprintRippleApplyItem,
  type BlueprintRippleChapterProposal,
  type BlueprintRippleField,
  type BlueprintRipplePatchResult,
} from '../../../shared/blueprint-ripple-patch'
import { globalEventBus } from '../../../shared/event-bus'
import { routeStageModel } from '../../../shared/model-stage-routing'
import { pluralEn } from '../../../shared/plural-en'
import type { ChapterBlueprint } from '../../../services/workflows/directory-workflow'
import { isGenerationModel, preferredGenerationModelId } from '../../../services/chapter-write-launch'
import { ipc } from '../../../services/ipc-client'
import { useLLMStore } from '../../../stores/llm-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { caughtFailure, failureText, resultFailure } from '../../../i18n/app-errors'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { Check } from '../../ui/Check'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'
import { FieldDiff } from '../shared/FieldDiff'
import { runBlueprintRipplePatch } from '../shared/run-targeted-patch'

export interface BlueprintRippleDialogProps {
  open: boolean
  onClose: () => void
  projectKey: string
  blueprints: readonly ChapterBlueprint[]
  initialStart: number
  initialEnd: number
  finalizedChapters: ReadonlySet<number>
  draftedChapters: ReadonlySet<number>
  unsavedChapterNumbers: ReadonlySet<number>
  onApplied: () => void
}

type ChapterApplyState = 'pending' | 'accepted' | 'stale'

const RIPPLE_FIELD_LABELS: Record<BlueprintRippleField, readonly [string, string, string]> = {
  title: ['标题', 'Title', 'タイトル'],
  role: ['定位', 'Role', '章の役割'],
  purpose: ['主角小目标', 'Protagonist goal', '主人公の小目標'],
  keyEvents: ['冲突与转折', 'Conflict and turn', '対立と転機'],
  suspenseHook: ['悬念钩子', 'Suspense hook', '次への引き'],
  startState: ['本章起点', 'Chapter start', 'この章の始まり'],
  endState: ['本章终点', 'Chapter end', 'この章の終わり'],
  mustAvoid: ['本章不要写', 'Keep out', 'この章で書かないこと'],
  povCharacter: ['视角人物', 'Point of view', '視点人物'],
  characters: ['出场人物', 'Characters', '登場人物'],
}

function formatFieldValue(
  field: BlueprintRippleField,
  value: string | readonly string[] | undefined,
  separator: string,
): string {
  if (field === 'characters') return Array.isArray(value) ? value.join(separator) : ''
  return typeof value === 'string' ? value : ''
}

export default function BlueprintRippleDialog(props: BlueprintRippleDialogProps) {
  const key = `${props.projectKey}:${props.open ? 'open' : 'closed'}:${props.initialStart}:${props.initialEnd}`
  return <BlueprintRippleDialogSession key={key} {...props} />
}

function BlueprintRippleDialogSession({
  open,
  onClose,
  projectKey,
  blueprints,
  initialStart,
  initialEnd,
  finalizedChapters,
  draftedChapters,
  unsavedChapterNumbers,
  onApplied,
}: BlueprintRippleDialogProps) {
  const text = useLocaleStore(s => s.text)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const planningModelId = useLLMStore(s => routeStageModel('planning', s).modelId)

  const chapterNumbers = useMemo(
    () => blueprints.map(item => item.chapterNumber).sort((left, right) => left - right),
    [blueprints],
  )
  const [startChapter, setStartChapter] = useState(initialStart)
  const [endChapter, setEndChapter] = useState(initialEnd)
  const [instruction, setInstruction] = useState('')
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  const [lockedChapters, setLockedChapters] = useState<ReadonlySet<number>>(() => new Set())
  const [lockedFields, setLockedFields] = useState<ReadonlySet<BlueprintRippleField>>(() => new Set())
  const [generating, setGenerating] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<BlueprintRipplePatchResult | null>(null)
  const [checkedChapters, setCheckedChapters] = useState<ReadonlySet<number>>(() => new Set())
  const [chapterStatus, setChapterStatus] = useState<Readonly<Record<number, ChapterApplyState>>>({})

  const ids = { start: useId(), end: useId(), model: useId(), instruction: useId() }
  const generationModels = models.filter(isGenerationModel)
  const effectiveModelId = selectedModel ?? preferredGenerationModelId(models, planningModelId)

  const rangeBlueprints = useMemo(
    () => blueprints.filter(item => item.chapterNumber >= startChapter && item.chapterNumber <= endChapter),
    [blueprints, startChapter, endChapter],
  )
  const rangeSpan = endChapter >= startChapter ? endChapter - startChapter + 1 : 0
  const rangeExceeded = rangeSpan > MAX_BLUEPRINT_RIPPLE_CHAPTERS || rangeBlueprints.length > MAX_BLUEPRINT_RIPPLE_CHAPTERS
  const unsavedInRange = useMemo(
    () => rangeBlueprints.map(item => item.chapterNumber).filter(chapter => unsavedChapterNumbers.has(chapter)),
    [rangeBlueprints, unsavedChapterNumbers],
  )
  const finalizedInRange = useMemo(
    () => rangeBlueprints.map(item => item.chapterNumber).filter(chapter => finalizedChapters.has(chapter)),
    [rangeBlueprints, finalizedChapters],
  )
  const editableInRange = useMemo(
    () => rangeBlueprints.map(item => item.chapterNumber).filter(chapter => !finalizedChapters.has(chapter)),
    [rangeBlueprints, finalizedChapters],
  )
  const allFinalized = rangeBlueprints.length > 0 && editableInRange.length === 0
  const allLocked = editableInRange.length > 0 && editableInRange.every(chapter => lockedChapters.has(chapter))

  const seamBefore = useMemo(
    () => blueprints.find(item => item.chapterNumber === startChapter - 1) ?? null,
    [blueprints, startChapter],
  )
  const seamAfter = useMemo(
    () => blueprints.find(item => item.chapterNumber === endChapter + 1) ?? null,
    [blueprints, endChapter],
  )

  const canGenerate = !generating
    && !applying
    && Boolean(effectiveModelId)
    && Boolean(instruction.trim())
    && rangeBlueprints.length > 0
    && !rangeExceeded
    && unsavedInRange.length === 0
    && !allFinalized
    && !allLocked

  const toggleLockedChapter = (chapterNumber: number) => {
    setLockedChapters(previous => {
      const next = new Set(previous)
      if (next.has(chapterNumber)) next.delete(chapterNumber)
      else next.add(chapterNumber)
      return next
    })
  }

  const toggleLockedField = (field: BlueprintRippleField) => {
    setLockedFields(previous => {
      const next = new Set(previous)
      if (next.has(field)) next.delete(field)
      else next.add(field)
      return next
    })
  }

  const handleRangeChange = (nextStart: number, nextEnd: number) => {
    const adjustedEnd = nextEnd < nextStart ? nextStart : nextEnd
    setStartChapter(nextStart)
    setEndChapter(adjustedEnd)
    setError(null)
  }

  const handleGenerate = async () => {
    if (!canGenerate) return
    setGenerating(true)
    setError(null)
    try {
      const nextResult = await runBlueprintRipplePatch({
        projectKey,
        startChapter,
        endChapter,
        instruction: instruction.trim(),
        allBlueprints: blueprints,
        finalizedChapters,
        lockedChapters,
        lockedFields,
        modelId: effectiveModelId,
      })
      setResult(nextResult)
      setCheckedChapters(new Set(nextResult.proposals.map(item => item.chapterNumber)))
      setChapterStatus(Object.fromEntries(nextResult.proposals.map(item => [item.chapterNumber, 'pending'])))
    } catch (caught) {
      setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
    } finally {
      setGenerating(false)
    }
  }

  const applyProposals = async (proposals: readonly BlueprintRippleChapterProposal[]) => {
    if (applying || proposals.length === 0) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    setApplying(true)
    setError(null)
    try {
      const items: BlueprintRippleApplyItem[] = proposals.map(proposal => ({
        chapterNumber: proposal.chapterNumber,
        baseBlueprintHash: proposal.baseBlueprintHash,
        patch: proposal.after,
      }))
      const response = await ipc.invokeWithProjectSession(session, 'db:blueprint-apply-ripple-patch', items, projectKey)
      if (!isProjectSessionCurrent(session)) return
      if (!response.success || !response.result) {
        setError(failureText(currentInterfaceLocale(), resultFailure(response)))
        return
      }
      const { appliedChapters, staleChapters } = response.result
      setChapterStatus(previous => {
        const next = { ...previous }
        for (const chapter of appliedChapters) next[chapter] = 'accepted'
        for (const chapter of staleChapters) next[chapter] = 'stale'
        return next
      })
      setCheckedChapters(previous => {
        const next = new Set(previous)
        for (const chapter of [...appliedChapters, ...staleChapters]) next.delete(chapter)
        return next
      })
      if (appliedChapters.length > 0) {
        globalEventBus.emit('REFRESH_RESOURCE', {
          resources: ['blueprints'],
          projectPath: projectKey,
          projectSession: session,
        })
        onApplied()
      }
    } catch (caught) {
      if (isProjectSessionCurrent(session)) {
        setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
      }
    } finally {
      if (isProjectSessionCurrent(session)) setApplying(false)
    }
  }

  const shiftToNextBatch = () => {
    const nextStart = chapterNumbers.find(chapter => chapter > endChapter)
    if (nextStart === undefined) return
    const maxEnd = Math.min(nextStart + 4, chapterNumbers.at(-1) ?? nextStart)
    const nextEnd = [...chapterNumbers].reverse().find(chapter => chapter <= maxEnd) ?? nextStart
    setStartChapter(nextStart)
    setEndChapter(nextEnd)
    setResult(null)
    setError(null)
    setCheckedChapters(new Set())
    setChapterStatus({})
  }

  const pendingProposals = result?.proposals.filter(proposal => (chapterStatus[proposal.chapterNumber] ?? 'pending') === 'pending') ?? []
  const selectedPending = pendingProposals.filter(proposal => checkedChapters.has(proposal.chapterNumber))
  const hasNextBatch = chapterNumbers.some(chapter => chapter > endChapter)
  const listSeparator = text('、', ', ', '、')
  const seamText = [
    seamBefore ? text(`第 ${seamBefore.chapterNumber} 章`, `Chapter ${seamBefore.chapterNumber}`, `第${seamBefore.chapterNumber}章`) : null,
    seamAfter ? text(`第 ${seamAfter.chapterNumber} 章`, `Chapter ${seamAfter.chapterNumber}`, `第${seamAfter.chapterNumber}章`) : null,
  ].filter(Boolean).join(listSeparator)

  return (
    <InkDialog
      open={open}
      onOpenChange={next => { if (!next && !generating && !applying) onClose() }}
      title={text('按指令局部微调蓝图', 'Ripple-patch blueprints', '指示でブループリントを部分調整')}
      description={text(
        `单次最多微调 ${MAX_BLUEPRINT_RIPPLE_CHAPTERS} 章，自动带入前后相邻章作为只读接缝锚点，确认差异后写入。`,
        `Adjust up to ${MAX_BLUEPRINT_RIPPLE_CHAPTERS} ${pluralEn(MAX_BLUEPRINT_RIPPLE_CHAPTERS, 'chapter')} per batch using adjacent chapters as read-only seam anchors. Review diffs before applying.`,
        `1回に最大${MAX_BLUEPRINT_RIPPLE_CHAPTERS}章まで調整できます。前後の章を読み取り専用の接続点として参照し、差分確認後に反映します。`,
      )}
      footer={result ? (
        <>
          <Button variant="text" disabled={applying} onClick={() => { setResult(null); setError(null) }}>
            {text('返回调整', 'Back', '条件を変更')}
          </Button>
          <Button variant="secondary" disabled={applying} onClick={onClose}>
            {text('关闭', 'Close', '閉じる')}
          </Button>
          {pendingProposals.length > 0 && (
            <Button
              variant="primary"
              disabled={applying || selectedPending.length === 0}
              aria-busy={applying || undefined}
              onClick={() => void applyProposals(selectedPending)}
            >
              {applying
                ? text('写入中…', 'Applying…', '適用中…')
                : text(
                  `全部接受已勾选（${selectedPending.length} 章）`,
                  `Apply ${selectedPending.length} selected ${pluralEn(selectedPending.length, 'chapter')}`,
                  `選択した${selectedPending.length}章をすべて適用`,
                )}
            </Button>
          )}
        </>
      ) : (
        <>
          <Button variant="secondary" disabled={generating} onClick={onClose}>
            {text('取消', 'Cancel', 'キャンセル')}
          </Button>
          <Button
            variant="primary"
            disabled={!canGenerate}
            aria-busy={generating || undefined}
            onClick={() => void handleGenerate()}
          >
            {generating
              ? <LoaderCircle size={14} className="stage-update-spin" aria-hidden="true" />
              : <Sparkles size={14} aria-hidden="true" />}
            {generating ? text('生成微调预览中…', 'Generating preview…', 'プレビュー生成中…') : text('生成微调预览', 'Generate preview', 'プレビュー生成')}
          </Button>
        </>
      )}
    >
      <div className="stage-ripple">
        {!result ? (
          <div className="stage-ripple-config">
            <div className="stage-ripple-range-row">
              <div className="pi-field">
                <label htmlFor={ids.start}>{text('起始章', 'From chapter', '開始章')}</label>
                <select
                  id={ids.start}
                  className="pi-input"
                  value={startChapter}
                  disabled={generating}
                  onChange={event => handleRangeChange(Number(event.target.value), endChapter)}
                >
                  {chapterNumbers.map(chapter => (
                    <option key={chapter} value={chapter}>
                      {text(`第 ${chapter} 章`, `Chapter ${chapter}`, `第${chapter}章`)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="pi-field">
                <label htmlFor={ids.end}>{text('结束章', 'To chapter', '終了章')}</label>
                <select
                  id={ids.end}
                  className="pi-input"
                  value={endChapter}
                  disabled={generating}
                  onChange={event => handleRangeChange(startChapter, Number(event.target.value))}
                >
                  {chapterNumbers.filter(chapter => chapter >= startChapter).map(chapter => (
                    <option key={chapter} value={chapter}>
                      {text(`第 ${chapter} 章`, `Chapter ${chapter}`, `第${chapter}章`)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="pi-field">
                <label htmlFor={ids.model}>{text('本次模型', 'Model for this run', '今回使うモデル')}</label>
                <select
                  id={ids.model}
                  className="pi-input"
                  value={effectiveModelId ?? ''}
                  disabled={generating || generationModels.length === 0}
                  onChange={event => setSelectedModel(event.target.value || null)}
                >
                  <option value="" disabled>{text('请选择 AI 模型', 'Select an AI model', 'AIモデルを選択')}</option>
                  {generationModels.map(model => (
                    <option key={model.id} value={model.id}>
                      {model.name || model.modelName}{model.id === defaultModelId ? text('（默认）', ' (default)', '（デフォルト）') : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="stage-ripple-meta">
              <span>
                {text(
                  `本次共 ${rangeBlueprints.length} 章（上限 ${MAX_BLUEPRINT_RIPPLE_CHAPTERS} 章）`,
                  `${rangeBlueprints.length} ${pluralEn(rangeBlueprints.length, 'chapter')} selected (max ${MAX_BLUEPRINT_RIPPLE_CHAPTERS})`,
                  `選択中：${rangeBlueprints.length}章（上限${MAX_BLUEPRINT_RIPPLE_CHAPTERS}章）`,
                )}
              </span>
              {seamText && (
                <span>
                  {text(`只读接缝锚点：${seamText}`, `Read-only seam anchors: ${seamText}`, `読み取り専用の接続点：${seamText}`)}
                </span>
              )}
            </div>

            {rangeExceeded && (
              <Notice
                tone="warn"
                title={text(`区间超过 ${MAX_BLUEPRINT_RIPPLE_CHAPTERS} 章上限`, `Range exceeds the ${MAX_BLUEPRINT_RIPPLE_CHAPTERS}-chapter limit`, `${MAX_BLUEPRINT_RIPPLE_CHAPTERS}章の上限を超えています`)}
              >
                {text('请缩小起始与结束章范围，或分批顺延微调。', 'Narrow the range or adjust in batches.', '範囲を狭めるか、複数回に分けて調整してください。')}
              </Notice>
            )}

            {unsavedInRange.length > 0 && (
              <Notice
                tone="warn"
                title={text('区间内有未保存蓝图草稿', 'Unsaved blueprint edits in range', '選択範囲に未保存のブループリントがあります')}
              >
                {text(
                  `第 ${unsavedInRange.join('、')} 章有未保存修改，请先保存或放弃后再微调。`,
                  `Save or discard unsaved changes in ${pluralEn(unsavedInRange.length, 'chapter')} ${unsavedInRange.join(', ')} first.`,
                  `第${unsavedInRange.join('、')}章の未保存変更を先に保存または破棄してください。`,
                )}
              </Notice>
            )}

            {allFinalized && (
              <Notice
                tone="warn"
                title={text('所选区间全部已定稿', 'All chapters in range are finalized', '選択範囲の章はすべて定稿済みです')}
              >
                {text('已定稿章蓝图只读，请调整区间或先重开定稿。', 'Finalized chapters are read-only. Pick another range or reopen first.', '定稿済みの章は変更できません。範囲を変えるか、先に定稿を再開してください。')}
              </Notice>
            )}

            {!allFinalized && finalizedInRange.length > 0 && (
              <Notice
                tone="info"
                title={text(
                  `第 ${finalizedInRange.join('、')} 章已定稿，将自动作为只读锚点`,
                  `Finalized ${pluralEn(finalizedInRange.length, 'chapter')} ${finalizedInRange.join(', ')} kept read-only`,
                  `定稿済みの第${finalizedInRange.join('、')}章は読み取り専用として保持します`,
                )}
              />
            )}

            <div className="pi-field">
              <label htmlFor={ids.instruction}>{text('微调指令', 'Adjustment instruction', '調整の指示')}</label>
              <textarea
                id={ids.instruction}
                className="pi-input stage-ripple-instruction"
                rows={3}
                value={instruction}
                disabled={generating}
                placeholder={text(
                  '用一句话说明希望怎么改，如：把第 11 章暴露身份推迟到第 15 章，并补齐中间铺垫',
                  'Describe the change in one sentence, e.g. delay the identity reveal from ch. 11 to ch. 15 and add setup',
                  '1文で指示を書いてください（例：第11章の正体発覚を第15章へ遅らせ、途中の伏線を補う）',
                )}
                onChange={event => setInstruction(event.target.value)}
              />
            </div>

            {editableInRange.length > 1 && (
              <div className="stage-ripple-locks">
                <span className="stage-ripple-lock-title">
                  <Lock size={12} aria-hidden="true" />
                  {text('锁定不改的章（可选）', 'Lock chapters (optional)', '変更しない章を固定（任意）')}
                </span>
                <div className="stage-ripple-chips">
                  {editableInRange.map(chapter => (
                    <Check
                      key={chapter}
                      checked={lockedChapters.has(chapter)}
                      disabled={generating}
                      onChange={() => toggleLockedChapter(chapter)}
                      label={text(`第 ${chapter} 章`, `Ch. ${chapter}`, `第${chapter}章`)}
                    />
                  ))}
                </div>
              </div>
            )}

            <div className="stage-ripple-locks">
              <span className="stage-ripple-lock-title">
                <Lock size={12} aria-hidden="true" />
                {text('锁定不改的字段（可选）', 'Lock fields (optional)', '変更しない項目を固定（任意）')}
              </span>
              <div className="stage-ripple-chips">
                {BLUEPRINT_RIPPLE_FIELDS.map(field => (
                  <Check
                    key={field}
                    checked={lockedFields.has(field)}
                    disabled={generating}
                    onChange={() => toggleLockedField(field)}
                    label={text(...RIPPLE_FIELD_LABELS[field])}
                  />
                ))}
              </div>
            </div>

            {error && <p className="stage-ripple-error" role="alert">{error}</p>}
          </div>
        ) : (
          <div className="stage-ripple-preview">
            {result.downstreamImpactWarning && (
              <Notice
                tone="warn"
                title={text('越界衔接提醒', 'Downstream continuity warning', '後続章への影響注意')}
                actions={hasNextBatch ? (
                  <Button variant="secondary" size="sm" disabled={applying} onClick={shiftToNextBatch}>
                    {text('顺延微调下一批', 'Patch next batch', '次の範囲を続けて調整')}
                  </Button>
                ) : undefined}
              >
                {result.downstreamImpactWarning}
              </Notice>
            )}

            {error && <p className="stage-ripple-error" role="alert">{error}</p>}

            {result.proposals.length === 0 ? (
              <Notice
                tone="ok"
                title={text('本区间无需改动', 'No changes needed in this range', 'この範囲で変更は必要ありません')}
              >
                {text('现有蓝图已满足指令，未改动任何字段。', 'Existing blueprints already satisfy your instruction.', '既存のブループリントがすでに指示を満たしているため、変更はありません。')}
              </Notice>
            ) : (
              <ul className="stage-ripple-list">
                {result.proposals.map(proposal => {
                  const status = chapterStatus[proposal.chapterNumber] ?? 'pending'
                  const changedFields = BLUEPRINT_RIPPLE_FIELDS.filter(field => proposal.after[field] !== undefined)
                  const hasDraft = draftedChapters.has(proposal.chapterNumber)
                  return (
                    <li key={proposal.chapterNumber} className="stage-ripple-card" data-status={status}>
                      <div className="stage-ripple-card-head">
                        {status === 'pending' ? (
                          <Check
                            checked={checkedChapters.has(proposal.chapterNumber)}
                            disabled={applying}
                            onChange={checked => setCheckedChapters(previous => {
                              const next = new Set(previous)
                              if (checked) next.add(proposal.chapterNumber)
                              else next.delete(proposal.chapterNumber)
                              return next
                            })}
                            label={text(`第 ${proposal.chapterNumber} 章`, `Chapter ${proposal.chapterNumber}`, `第${proposal.chapterNumber}章`)}
                          />
                        ) : (
                          <h3 className="stage-ripple-card-title">
                            {text(`第 ${proposal.chapterNumber} 章`, `Chapter ${proposal.chapterNumber}`, `第${proposal.chapterNumber}章`)}
                          </h3>
                        )}
                        {status === 'pending' && (
                          <Button variant="secondary" size="sm" disabled={applying} onClick={() => void applyProposals([proposal])}>
                            {text('接受本章', 'Accept chapter', 'この章を適用')}
                          </Button>
                        )}
                      </div>

                      {proposal.reason && <p className="stage-ripple-reason">{proposal.reason}</p>}

                      <dl className="stage-ripple-fields" aria-label={text('改动对比', 'Changes', '変更の比較')}>
                        {changedFields.map(field => (
                          <Fragment key={field}>
                            <dt>{text(...RIPPLE_FIELD_LABELS[field])}</dt>
                            <dd>
                              <FieldDiff
                                before={formatFieldValue(field, proposal.before[field], listSeparator)}
                                after={formatFieldValue(field, proposal.after[field], listSeparator)}
                              />
                            </dd>
                          </Fragment>
                        ))}
                      </dl>

                      {hasDraft && status === 'pending' && (
                        <p className="stage-ripple-note">
                          {text(
                            `第 ${proposal.chapterNumber} 章已有草稿，蓝图改了正文不会跟着变。`,
                            `Chapter ${proposal.chapterNumber} already has a draft. Changing the blueprint does not change it.`,
                            `第${proposal.chapterNumber}章にはすでに草稿があり、ブループリントを変更しても本文は変わりません。`,
                          )}
                        </p>
                      )}

                      {status === 'accepted' && (
                        <p className="stage-ripple-status" data-tone="ok" role="status">
                          {text('已接受，蓝图已更新。', 'Accepted. The blueprint is updated.', '適用しました。ブループリントを更新しました。')}
                        </p>
                      )}

                      {status === 'stale' && (
                        <p className="stage-ripple-status" data-tone="warn" role="status">
                          {text('蓝图已变动，未写入。请重新生成。', 'Blueprint changed before applying. Regenerate.', '適用前にブループリントが変わったため未反映です。再生成してください。')}
                        </p>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </InkDialog>
  )
}
