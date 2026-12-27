import { useId } from 'react'
import { ipc } from '../../../services/ipc-client'
import type { KnowledgeRebuildProgress } from '../../../shared/ipc-channels'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { rebuildProgressText } from './run-format'

export function StopRebuildButton({ projectPath, variant = 'text' }: { projectPath: string; variant?: 'text' | 'secondary' }) {
  const text = useLocaleStore(s => s.text)
  return (
    <Button variant={variant} size="sm" aria-label={text('停止重建检索', 'Stop rebuilding search', '検索の再構築を停止')} onClick={() => void ipc.invoke('kb:rebuild-stop', projectPath)}>
      {text('停止', 'Stop', '停止')}
    </Button>
  )
}

export function KnowledgeRebuildCard({ progress }: { progress: KnowledgeRebuildProgress }) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(activeInterfaceLocale)
  const titleId = useId()
  const max = Math.max(1, progress.total)
  const ratio = progress.total > 0 ? Math.min(1, Math.max(0, progress.done / progress.total)) : 0
  const meta = [
    rebuildProgressText(progress, text, locale),
    text('可以照常写', 'you can keep writing', '執筆は続けられます'),
  ].filter(Boolean).join(text(' · ', ' · ', '・'))
  return (
    <article className="run-card" aria-labelledby={titleId}>
      <header className="run-card-head">
        <div className="run-card-heading">
          <h3 id={titleId} className="run-card-title">{text('重建知识库检索', 'Rebuild knowledge base search', 'ナレッジベースの検索を再構築')}</h3>
          <p className="run-card-meta" role="status">{meta}</p>
        </div>
        <div className="run-card-actions"><StopRebuildButton projectPath={progress.projectPath} /></div>
      </header>
      <div
        className="run-progress"
        role="progressbar"
        aria-labelledby={titleId}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.min(progress.done, max)}
      >
        <span style={{ width: `${ratio * 100}%` }} />
      </div>
    </article>
  )
}
