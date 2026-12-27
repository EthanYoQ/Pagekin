import { Fragment } from 'react'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  type BlueprintRippleChapterProposal,
  type BlueprintRippleField,
  type BlueprintRipplePatchResult,
} from '../../../shared/blueprint-ripple-patch'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { Check } from '../../ui/Check'
import { Notice } from '../../ui/Notice'
import { FieldDiff } from '../shared/FieldDiff'
import { RIPPLE_FIELD_LABELS } from './blueprint-ripple-labels'

export type ChapterApplyState = 'pending' | 'accepted' | 'stale'

export interface BlueprintRipplePreviewProps {
  result: BlueprintRipplePatchResult
  chapterStatus: Readonly<Record<number, ChapterApplyState>>
  checkedChapters: ReadonlySet<number>
  draftedChapters: ReadonlySet<number>
  hasNextBatch: boolean
  applying: boolean
  error: string | null
  listSeparator: string
  onToggleChecked: (chapterNumber: number, checked: boolean) => void
  onApplyOne: (proposal: BlueprintRippleChapterProposal) => void
  onShiftNextBatch: () => void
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
  checked,
  hasDraft,
  applying,
  listSeparator,
  onToggleChecked,
  onApplyOne,
}: {
  proposal: BlueprintRippleChapterProposal
  status: ChapterApplyState
  checked: boolean
  hasDraft: boolean
  applying: boolean
  listSeparator: string
  onToggleChecked: (checked: boolean) => void
  onApplyOne: () => void
}) {
  const text = useLocaleStore(s => s.text)
  const changedFields = BLUEPRINT_RIPPLE_FIELDS.filter(field => proposal.after[field] !== undefined)
  const chapterHeading = text(`第 ${proposal.chapterNumber} 章`, `Chapter ${proposal.chapterNumber}`, `第${proposal.chapterNumber}章`)

  return (
    <li className="stage-ripple-card" data-status={status}>
      <div className="stage-ripple-card-head">
        {status === 'pending' ? (
          <Check
            checked={checked}
            disabled={applying}
            onChange={onToggleChecked}
            label={chapterHeading}
          />
        ) : (
          <h3 className="stage-ripple-card-title">{chapterHeading}</h3>
        )}
        {status === 'pending' && (
          <Button variant="secondary" size="sm" disabled={applying} onClick={onApplyOne}>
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
}

export function BlueprintRipplePreview({
  result,
  chapterStatus,
  checkedChapters,
  draftedChapters,
  hasNextBatch,
  applying,
  error,
  listSeparator,
  onToggleChecked,
  onApplyOne,
  onShiftNextBatch,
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
                checked={checkedChapters.has(proposal.chapterNumber)}
                hasDraft={draftedChapters.has(proposal.chapterNumber)}
                applying={applying}
                listSeparator={listSeparator}
                onToggleChecked={checked => onToggleChecked(proposal.chapterNumber, checked)}
                onApplyOne={() => onApplyOne(proposal)}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
