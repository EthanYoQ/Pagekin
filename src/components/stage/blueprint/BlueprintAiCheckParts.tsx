import { Fragment } from 'react'
import { ChevronDown, ChevronRight, MoreHorizontal, WandSparkles } from 'lucide-react'
import { pluralEn } from '../../../shared/plural-en'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { Menu } from '../../ui/Menu'
import { Notice } from '../../ui/Notice'
import { basisLine } from './basis-line'
import type { AiFinding, BlueprintAiCheck } from './use-blueprint-ai-check'

const MAX_INLINE_CHAPTER_BUTTONS = 5

function ChapterJumpActions({
  chapters,
  onSelectChapter,
}: {
  chapters: readonly number[]
  onSelectChapter: (chapterNumber: number) => void
}) {
  const text = useLocaleStore(s => s.text)
  const visible = chapters.slice(0, MAX_INLINE_CHAPTER_BUTTONS)
  const overflow = chapters.slice(MAX_INLINE_CHAPTER_BUTTONS)
  const overflowLabel = text(
    `还有 ${overflow.length} 章`,
    `${overflow.length} more`,
    `ほか${overflow.length}章`,
  )
  return (
    <>
      {visible.map(chapter => (
        <Button key={chapter} variant="secondary" size="sm" onClick={() => onSelectChapter(chapter)}>
          {text(`第 ${chapter} 章`, `Chapter ${chapter}`, `第${chapter}章`)}
        </Button>
      ))}
      {overflow.length > 0 && (
        <Menu
          label={overflowLabel}
          trigger={{
            size: 'sm',
            content: (
              <>
                {overflowLabel}
                <ChevronDown size={13} aria-hidden="true" />
              </>
            ),
          }}
          groups={[{
            id: 'overflow-chapters',
            items: overflow.map(chapter => ({
              id: `ch-${chapter}`,
              label: text(`第 ${chapter} 章`, `Chapter ${chapter}`, `第${chapter}章`),
              onSelect: () => onSelectChapter(chapter),
            })),
          }]}
        />
      )}
    </>
  )
}

function AiFindingItem({
  finding,
  ai,
  onRipplePatch,
}: {
  finding: AiFinding
  ai: BlueprintAiCheck
  onRipplePatch?: (finding: AiFinding) => void
}) {
  const text = useLocaleStore(s => s.text)
  return (
    <li className="stage-bp-ai-item">
      <div className="stage-bp-ai-head">
        <div className="stage-bp-ai-points">
          {finding.points.map((point, pointIndex) => (
            <p key={pointIndex} className="stage-bp-ai-issue">
              {point.category === 'epistemic_leak' && (
                <span className="stage-bp-ai-severity" data-category="epistemic_leak">
                  {text('视角越界', 'Epistemic leak', '視点逸脱')}
                </span>
              )}
              <span>{point.issue}</span>
            </p>
          ))}
        </div>
        <Menu
          label={text('更多检查意见操作', 'More finding actions', 'この指摘のその他の操作')}
          icon={<MoreHorizontal size={14} aria-hidden="true" />}
          align="end"
          groups={[{
            id: 'finding-more',
            items: [{
              id: 'exempt-book',
              label: text('全书都不再提示', 'Never remind me in this book', '作品全体で今後表示しない'),
              disabled: ai.busy,
              onSelect: () => void ai.exempt(finding, 'book'),
            }],
          }]}
        />
      </div>
      <details className="stage-write-more stage-bp-ai-details">
        <summary>
          <ChevronRight size={14} aria-hidden="true" />
          {text('查看依据与建议', 'View basis and suggestion', '根拠と提案を見る')}
        </summary>
        <div className="stage-bp-ai-basis">
          <p>
            {text('依据：', 'Basis: ', '根拠：')}
            {finding.basis.map((node, index) => (
              <Fragment key={node.eventId}>{index > 0 && text('；', '; ', '、')}{basisLine(node, text)}</Fragment>
            ))}
          </p>
          {finding.points.map((point, pointIndex) => (
            <p key={pointIndex}>{text('建议：', 'Suggestion: ', '提案：')}{point.suggestion}</p>
          ))}
        </div>
      </details>
      <div className="stage-bp-ai-actions">
        {onRipplePatch && (
          <Button variant="secondary" size="sm" onClick={() => onRipplePatch(finding)}>
            <WandSparkles size={13} aria-hidden="true" />
            {text('带入微调…', 'Patch in ripple…', '部分調整に反映…')}
          </Button>
        )}
        <Button variant="text" size="sm" disabled={ai.busy} onClick={() => void ai.exempt(finding, 'chapter')}>
          {text('这是有意安排', 'This is intentional', '意図した設定です')}
        </Button>
      </div>
    </li>
  )
}

