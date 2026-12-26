import { useRef, useState } from 'react'
import { MessageSquareText, Sparkles, Trash2, X } from 'lucide-react'
import type { LocalizedText } from '../../i18n/core'
import type { EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { pluralEn } from '../../shared/plural-en'
import { sameProjectPathKey } from '../../shared/project-session-context'
import type { StaleAnnotationWarning } from '../../shared/unsaved-edits'
import {
  draftIdOfChapterTab,
  makeChapterDraftEphemeralTarget,
  useChapterEphemeralDraftStore,
} from '../../stores/chapter-ephemeral-draft-store'
import { useEditorStore, type EditorTab } from '../../stores/editor-store'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { InlineConfirm } from '../ui/InlineConfirm'
import { Notice } from '../ui/Notice'

const MAX_WARNING_SNIPPETS = 3

function formatStaleSnippets(snippets: readonly string[], uiText: LocalizedText): string {
  const visible = snippets.slice(0, MAX_WARNING_SNIPPETS)
  if (visible.length === 0) return ''
  const joined = visible
    .map(snippet => uiText(`「${snippet}」`, `“${snippet}”`, `「${snippet}」`))
    .join(uiText('、', ', ', '、'))
  const extraCount = snippets.length - visible.length
  if (extraCount <= 0) return joined
  return `${joined}${uiText(` 等 ${snippets.length} 处`, ` and ${extraCount} more`, ` ほか${extraCount}件`)}`
}

function tabMatchesSession(
  session: ProjectSessionContext | null,
  tab: Pick<EditorTab, 'projectKey' | 'projectSessionLease'> | undefined,
): session is ProjectSessionContext {
  if (!session || !tab?.projectKey) return false
  if (!sameProjectPathKey(session.projectPath, tab.projectKey)) return false
  if (tab.projectSessionLease !== undefined && tab.projectSessionLease !== session.leaseId) return false
  return true
}

export interface StaleAnnotationNoticeProps {
  warning: StaleAnnotationWarning
  onDismiss: () => void
}

export function StaleAnnotationNotice({ warning, onDismiss }: StaleAnnotationNoticeProps) {
  const uiText = useLocaleStore(s => s.text)
  const count = warning.invalidatedCount
  const snippetSummary = formatStaleSnippets(warning.snippets, uiText)

  return (
    <Notice
      tone="warn"
      title={uiText(
        `有 ${count} 条批注因正文改动已失效`,
        `${count} ${pluralEn(count, 'annotation')} became stale after edits`,
        `本文変更により${count}件の注釈が失効しました`,
      )}
      actions={(
        <Button variant="text" size="sm" onClick={onDismiss}>
          {uiText('知道了', 'Dismiss', '閉じる')}
        </Button>
      )}
    >
      <p>
        {uiText(
          '已另存为只读「未保存副本」标签页供查阅。',
          'Saved in a read-only “Unsaved copy” tab for reference.',
          '参照用に読み取り専用の「未保存のコピー」タブへ退避しました。',
        )}
      </p>
      {snippetSummary && (
        <p className="cm-annotations-stale-snippets">
          {uiText(`涉及选段：${snippetSummary}`, `Passages: ${snippetSummary}`, `対象箇所：${snippetSummary}`)}
        </p>
      )}
    </Notice>
  )
}

export interface EditorAnnotationPanelProps {
  themeName: string
  chapterAnnotations: boolean
  persisted: boolean
  annotations: readonly EditorInlineAnnotation[]
  staleWarning?: StaleAnnotationWarning | null
  onDismissStaleWarning?: () => void
  onClear: () => void
  onLocate: (annotation: EditorInlineAnnotation) => void
  onRemove: (id: string) => void
  onBatchRevision: () => void
}

export default function EditorAnnotationPanel({
  themeName,
  chapterAnnotations,
  persisted,
  annotations,
  staleWarning,
  onDismissStaleWarning,
  onClear,
  onLocate,
  onRemove,
  onBatchRevision,
}: EditorAnnotationPanelProps) {
  const uiText = useLocaleStore(s => s.text)
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null)
  const clearTriggerRef = useRef<HTMLButtonElement>(null)
  const activeTab = useEditorStore(state => (
    state.activeTabId ? state.tabs.find(tab => tab.id === state.activeTabId) : undefined
  ))
  const activeDraftId = draftIdOfChapterTab(activeTab)
  const storeWarning = useChapterEphemeralDraftStore(state => {
    if (staleWarning !== undefined || !chapterAnnotations || !persisted || activeDraftId === null) return null
    if (!tabMatchesSession(state.session, activeTab)) return null
    const slot = state.byDraft[activeDraftId]
    if (!slot || (activeTab?.chapterNumber !== undefined && slot.chapterNumber !== activeTab.chapterNumber)) return null
    return slot.staleAnnotationWarning ?? null
  })
  const resolvedWarning = staleWarning !== undefined ? staleWarning : storeWarning
  const needsConfirmClear = annotations.length >= 2
  const currentConfirmKey = `${activeTab?.id ?? ''}:${activeDraftId ?? ''}`
  if (confirmingKey !== null && (!needsConfirmClear || confirmingKey !== currentConfirmKey)) {
    setConfirmingKey(null)
  }
  const showClearConfirm = needsConfirmClear && confirmingKey === currentConfirmKey

  const panelTitle = chapterAnnotations
    ? uiText('本章批注', 'Chapter annotations', 'この章の注釈')
    : uiText('批注', 'Annotations', '注釈')

  const handleDismissWarning = () => {
    if (onDismissStaleWarning) {
      onDismissStaleWarning()
      return
    }
    if (activeDraftId === null) return
    const state = useChapterEphemeralDraftStore.getState()
    if (!tabMatchesSession(state.session, activeTab)) return
    const slot = state.byDraft[activeDraftId]
    if (!slot) return
    if (activeTab?.chapterNumber !== undefined && slot.chapterNumber !== activeTab.chapterNumber) return
    const target = makeChapterDraftEphemeralTarget(state.session, slot.chapterNumber, activeDraftId)
    if (target) state.clearStaleAnnotationWarning(target)
  }

  const handleClearClick = () => {
    if (needsConfirmClear) {
      setConfirmingKey(currentConfirmKey)
      return
    }
    onClear()
  }

  return (
    <aside role="region" className="paper-ink cm-annotations" data-theme={themeName} aria-label={panelTitle}>
      <div className="cm-annotations-head">
        <div className="cm-selbar-title">
          <MessageSquareText size={13} aria-hidden="true" />
          {panelTitle} · {annotations.length}
        </div>
        <Button
          ref={clearTriggerRef}
          variant="text"
          size="sm"
          disabled={showClearConfirm}
          onClick={handleClearClick}
        >
          <Trash2 size={13} aria-hidden="true" />
          {needsConfirmClear
            ? uiText('清空…', 'Clear…', 'すべて消去…')
            : uiText('清空', 'Clear', 'すべて消去')}
        </Button>
      </div>
      {showClearConfirm && (
        <div className="cm-annotations-confirm">
          <InlineConfirm
            message={uiText(
              `清空后这 ${annotations.length} 条批注无法恢复。`,
              `Clearing ${annotations.length} ${pluralEn(annotations.length, 'annotation')} cannot be undone.`,
              `${annotations.length}件の注釈は消去すると復元できません。`,
            )}
            confirmLabel={uiText('确认清空', 'Clear all', 'すべて消去')}
            cancelLabel={uiText('取消', 'Cancel', 'キャンセル')}
            onConfirm={() => {
              setConfirmingKey(null)
              onClear()
            }}
            onCancel={() => setConfirmingKey(null)}
            returnFocusRef={clearTriggerRef}
          />
        </div>
      )}
      {resolvedWarning && resolvedWarning.invalidatedCount > 0 && (
        <div className="cm-annotations-banner">
          <StaleAnnotationNotice warning={resolvedWarning} onDismiss={handleDismissWarning} />
        </div>
      )}
      <div className="cm-annotations-list">
        {annotations.map((annotation, index) => (
          <article className="cm-annotation" key={annotation.id}>
            <button
              type="button"
              className="cm-annotation-quote"
              onClick={() => onLocate(annotation)}
              aria-label={uiText(`定位批注 ${index + 1}`, `Locate annotation ${index + 1}`, `注釈${index + 1}の位置に移動`)}
            >
              {annotation.selectedText}
            </button>
            <p>{annotation.instruction}</p>
            <Button
              variant="icon"
              size="sm"
              aria-label={uiText(`删除批注 ${index + 1}`, `Delete annotation ${index + 1}`, `注釈${index + 1}を削除`)}
              onClick={() => {
                setConfirmingKey(null)
                onRemove(annotation.id)
              }}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </article>
        ))}
      </div>
      <div className="cm-annotations-foot">
        <span>
          {persisted
            ? uiText('未执行批注会自动留存，重开作品后恢复', 'Pending annotations are kept locally and restored on reopen.', '未実行の注釈は自動保存され、作品を開き直すと復元されます。')
            : uiText('批注只在本次编辑中保留，离开或关闭后清除', 'Annotations last for this editing session and clear when you leave or close.', '注釈は今回の編集でのみ保持されます。画面を離れるか閉じると消去されます。')}
        </span>
        <Button variant="primary" size="sm" onClick={onBatchRevision}>
          <Sparkles size={13} aria-hidden="true" />
          {uiText(`统一修改（${annotations.length}）`, `Revise all (${annotations.length})`, `一括修正（${annotations.length}件）`)}
        </Button>
      </div>
    </aside>
  )
}
