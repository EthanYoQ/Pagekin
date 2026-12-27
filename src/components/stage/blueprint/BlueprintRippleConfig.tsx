import { useId } from 'react'
import { ChevronRight } from 'lucide-react'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  MAX_BLUEPRINT_RIPPLE_CHAPTERS,
  type BlueprintRippleField,
} from '../../../shared/blueprint-ripple-patch'
import { pluralEn } from '../../../shared/plural-en'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { Check } from '../../ui/Check'
import { Notice } from '../../ui/Notice'
import { StageModelSelect, type StageModelOption } from '../shared/StageModelSelect'
import { RIPPLE_FIELD_LABELS } from './blueprint-ripple-labels'

export interface BlueprintRippleConfigProps {
  chapterNumbers: readonly number[]
  startChapter: number
  endChapter: number
  rangeCount: number
  seamText: string
  rangeExceeded: boolean
  unsavedInRange: readonly number[]
  finalizedInRange: readonly number[]
  editableInRange: readonly number[]
  allFinalized: boolean
  allChaptersLocked: boolean
  allFieldsLocked: boolean
  targetField: BlueprintRippleField | null
  instruction: string
  effectiveModelId: string | null
  generationModels: readonly StageModelOption[]
  defaultModelId: string | null
  lockedChapters: ReadonlySet<number>
  lockedFields: ReadonlySet<BlueprintRippleField>
  generating: boolean
  error: string | null
  savedDraftSummary?: { startChapter: number; endChapter: number; pendingCount: number } | null
  onResumeSavedDraft?: () => void
  onRangeChange: (start: number, end: number) => void
  onModelChange: (modelId: string | null) => void
  onTargetFieldChange: (field: BlueprintRippleField | null) => void
  onInstructionChange: (value: string) => void
  onToggleLockedChapter: (chapterNumber: number) => void
  onToggleLockedField: (field: BlueprintRippleField) => void
}

