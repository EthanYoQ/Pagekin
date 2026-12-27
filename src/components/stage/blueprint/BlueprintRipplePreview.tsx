import { Fragment, useEffect, useRef, type RefObject } from 'react'
import {
  changedFieldsOfRippleProposal,
  type BlueprintRippleChapterProposal,
  type BlueprintRippleField,
  type BlueprintRipplePatchResult,
} from '../../../shared/blueprint-ripple-patch'
import { pluralEn } from '../../../shared/plural-en'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { Check } from '../../ui/Check'
import { InlineConfirm } from '../../ui/InlineConfirm'
import { Notice } from '../../ui/Notice'
import { FieldDiff } from '../shared/FieldDiff'
import { RIPPLE_FIELD_LABELS } from './blueprint-ripple-labels'

export type ChapterApplyState = 'pending' | 'accepted' | 'stale'

export interface BlueprintRipplePreviewProps {
  result: BlueprintRipplePatchResult
  chapterStatus: Readonly<Record<number, ChapterApplyState>>
  checkedFieldsByChapter: Readonly<Record<number, readonly BlueprintRippleField[]>>
  appliedFieldsByChapter: Readonly<Record<number, readonly BlueprintRippleField[]>>
  draftedChapters: ReadonlySet<number>
  unsavedChapters: ReadonlySet<number>
  liveChangedChapters: ReadonlySet<number>
  initialFocusTarget: { chapterNumber: number; field: BlueprintRippleField } | null
  confirmingDiscard: boolean
  discardTriggerRef: RefObject<HTMLButtonElement | null>
  hasNextBatch: boolean
  applying: boolean
  error: string | null
  listSeparator: string
  onToggleChapter: (chapterNumber: number, checked: boolean) => void
  onToggleField: (chapterNumber: number, field: BlueprintRippleField, checked: boolean) => void
  onFocusField: (chapterNumber: number, field: BlueprintRippleField) => void
  onApplyOne: (proposal: BlueprintRippleChapterProposal) => void
  onShiftNextBatch: () => void
  onConfirmDiscard: () => void
  onCancelDiscard: () => void
}

function formatFieldValue(
  field: BlueprintRippleField,
  value: string | readonly string[] | undefined,
  separator: string,
): string {
  if (field === 'characters') return Array.isArray(value) ? value.join(separator) : ''
  return typeof value === 'string' ? value : ''
}

function EmptyProposalsNotice({ result }: { result: BlueprintRipplePatchResult }) {
  const text = useLocaleStore(s => s.text)
  const hasDiscardedEdits = result.droppedChapters > 0 || result.invalidFieldsDropped > 0
  if (hasDiscardedEdits) {
    return (
      <Notice
        tone="warn"
        title={text('AI 返回了无效或受保护的改动，已全部忽略', 'Invalid or protected AI edits were discarded', '無効または保護対象の変更のみだったため破棄しました')}
      >
        {text(
          '仅涉及只读、锁定或无效字段。请调整锁定或重试。',
          'The reply only targeted read-only, locked, or invalid fields. Adjust locks or try again.',
          '読み取り専用・固定済み・無効な項目のみでした。固定設定を見直すか再試行してください。',
        )}
      </Notice>
    )
  }
  return (
    <Notice
      tone="ok"
      title={text('本区间无需改动', 'No changes needed in this range', 'この範囲で変更は必要ありません')}
    >
      {text('现有蓝图已满足指令，未改动任何字段。', 'Existing blueprints already satisfy your instruction.', '既存のブループリントがすでに指示を満たしているため、変更はありません。')}
    </Notice>
  )
}

function PartialDiscardedNotice() {
  const text = useLocaleStore(s => s.text)
  return (
    <Notice
      tone="warn"
      title={text(
        '已自动忽略部分无效或受保护的改动',
        'Some invalid or protected AI edits were ignored',
        '無効または保護対象の一部の変更を無視しました',
      )}
    >
      {text(
        '已过滤只读、锁定或无效改动，以下仅展示剩余有效建议。',
        'Some chapters or fields were filtered out because they are read-only, locked, or invalid. Remaining valid proposals are shown below.',
        '読み取り専用・固定済み・形式無効の章や項目を除外しました。残りの有効な提案のみ下に表示しています。',
      )}
    </Notice>
  )
}