export function BlueprintAiFindings({
  chapterNumber,
  ai,
  onRipplePatch,
}: {
  chapterNumber: number
  ai: BlueprintAiCheck
  onRipplePatch?: (finding: AiFinding) => void
}) {
  const text = useLocaleStore(s => s.text)
  const findings = ai.chapterFindings(chapterNumber)
  const exempted = ai.exempted(chapterNumber)
  const title = findings.length > 1
    ? text(`AI 检查 · ${findings.length} 条提醒`, `AI check · ${findings.length} ${pluralEn(findings.length, 'note')}`, `AIチェック · ${findings.length}件`)
    : text('AI 检查', 'AI check', 'AIチェック')
  return (
    <>
      {findings.length > 0 && (
        <Notice tone="warn" title={title}>
          <ul className="stage-bp-ai-list">
            <AiFindingItem
              key={`${chapterNumber}:${findings[0]!.stableFactKey}`}
              finding={findings[0]!}
              ai={ai}
              onRipplePatch={onRipplePatch}
            />
          </ul>
          {findings.length > 1 && (
            <details
              key={`more:${chapterNumber}:${findings[0]!.stableFactKey}`}
              className="stage-write-more stage-bp-ai-more"
            >
              <summary>
                <ChevronRight size={14} aria-hidden="true" />
                {text(
                  `展开其余 ${findings.length - 1} 条本章检查意见`,
                  `Show ${findings.length - 1} more ${pluralEn(findings.length - 1, 'note')} for this chapter`,
                  `残り${findings.length - 1}件の指摘を表示`,
                )}
              </summary>
              <ul className="stage-bp-ai-list">
                {findings.slice(1).map(finding => (
                  <AiFindingItem
                    key={`${chapterNumber}:${finding.stableFactKey}`}
                    finding={finding}
                    ai={ai}
                    onRipplePatch={onRipplePatch}
                  />
                ))}
              </ul>
            </details>
          )}
        </Notice>
      )}
      {exempted && (
        <Notice
          tone="info"
          title={exempted.scope === 'book' ? text('已记下，全书不再提示。', 'Noted. No more reminders in this book.', '記録しました。この作品では以後表示しません。') : text('已记下，这一章不再提示。', 'Noted. No more reminders for this chapter.', '記録しました。この章では以後表示しません。')}
          actions={<Button variant="text" size="sm" disabled={ai.busy} onClick={() => void ai.undo()}>{text('撤销', 'Undo', '取り消す')}</Button>}
        />
      )}
    </>
  )
}