export function BlueprintRippleConfig({
  chapterNumbers,
  startChapter,
  endChapter,
  rangeCount,
  seamText,
  rangeExceeded,
  unsavedInRange,
  finalizedInRange,
  editableInRange,
  allFinalized,
  allChaptersLocked,
  allFieldsLocked,
  targetField,
  instruction,
  effectiveModelId,
  generationModels,
  defaultModelId,
  lockedChapters,
  lockedFields,
  generating,
  error,
  savedDraftSummary,
  onResumeSavedDraft,
  onRangeChange,
  onModelChange,
  onTargetFieldChange,
  onInstructionChange,
  onToggleLockedChapter,
  onToggleLockedField,
}: BlueprintRippleConfigProps) {
  const text = useLocaleStore(s => s.text)
  const ids = { start: useId(), end: useId(), model: useId(), targetField: useId(), instruction: useId() }
  const targetFieldLabel = targetField ? text(...RIPPLE_FIELD_LABELS[targetField]) : null
  const showLocks = editableInRange.length > 1 || !targetField

  const metaParts = [
    text(
      `共 ${rangeCount} 章，最多 ${MAX_BLUEPRINT_RIPPLE_CHAPTERS} 章`,
      `${rangeCount} ${pluralEn(rangeCount, 'chapter')}, max ${MAX_BLUEPRINT_RIPPLE_CHAPTERS}`,
      `全${rangeCount}章（最大${MAX_BLUEPRINT_RIPPLE_CHAPTERS}章）`,
    ),
    seamText
      ? text(`${seamText}只作衔接参考，不会改动`, `${seamText} used only for continuity`, `${seamText}は接続参照のみで変更しません`)
      : '',
    targetFieldLabel
      ? text(`仅微调「${targetFieldLabel}」，其余字段保持原样`, `Only “${targetFieldLabel}” will change`, `「${targetFieldLabel}」のみ調整します`)
      : '',
  ].filter(Boolean)

  const rangeHint = `${metaParts.join(text('；', '; ', '；'))}${text('。', '.', '。')}`

  return (
    <div className="stage-ripple-config">
      {savedDraftSummary && onResumeSavedDraft && (
        <Notice
          tone="info"
          title={savedDraftSummary.startChapter === savedDraftSummary.endChapter
            ? text(
                `已有待确认的微调提案（第 ${savedDraftSummary.startChapter} 章）`,
                `An unapplied proposal is saved (Chapter ${savedDraftSummary.startChapter})`,
                `未適用の調整提案があります（第${savedDraftSummary.startChapter}章）`,
              )
            : text(
                `已有待确认的微调提案（第 ${savedDraftSummary.startChapter}–${savedDraftSummary.endChapter} 章，待确认 ${savedDraftSummary.pendingCount} 章）`,
                `An unapplied proposal is saved (Chapters ${savedDraftSummary.startChapter}–${savedDraftSummary.endChapter}, ${savedDraftSummary.pendingCount} pending)`,
                `未適用の調整提案があります（第${savedDraftSummary.startChapter}〜${savedDraftSummary.endChapter}章、未確認${savedDraftSummary.pendingCount}章）`,
              )}
          actions={(
            <Button variant="secondary" size="sm" disabled={generating} onClick={onResumeSavedDraft}>
              {text('查看原提案', 'View saved proposal', '元の提案を見る')}
            </Button>
          )}
        >
          {text(
            '取消或生成无改动时不会清除原提案；仅当本次生成出新的有效改动时才会替换它。',
            'Cancelling or generating zero changes keeps your saved proposal; only new non-empty changes replace it.',
            'キャンセルや変更なしの場合は元の提案を保持します。新しい有効な変更が生成されたときだけ置き換わります。',
          )}
        </Notice>
      )}

      <div className="stage-ripple-range-row">
        <div className="pi-field">
          <label htmlFor={ids.start}>{text('起始章', 'From chapter', '開始章')}</label>
          <select
            id={ids.start}
            className="pi-input"
            value={startChapter}
            disabled={generating}
            onChange={event => onRangeChange(Number(event.target.value), endChapter)}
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
            onChange={event => onRangeChange(startChapter, Number(event.target.value))}
          >
            {chapterNumbers.filter(chapter => chapter >= startChapter).map(chapter => (
              <option key={chapter} value={chapter}>
                {text(`第 ${chapter} 章`, `Chapter ${chapter}`, `第${chapter}章`)}
              </option>
            ))}
          </select>
        </div>
      </div>

      <p className="stage-ripple-meta">{rangeHint}</p>

      <StageModelSelect
        id={ids.model}
        value={effectiveModelId}
        models={generationModels}
        defaultModelId={defaultModelId}
        disabled={generating}
        onChange={onModelChange}
      />

      <div className="pi-field">
        <label htmlFor={ids.targetField}>{text('目标字段', 'Target field', '対象項目')}</label>
        <select
          id={ids.targetField}
          className="pi-input"
          value={targetField ?? ''}
          disabled={generating}
          onChange={event => {
            const value = event.target.value
            onTargetFieldChange(value ? (value as BlueprintRippleField) : null)
          }}
        >
          <option value="">{text('全部未锁定字段', 'All unlocked fields', '固定以外のすべての項目')}</option>
          {BLUEPRINT_RIPPLE_FIELDS.map(field => (
            <option key={field} value={field}>{text(...RIPPLE_FIELD_LABELS[field])}</option>
          ))}
        </select>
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
          {text('已定稿章蓝图只读，请调整区间避开已定稿章。', 'Finalized chapters are read-only. Adjust the range to avoid finalized chapters.', '定稿済みの章のブループリントは読み取り専用です。定稿済みの章を避けて範囲を調整してください。')}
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

      {allChaptersLocked && (
        <Notice
          tone="warn"
          title={text('区间内可编辑章已全部锁定', 'All editable chapters in range are locked', '選択範囲の編集可能な章がすべて固定されています')}
        >
          {text('请至少取消锁定一章后再生成微调预览。', 'Unlock at least one chapter before generating a preview.', 'プレビューを生成する前に、少なくとも1章の固定を解除してください。')}
        </Notice>
      )}

      {allFieldsLocked && (
        <Notice
          tone="warn"
          title={text('所有可微调字段已全部锁定', 'All patchable fields are locked', '調整可能な項目がすべて固定されています')}
        >
          {text('请至少取消锁定一个字段后再生成微调预览。', 'Unlock at least one field before generating a preview.', 'プレビューを生成する前に、少なくとも1項目の固定を解除してください。')}
        </Notice>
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
          onChange={event => onInstructionChange(event.target.value)}
        />
      </div>

      {showLocks && (
        <details className="stage-write-more stage-ripple-locks-details">
          <summary>
            <ChevronRight size={14} aria-hidden="true" />
            {text('锁定不改的章节或字段（可选）', 'Lock chapters or fields (optional)', '変更しない章や項目を固定（任意）')}
          </summary>
          <div className="stage-ripple-locks-body">
            {editableInRange.length > 1 && (
              <div className="stage-ripple-lock-group">
                <span className="stage-ripple-lock-title">
                  {text('锁定不改的章', 'Lock chapters', '変更しない章')}
                </span>
                <div className="stage-ripple-chips">
                  {editableInRange.map(chapter => (
                    <Check
                      key={chapter}
                      checked={lockedChapters.has(chapter)}
                      disabled={generating}
                      onChange={() => onToggleLockedChapter(chapter)}
                      label={text(`第 ${chapter} 章`, `Ch. ${chapter}`, `第${chapter}章`)}
                    />
                  ))}
                </div>
              </div>
            )}

            {!targetField && (
              <div className="stage-ripple-lock-group stage-ripple-locks">
                <span className="stage-ripple-lock-title">
                  {text('锁定不改的字段', 'Lock fields', '変更しない項目')}
                </span>
                <div className="stage-ripple-fields-grid">
                  {BLUEPRINT_RIPPLE_FIELDS.map(field => (
                    <Check
                      key={field}
                      checked={lockedFields.has(field)}
                      disabled={generating}
                      onChange={() => onToggleLockedField(field)}
                      label={text(...RIPPLE_FIELD_LABELS[field])}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </details>
      )}

      {error && <p className="stage-ripple-error" role="alert">{error}</p>}
    </div>
  )
}