function ProposalCard({
  proposal,
  status,
  checkedFields,
  appliedFields,
  hasDraft,
  isUnsaved,
  isLiveChanged,
  focusField,
  applying,
  listSeparator,
  onToggleChapter,
  onToggleField,
  onFocusField,
  onApplyOne,
}: {
  proposal: BlueprintRippleChapterProposal
  status: ChapterApplyState
  checkedFields: readonly BlueprintRippleField[]
  appliedFields: readonly BlueprintRippleField[] | undefined
  hasDraft: boolean
  isUnsaved: boolean
  isLiveChanged: boolean
  focusField: BlueprintRippleField | null
  applying: boolean
  listSeparator: string
  onToggleChapter: (checked: boolean) => void
  onToggleField: (field: BlueprintRippleField, checked: boolean) => void
  onFocusField: (field: BlueprintRippleField) => void
  onApplyOne: () => void
}) {
  const text = useLocaleStore(s => s.text)
  const focusedRef = useRef<HTMLInputElement | null>(null)
  const restoredFocusRef = useRef(false)
  const changedFields = changedFieldsOfRippleProposal(proposal)
  const checkedSet = new Set(checkedFields)
  const selectedCount = changedFields.filter(field => checkedSet.has(field)).length
  const allChecked = changedFields.length > 0 && selectedCount === changedFields.length
  const indeterminate = selectedCount > 0 && selectedCount < changedFields.length
  const chapterHeading = text(`第 ${proposal.chapterNumber} 章`, `Chapter ${proposal.chapterNumber}`, `第${proposal.chapterNumber}章`)
  const appliedCount = appliedFields?.length ?? changedFields.length
  const partialAccepted = status === 'accepted' && appliedCount < changedFields.length

  useEffect(() => {
    if (!focusField || restoredFocusRef.current || status !== 'pending') return
    if (focusedRef.current) {
      restoredFocusRef.current = true
      focusedRef.current.focus()
    }
  }, [focusField, status])

  return (
    <li className="stage-ripple-card" data-status={status}>
      <div className="stage-ripple-card-head">
        <div className="stage-ripple-card-head-main">
          {status === 'pending' ? (
            <Check
              checked={allChecked}
              indeterminate={indeterminate}
              disabled={applying || isUnsaved}
              onChange={onToggleChapter}
              label={chapterHeading}
            />
          ) : (
            <h3 className="stage-ripple-card-title">{chapterHeading}</h3>
          )}
          {status === 'pending' && changedFields.length > 1 && (
            <span className="stage-ripple-card-count">
              {text(
                `已选 ${selectedCount} / ${changedFields.length} 项`,
                `${selectedCount} / ${changedFields.length} selected`,
                `${selectedCount} / ${changedFields.length}項目を選択`,
              )}
            </span>
          )}
        </div>
        {status === 'pending' && (
          <Button
            variant="secondary"
            size="sm"
            disabled={applying || selectedCount === 0 || isUnsaved}
            onClick={onApplyOne}
          >
            {text('接受本章', 'Accept chapter', 'この章を適用')}
          </Button>
        )}
      </div>

      {proposal.reason && <p className="stage-ripple-reason">{proposal.reason}</p>}

      <dl className="stage-ripple-fields" aria-label={text('改动对比', 'Changes', '変更の比較')}>
        {changedFields.map(field => {
          const fieldLabel = text(...RIPPLE_FIELD_LABELS[field])
          const isFieldChecked = checkedSet.has(field)
          const wasSkipped = status === 'accepted' && appliedFields !== undefined && !appliedFields.includes(field)
          return (
            <Fragment key={field}>
              <dt>
                {status === 'pending' ? (
                  <Check
                    checked={isFieldChecked}
                    disabled={applying || isUnsaved}
                    inputRef={focusField === field ? focusedRef : undefined}
                    onFocus={() => onFocusField(field)}
                    onChange={checked => onToggleField(field, checked)}
                    label={fieldLabel}
                  />
                ) : (
                  <span className="stage-ripple-field-label">
                    {fieldLabel}
                    {wasSkipped && (
                      <span className="stage-ripple-field-skipped">
                        {text('未勾选', 'Skipped', '未選択')}
                      </span>
                    )}
                  </span>
                )}
              </dt>
              <dd data-unchecked={status === 'pending' && !isFieldChecked ? 'true' : undefined}>
                <FieldDiff
                  before={formatFieldValue(field, proposal.before[field], listSeparator)}
                  after={formatFieldValue(field, proposal.after[field], listSeparator)}
                />
              </dd>
            </Fragment>
          )
        })}
      </dl>

      {isUnsaved && status === 'pending' && (
        <p className="stage-ripple-note" role="alert">
          {text(
            `第 ${proposal.chapterNumber} 章有未保存的蓝图修改，请先保存或放弃后再应用提案。`,
            `Chapter ${proposal.chapterNumber} has unsaved blueprint edits. Save or discard them before applying this proposal.`,
            `第${proposal.chapterNumber}章には未保存のブループリント変更があります。先に保存または破棄してから適用してください。`,
          )}
        </p>
      )}

      {!isUnsaved && isLiveChanged && status === 'pending' && (
        <p className="stage-ripple-note">
          {text(
            `第 ${proposal.chapterNumber} 章蓝图在生成预览后已有变动，应用时将跳过以避免覆盖。`,
            `Chapter ${proposal.chapterNumber} changed after this preview was generated and will be skipped to avoid overwriting.`,
            `第${proposal.chapterNumber}章はプレビュー生成後に変更されたため、上書き防止のため適用時にスキップされます。`,
          )}
        </p>
      )}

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
          {partialAccepted
            ? text(
                `已接受 ${appliedCount} / ${changedFields.length} 项改动，蓝图已更新。`,
                `Accepted ${appliedCount} of ${changedFields.length} ${pluralEn(changedFields.length, 'field change')}. The blueprint is updated.`,
                `${appliedCount} / ${changedFields.length}項目の変更を適用しました。ブループリントを更新しました。`,
              )
            : text('已接受，蓝图已更新。', 'Accepted. The blueprint is updated.', '適用しました。ブループリントを更新しました。')}
        </p>
      )}

      {status === 'stale' && (
        <p className="stage-ripple-status" data-tone="warn" role="status">
          {text('蓝图已变动，未写入。请重新生成。', 'Blueprint changed before applying. Regenerate.', '適用前にブループリントが変わったため未反映です。再生成してください。')}
        </p>
      )}
    </li>
  )
}