export function BlueprintAiSummary({ ai, onSelectChapter }: { ai: BlueprintAiCheck; onSelectChapter: (chapterNumber: number) => void }) {
  const text = useLocaleStore(s => s.text)
  const { status, checkedThroughChapter: through } = ai
  if (status.kind === 'changed') return <Notice tone="info" title={text('蓝图在检查时改过，这次结果不算数。再点一次“AI 检查”。', 'The blueprints changed during the check, so this result does not count. Choose AI check again.', 'チェック中にブループリントが変わったため、結果は無効です。もう一度「AIチェック」を選んでください。')} />
  if (status.kind === 'unreadable') return <Notice tone="warn" title={text('蓝图没有改动。这次结果没读出来，再点一次“AI 检查”。', 'Your blueprints are unchanged. This result could not be read. Choose AI check again.', 'ブループリントは元のままです。結果を読み取れなかったため、もう一度「AIチェック」を選んでください。')} />
  if (status.kind === 'failed') return <Notice tone="warn" title={status.message} />
  if (status.kind !== 'done' || through === null) return null
  const { quiet, droppedFindings: dropped } = ai
  if (quiet && dropped === 0) return <Notice tone="ok" title={text(`没发现和时间线矛盾的地方。检查到第 ${through} 章。`, `No conflicts with the timeline. Checked through chapter ${through}.`, `第${through}章までチェックしました。タイムラインとの矛盾は見つかりませんでした。`)} />
  if (quiet) return <Notice tone="warn" title={text(`蓝图没改动。${dropped} 条结论没依据，未显示。请再点“AI 检查”。`, `Your blueprints are unchanged. ${dropped} ${pluralEn(dropped, 'finding')} had no valid basis and stayed hidden. Choose AI check again.`, `ブループリントは元のままです。根拠のない指摘が${dropped}件あり、表示していません。もう一度「AIチェック」を選んでください。`)} />
  const chapters = [...new Set(ai.findings.map(finding => finding.chapterNumber))]
  const unverifiedNotice = ai.epistemicUnverified ? (
    <Notice
      tone="info"
      title={text(
        '部分检查依据暂未读取，结果已隐藏。请再点一次“AI 检查”。',
        'Some check sources could not be read, so results are hidden. Choose AI check again.',
        '一部の根拠を読み込めなかったため結果を非表示にしています。もう一度「AIチェック」を選んでください。',
      )}
    />
  ) : null
  if (chapters.length === 0) {
    if (unverifiedNotice) return unverifiedNotice
    if (ai.stale) {
      return (
        <Notice
          tone="info"
          title={text(
            '蓝图或设定在检查后已有变动，旧结果已隐藏。可重新运行“AI 检查”。',
            'Blueprints or story settings changed since this check, so old results are hidden. Run AI check again.',
            'チェック後にブループリントや設定が変わったため古い結果を非表示にしました。もう一度「AIチェック」を実行してください。',
          )}
        />
      )
    }
    if (ai.coveredChapters.length > 0) {
      return (
        <Notice
          tone="info"
          title={text(
            `AI 检查到第 ${through} 章，未发现新的时间线矛盾；已有矛盾已在对应章的状态提醒里显示。`,
            `AI check reached chapter ${through}. No new timeline conflicts were found; existing conflicts are already shown in chapter state notices.`,
            `第${through}章までAIチェックを行い、新たな矛盾は見つかりませんでした。既存の矛盾は各章の状態通知に表示されています。`,
          )}
          actions={<ChapterJumpActions chapters={ai.coveredChapters} onSelectChapter={onSelectChapter} />}
        >
          {dropped > 0 && text(`另有 ${dropped} 条结论的依据不成立，没有显示。`, `${dropped} more ${pluralEn(dropped, 'finding')} cited an invalid basis and stayed hidden.`, `ほかに根拠が無効な指摘${dropped}件は表示していません。`)}
        </Notice>
      )
    }
    return null
  }
  const findingsNotice = (
    <Notice
      tone="warn"
      title={text(`AI 检查到第 ${through} 章，这些章和时间线矛盾。`, `AI check reached chapter ${through}. These chapters conflict with the timeline.`, `第${through}章までAIチェックを行い、以下の章でタイムラインとの矛盾が見つかりました。`)}
      actions={<ChapterJumpActions chapters={chapters} onSelectChapter={onSelectChapter} />}
    >
      {dropped > 0 && text(`另有 ${dropped} 条结论的依据不成立，没有显示。`, `${dropped} more ${pluralEn(dropped, 'finding')} cited an invalid basis and stayed hidden.`, `ほかに根拠が無効な指摘${dropped}件は表示していません。`)}
    </Notice>
  )
  return unverifiedNotice ? <>{unverifiedNotice}{findingsNotice}</> : findingsNotice
}
