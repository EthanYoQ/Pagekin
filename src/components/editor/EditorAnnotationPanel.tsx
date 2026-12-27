import { useState } from 'react'
import { Sparkles, Trash2, X } from 'lucide-react'
import type { EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import { pluralEn } from '../../shared/plural-en'
import type { StaleAnnotationWarning } from '../../shared/unsaved-edits'
import { draftIdOfChapterTab } from '../../stores/chapter-ephemeral-draft-store'
import { useEditorStore } from '../../stores/editor-store'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { DangerConfirm } from '../ui/DangerConfirm'
import { Notice } from '../ui/Notice'
import { findStaleAnnotationCopyTab, openStaleAnnotationCopyTab, staleAnnotationCopyText } from './use-stale-annotation-toast'

export interface EditorAnnotationPanelProps {
  themeName: string
  chapterAnnotations: boolean
  persisted: boolean
  annotations: readonly EditorInlineAnnotation[]
  staleWarning?: StaleAnnotationWarning | null
  projectKey?: string
  chapterNumber?: number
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
  staleWarning = null,
  projectKey,
  chapterNumber,
  onDismissStaleWarning,
  onClear,
  onLocate,
  onRemove,
  onBatchRevision,
}: EditorAnnotationPanelProps) {
  const uiText = useLocaleStore(s => s.text)
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null)
  const activeTab = useEditorStore(state => (
    state.activeTabId ? state.tabs.find(tab => tab.id === state.activeTabId) : undefined
  ))
  const staleCount = staleWarning?.invalidatedCount ?? 0
  const staleCopyTabId = useEditorStore(state => (
    staleCount > 0 ? (findStaleAnnotationCopyTab(state.tabs, projectKey, chapterNumber)?.id ?? null) : null
  ))
  const activeDraftId = draftIdOfChapterTab(activeTab)

  const needsConfirmClear = annotations.length >= 2
  const currentConfirmKey = `${activeTab?.id ?? ''}:${activeDraftId ?? ''}`
  if (confirmingKey !== null && (!needsConfirmClear || confirmingKey !== currentConfirmKey)) {
    setConfirmingKey(null)
  }
  const showClearConfirm = needsConfirmClear && confirmingKey === currentConfirmKey

  const panelTitle = chapterAnnotations
    ? uiText('本章批注', 'Chapter annotations', 'この章の注釈')
    : uiText('批注', 'Annotations', '注釈')

  const clearConfirmTitle = chapterAnnotations
    ? uiText('清空本章批注？', 'Clear chapter annotations?', 'この章の注釈をすべて消去しますか？')
    : uiText('清空批注？', 'Clear annotations?', '注釈をすべて消去しますか？')

  const clearConfirmConsequence = chapterAnnotations
    ? uiText(
        `将删除本章全部 ${annotations.length} 条待修改批注。草稿与正文不受影响。`,
        `All ${annotations.length} pending ${pluralEn(annotations.length, 'annotation')} in this chapter will be deleted. Drafts and manuscript text are not affected.`,
        `この章の未修正の注釈${annotations.length}件をすべて削除します。草稿と本文はそのまま残ります。`,
      )
    : uiText(
        `将删除全部 ${annotations.length} 条待修改批注。当前内容不受影响。`,
        `All ${annotations.length} pending ${pluralEn(annotations.length, 'annotation')} will be deleted. Your text is not affected.`,
        `未修正の注釈${annotations.length}件をすべて削除します。本文はそのまま残ります。`,
      )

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
        <div className="cm-annotations-heading">
          <h2 className="cm-selbar-title cm-annotations-title">{panelTitle} · {annotations.length}</h2>
          <p className="cm-annotations-sub">
            {persisted
              ? uiText('重开作品后自动保留', 'Kept across restarts', '再起動後も自動保持')
              : uiText('离开或关闭后清除', 'Cleared when closed', '閉じると消去')}
          </p>
        </div>
        <Button
          variant="text"
          size="sm"
          onClick={handleClearClick}
        >
          <Trash2 size={13} aria-hidden="true" />
          {needsConfirmClear
            ? uiText('清空…', 'Clear…', 'すべて消去…')
            : uiText('清空', 'Clear', 'すべて消去')}
        </Button>
      </div>
      <div className="cm-annotations-list">
        {staleCount > 0 && (() => {
          const { title, detail } = staleAnnotationCopyText(staleCount, uiText)
          const hasCopy = Boolean(staleCopyTabId && projectKey && chapterNumber !== undefined)
          return (
            <Notice
              tone="warn"
              title={title}
              actions={(hasCopy || onDismissStaleWarning) ? (
                <>
                  {hasCopy && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openStaleAnnotationCopyTab(staleCopyTabId!, projectKey!, chapterNumber!, onDismissStaleWarning)}
                    >
                      {uiText('查看副本', 'View copy', 'コピーを見る')}
                    </Button>
                  )}
                  {onDismissStaleWarning && (
                    <Button variant="text" size="sm" onClick={onDismissStaleWarning}>
                      {uiText('知道了', 'Got it', '確認した')}
                    </Button>
                  )}
                </>
              ) : undefined}
            >
              {detail}
            </Notice>
          )
        })()}
        {annotations.map((annotation, index) => (
          <article className="cm-annotation" key={annotation.id}>
            <p className="cm-annotation-text">{annotation.instruction}</p>
            <button
              type="button"
              className="cm-annotation-quote"
              onClick={() => onLocate(annotation)}
              aria-label={uiText(`定位批注 ${index + 1}`, `Locate annotation ${index + 1}`, `注釈${index + 1}の位置に移動`)}
            >
              {annotation.selectedText}
            </button>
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
        <span>{uiText('选中正文即可继续添加', 'Select text to add more', '本文を選択して追加')}</span>
        <Button variant="primary" size="sm" onClick={onBatchRevision}>
          <Sparkles size={13} aria-hidden="true" />
          {uiText(`统一修改（${annotations.length}）`, `Revise all (${annotations.length})`, `一括修正（${annotations.length}件）`)}
        </Button>
      </div>
      <DangerConfirm
        open={showClearConfirm}
        onOpenChange={open => { if (!open) setConfirmingKey(null) }}
        title={clearConfirmTitle}
        consequence={clearConfirmConsequence}
        recoverability={uiText('清空后无法恢复。', 'Cleared annotations cannot be recovered.', '消去後は復元できません。')}
        confirmLabel={uiText('清空全部', 'Clear all', 'すべて消去')}
        cancelLabel={uiText('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => {
          setConfirmingKey(null)
          onClear()
        }}
      />
    </aside>
  )
}