export function BlueprintRipplePreview({
  result,
  chapterStatus,
  checkedFieldsByChapter,
  appliedFieldsByChapter,
  draftedChapters,
  unsavedChapters,
  liveChangedChapters,
  initialFocusTarget,
  confirmingDiscard,
  discardTriggerRef,
  hasNextBatch,
  applying,
  error,
  listSeparator,
  onToggleChapter,
  onToggleField,
  onFocusField,
  onApplyOne,
  onShiftNextBatch,
  onConfirmDiscard,
  onCancelDiscard,
}: BlueprintRipplePreviewProps) {
  const text = useLocaleStore(s => s.text)
  const hasDiscardedEdits = result.droppedChapters > 0 || result.invalidFieldsDropped > 0
  const nextBatchAction = hasNextBatch ? (
    <Button variant="secondary" size="sm" disabled={applying} onClick={onShiftNextBatch}>
      {text('顺延微调下一批', 'Patch next batch', '次の範囲を続けて調整')}
    </Button>
  ) : undefined

  return (
    <div className="stage-ripple-preview">
      {confirmingDiscard && (
        <InlineConfirm
          message={text(
            '放弃后这份未应用的蓝图微调提案将清空。',
            'Discarding clears this unapplied blueprint patch proposal.',
            '破棄すると、この未適用のブループリント調整提案は消去されます。',
          )}
          cancelLabel={text('保留', 'Keep', '残す')}
          confirmLabel={text('放弃提案', 'Discard proposal', '提案を破棄')}
          onConfirm={onConfirmDiscard}
          onCancel={onCancelDiscard}
          returnFocusRef={discardTriggerRef}
        />
      )}

      {result.downstreamImpactWarning && (
        <Notice
          tone="warn"
          title={text('越界衔接提醒', 'Downstream continuity warning', '後続章への影響注意')}
          actions={nextBatchAction}
        >
          {result.downstreamImpactWarning}
        </Notice>
      )}

      {!result.downstreamImpactWarning && nextBatchAction && (
        <div className="stage-ripple-next-bar">
          <span className="stage-ripple-next-hint">
            {text(
              '当前区间后仍有后续章节，可顺延继续微调下一批。',
              'More chapters follow this range. Continue to the next batch when ready.',
              'この範囲の後にも章があります。続けて次の範囲を調整できます。',
            )}
          </span>
          {nextBatchAction}
        </div>
      )}

      {error && <p className="stage-ripple-error" role="alert">{error}</p>}

      {result.proposals.length === 0 ? (
        <EmptyProposalsNotice result={result} />
      ) : (
        <>
          {hasDiscardedEdits && <PartialDiscardedNotice />}
          <ul className="stage-ripple-list">
            {result.proposals.map(proposal => (
              <ProposalCard
                key={proposal.chapterNumber}
                proposal={proposal}
                status={chapterStatus[proposal.chapterNumber] ?? 'pending'}
                checkedFields={checkedFieldsByChapter[proposal.chapterNumber] ?? []}
                appliedFields={appliedFieldsByChapter[proposal.chapterNumber]}
                hasDraft={draftedChapters.has(proposal.chapterNumber)}
                isUnsaved={unsavedChapters.has(proposal.chapterNumber)}
                isLiveChanged={liveChangedChapters.has(proposal.chapterNumber)}
                focusField={
                  initialFocusTarget?.chapterNumber === proposal.chapterNumber
                    ? initialFocusTarget.field
                    : null
                }
                applying={applying}
                listSeparator={listSeparator}
                onToggleChapter={checked => onToggleChapter(proposal.chapterNumber, checked)}
                onToggleField={(field, checked) => onToggleField(proposal.chapterNumber, field, checked)}
                onFocusField={field => onFocusField(proposal.chapterNumber, field)}
                onApplyOne={() => onApplyOne(proposal)}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
