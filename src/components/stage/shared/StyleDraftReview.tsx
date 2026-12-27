import { useId, useMemo, type ReactNode } from 'react'
import { checkStyleProperNounLeaks, type StyleLeakCheckSource } from '../../../shared/style-leak-check'
import { composeWritingStyleApplication, type WritingStyleApplyMode } from '../../../services/workflows/import-suggestions'
import { useLocaleStore } from '../../../stores/locale-store'
import { Notice } from '../../ui/Notice'
import { SegmentedControl } from '../../ui/SegmentedControl'
import { FieldDiff } from './FieldDiff'

export interface StyleDraftReviewProps {
  currentValue: string
  draft: string
  onDraftChange: (next: string) => void
  applyMode: WritingStyleApplyMode
  onApplyModeChange: (mode: WritingStyleApplyMode) => void
  leakSource: StyleLeakCheckSource
  disabled?: boolean
  compact?: boolean
  showDiff?: boolean
  actionSlot?: ReactNode
}

export function StyleDraftReview({
  currentValue,
  draft,
  onDraftChange,
  applyMode,
  onApplyModeChange,
  leakSource,
  disabled = false,
  compact = false,
  showDiff = true,
  actionSlot,
}: StyleDraftReviewProps) {
  const text = useLocaleStore(s => s.text)
  const editorId = useId()
  const hasCurrent = currentValue.trim().length > 0
  const effectiveMode: WritingStyleApplyMode = hasCurrent ? applyMode : 'replace'
  const composed = useMemo(
    () => composeWritingStyleApplication(currentValue, draft, effectiveMode),
    [currentValue, draft, effectiveMode],
  )
  const leakReport = useMemo(
    () => checkStyleProperNounLeaks(draft, leakSource),
    [draft, leakSource],
  )
  const leakTermsText = useMemo(
    () => leakReport.findings.map(item => item.term).join(text('、', ', ', '、')),
    [leakReport.findings, text],
  )

  return (
    <div className={compact ? 'style-draft-review style-draft-review-compact' : 'style-draft-review'}>
      {leakReport.findings.length > 0 && (
        <Notice
          tone="warn"
          title={text('疑似包含参考书专名', 'Possible reference proper nouns found', '参考書の固有名詞が含まれている可能性があります')}
        >
          <p data-testid="style-leak-warning">
            {text(
              `检测到疑似来源词：${leakTermsText}。建议先修改或泛化后再应用到本书文风。`,
              `Possible source terms detected: ${leakTermsText}. Edit or generalize them before applying to this book.`,
              `元の作品に由来する可能性がある語句が見つかりました：${leakTermsText}。適用前に修正または一般化してください。`,
            )}
          </p>
        </Notice>
      )}

      <div className="pi-field">
        <label htmlFor={editorId}>
          {text('提取的文风建议（应用前可直接修改）', 'Extracted style notes (editable before applying)', '抽出された文体メモ（適用前に編集できます）')}
        </label>
        <textarea
          id={editorId}
          data-testid="style-draft-editor"
          className="pi-input stage-style-extract-textarea"
          rows={compact ? 4 : 5}
          value={draft}
          disabled={disabled}
          onChange={event => onDraftChange(event.target.value)}
        />
      </div>

      {hasCurrent && (
        <div className="style-draft-mode">
          <SegmentedControl<WritingStyleApplyMode>
            label={text('应用方式', 'Apply mode', '適用方法')}
            value={applyMode}
            onChange={onApplyModeChange}
            options={[
              { value: 'replace', label: text('替换当前文风', 'Replace current', '現在の文体を置き換え') },
              { value: 'append', label: text('追加到当前文风', 'Append to current', '現在の文体に追記') },
            ]}
          />
        </div>
      )}

      {showDiff && (
        <div className="stage-style-extract-preview-wrap" data-testid="style-extract-diff-preview">
          <p className="stage-style-extract-preview-label">
            {hasCurrent
              ? text('与现有文风的差别', 'Changes from current style', '現在の文体との違い')
              : text('提取结果', 'Extracted style', '抽出結果')}
          </p>
          <div className="stage-style-extract-preview">
            {hasCurrent ? (
              <FieldDiff before={currentValue} after={composed} className="stage-style-extract-diff" />
            ) : (
              <p className="stage-style-extract-prose">{draft}</p>
            )}
          </div>
        </div>
      )}

      {actionSlot}
    </div>
  )
}
