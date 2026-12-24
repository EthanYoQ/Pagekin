import { MessageSquareText, Sparkles, Trash2, X } from 'lucide-react'
import type { EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'

export interface EditorAnnotationPanelProps {
  themeName: string
  chapterAnnotations: boolean
  persisted: boolean
  annotations: readonly EditorInlineAnnotation[]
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
  onClear,
  onLocate,
  onRemove,
  onBatchRevision,
}: EditorAnnotationPanelProps) {
  const uiText = useLocaleStore(s => s.text)
  const panelTitle = chapterAnnotations
    ? uiText('本章批注', 'Chapter annotations', 'この章の注釈')
    : uiText('批注', 'Annotations', '注釈')

  return (
    <aside role="region" className="paper-ink cm-annotations" data-theme={themeName} aria-label={panelTitle}>
      <div className="cm-annotations-head">
        <div className="cm-selbar-title">
          <MessageSquareText size={13} aria-hidden="true" />
          {panelTitle} · {annotations.length}
        </div>
        <Button variant="text" size="sm" onClick={onClear}>
          <Trash2 size={13} aria-hidden="true" />
          {uiText('清空', 'Clear', 'すべて消去')}
        </Button>
      </div>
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
              onClick={() => onRemove(annotation.id)}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </article>
        ))}
      </div>
      <div className="cm-annotations-foot">
        <span>
          {persisted
            ? uiText('切页仍保留，关闭作品后清除', 'Kept across tabs; cleared when you close the book.', '画面を切り替えても保持され、作品を閉じると消去されます。')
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
