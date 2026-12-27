import { useMemo, useState } from 'react'
import { Check, ChevronRight, Info } from 'lucide-react'
import { pluralEn } from '../../../shared/plural-en'
import { useLocaleStore } from '../../../stores/locale-store'
import { useMergeSegments, type HunkPick } from '../../editor/merge-segments'
import type { MergeData } from '../../editor/use-draft-actions'
import { Button } from '../../ui/Button'
import { Notice } from '../../ui/Notice'
import { SegmentedControl } from '../../ui/SegmentedControl'

const EMPTY_EXPANDED: ReadonlySet<number> = new Set()

function sameLabel(lines: readonly string[] | undefined): boolean {
  return Boolean(lines?.some(line => line.trim()))
}

export default function MergeView({ data, versionLabel, recheck, staleTitle, onCopyRevised, onComplete, onLater }: {
  data: MergeData
  versionLabel: string
  recheck: boolean
  staleTitle?: string
  onCopyRevised?: () => void
  onComplete: (mergedText: string) => Promise<boolean>
  onLater: () => void
}) {
  const text = useLocaleStore(s => s.text)
  const merge = useMergeSegments(data.originalContent, data.modifiedContent, data.choicesKey)
  const [busy, setBusy] = useState(false)
  const [trackedChoicesKey, setTrackedChoicesKey] = useState(data.choicesKey)
  const [expandedIndices, setExpandedIndices] = useState<ReadonlySet<number>>(EMPTY_EXPANDED)
  if (trackedChoicesKey !== data.choicesKey) {
    setTrackedChoicesKey(data.choicesKey)
    if (expandedIndices.size > 0) setExpandedIndices(EMPTY_EXPANDED)
  }
  const pickOf = (index: number): HunkPick => merge.picks[index] ?? 'original'
  const revisedCount = merge.hunks.filter(hunk => pickOf(hunk.index) === 'revised').length
  const editedCount = merge.hunks.filter(hunk => pickOf(hunk.index) === 'edit').length
  const paragraphs = useMemo(() => {
    let count = 0
    return merge.segments.map(segment => segment.type === 'hunk' || sameLabel(segment.lines) ? ++count : 0)
  }, [merge.segments])
  const unchangedIndices = useMemo(
    () => merge.segments.flatMap((segment, index) => segment.type === 'same' && paragraphs[index] ? [index] : []),
    [merge.segments, paragraphs],
  )
  const allUnchangedExpanded = unchangedIndices.length > 0 && unchangedIndices.every(index => expandedIndices.has(index))

  const setSameOpen = (index: number, open: boolean) => {
    setExpandedIndices(prev => {
      if (prev.has(index) === open) return prev
      const next = new Set(prev)
      if (open) next.add(index)
      else next.delete(index)
      return next
    })
  }

  const toggleAllUnchanged = () => {
    setExpandedIndices(allUnchangedExpanded ? EMPTY_EXPANDED : new Set(unchangedIndices))
  }

  const complete = async () => {
    setBusy(true)
    try {
      await onComplete(merge.mergedText())
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="stage-ch-merge" aria-label={text('修稿合并', 'Revision merge', '改稿のマージ')}>
      <div className="stage-ch-actions stage-ch-actions-sticky">
        <Button variant="primary" disabled={busy || Boolean(data.staleReason)} onClick={() => void complete()}>
          <Check size={15} aria-hidden />{text('完成合并', 'Finish merge', 'マージを完了')}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => merge.chooseAll('original')}>{text('全部用原稿', 'Use all original', 'すべて元の原稿を使う')}</Button>
        <Button variant="secondary" disabled={busy} onClick={() => merge.chooseAll('revised')}>{text('全部用修稿', 'Use all revision', 'すべて改稿を使う')}</Button>
        <Button variant="text" disabled={busy} onClick={onLater}>{text('稍后再合并', 'Merge later', '後でマージ')}</Button>
        <span className="stage-ch-hint" role="status">
          {text(
            `${merge.hunks.length} 处改动：已选 ${revisedCount} 处用修稿，${editedCount} 处手动编辑`,
            `${merge.hunks.length} ${pluralEn(merge.hunks.length, 'change')}: ${revisedCount} from the revision, ${editedCount} edited by hand`,
            `変更${merge.hunks.length}か所のうち、${revisedCount}か所は改稿を選択、${editedCount}か所は手動で編集`,
          )}
        </span>
      </div>
      {data.staleReason && (
        <Notice
          tone="warn"
          title={staleTitle ?? text('这份修稿不能合并', 'This revision cannot be merged', 'この改稿はマージできません。')}
          actions={onCopyRevised && (
            <Button variant="secondary" size="sm" onClick={onCopyRevised}>
              {text('复制改写结果', 'Copy revised text', '改稿結果をコピー')}
            </Button>
          )}
        >
          {data.staleReason}
        </Notice>
      )}
      {data.skippedNotes && data.skippedNotes.length > 0 && (
        <details className="stage-ch-merge-skipped" open={data.skippedNotes.length <= 2}>
          <summary className="pi-focusable">
            <Info size={16} strokeWidth={1.75} aria-hidden />
            <span className="stage-ch-merge-skipped-title">
              {text(
                `有 ${data.skippedNotes.length} 条意见这次没改`,
                `${data.skippedNotes.length} ${pluralEn(data.skippedNotes.length, 'note')} not revised`,
                `今回修正しなかった指摘 ${data.skippedNotes.length} 件`,
              )}
            </span>
            <ChevronRight className="stage-ch-merge-skipped-chevron" size={13} aria-hidden />
          </summary>
          <ul className="stage-ch-merge-skipped-list">
            {data.skippedNotes.map(item => (
              <li key={item.id} className="stage-ch-merge-skipped-item">
                <span className="stage-ch-merge-skipped-head">
                  {text(`【${item.category}】${item.description}`, `[${item.category}] ${item.description}`, `【${item.category}】${item.description}`)}
                </span>
                <span className="stage-ch-merge-skipped-reason">
                  {text(`理由：${item.reason}`, `Reason: ${item.reason}`, `理由：${item.reason}`)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="stage-ch-merge-legend">
        <span><i className="stage-ch-swatch" data-kind="original" />{text(`原稿 · ${versionLabel}`, `Original · ${versionLabel}`, `元の原稿 · ${versionLabel}`)}</span>
        <span><i className="stage-ch-swatch" data-kind="revised" />{text('修稿', 'Revision', '改稿')}</span>
        {unchangedIndices.length > 0 && (
          <Button variant="text" size="sm" className="stage-ch-merge-toggle-same" onClick={toggleAllUnchanged}>
            {allUnchangedExpanded
              ? text('收起未改动段落', 'Collapse unchanged paragraphs', '未変更の段落を折りたたむ')
              : text('展开全部未改动段落', 'Expand all unchanged paragraphs', '未変更の段落をすべて展開')}
          </Button>
        )}
      </div>
      <div className="stage-ch-hunks">
        {merge.segments.map((segment, index) => {
          if (segment.type === 'same') {
            const paragraph = paragraphs[index]
            if (!paragraph) return null
            const expanded = expandedIndices.has(index)
            return (
              <details
                key={`${data.choicesKey}:${index}`}
                className="stage-ch-same"
                open={expanded}
              >
                <summary
                  className="pi-focusable"
                  onClick={event => {
                    event.preventDefault()
                    setSameOpen(index, !expanded)
                  }}
                >
                  <ChevronRight className="stage-ch-same-chevron" size={13} aria-hidden />
                  <span>{text(`第 ${paragraph} 段未改动`, `Paragraph ${paragraph} unchanged`, `第${paragraph}段落は変更なし`)}</span>
                </summary>
                <div className="stage-ch-same-body">
                  {(segment.lines ?? []).join('\n')}
                </div>
              </details>
            )
          }
          const hunk = segment.hunk!
          const paragraph = paragraphs[index]
          const pick = pickOf(hunk.index)
          const name = text(`第 ${paragraph} 段`, `Paragraph ${paragraph}`, `第${paragraph}段落`)
          return (
            <section key={index} className="stage-ch-hunk" data-pick={pick} aria-label={name}>
              <div className="stage-ch-hunk-head">
                <b>{name}</b>
                <SegmentedControl
                  label={text(`${name}用哪一版`, `Which version for ${name}`, `${name}で使うバージョン`)}
                  value={pick}
                  onChange={next => merge.choose(hunk.index, next)}
                  options={[
                    { value: 'original', label: text('用原稿', 'Original', '元の原稿を使う') },
                    { value: 'revised', label: text('用修稿', 'Revision', '改稿を使う') },
                    { value: 'edit', label: text('手动编辑', 'Edit', '手動で編集') },
                  ]}
                />
              </div>
              <div className="stage-ch-hunk-cols">
                <div className="stage-ch-hunk-col" data-kind="original" data-chosen={pick === 'original'}>
                  {hunk.originalLines.join('\n') || text('（修稿新增的段落）', '(added in the revision)', '（改稿で追加した段落）')}
                </div>
                <div className="stage-ch-hunk-col" data-kind="revised" data-chosen={pick === 'revised'}>
                  {hunk.modifiedLines.join('\n') || text('（修稿删去了这一段）', '(removed in the revision)', '（改稿で削除した段落）')}
                </div>
              </div>
              {pick === 'edit' && (
                <textarea
                  className="pi-input stage-ch-textarea stage-ch-hunk-edit"
                  aria-label={text(`${name}的合并文字`, `Merged text for ${name}`, `${name}のマージ後の本文`)}
                  rows={4}
                  value={merge.segTexts[index] ?? ''}
                  onChange={event => merge.editSegment(index, event.target.value)}
                />
              )}
            </section>
          )
        })}
      </div>
      {recheck && <p className="stage-ch-merge-note">
        {text(
          '合并后会自动复查这次改动',
          'After the merge, the changes are rechecked automatically',
          'マージ後、今回の変更を自動で再確認します',
        )}
      </p>}
    </section>
  )
}
