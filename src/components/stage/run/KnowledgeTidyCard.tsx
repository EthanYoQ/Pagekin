import { useId } from 'react'
import { ipc } from '../../../services/ipc-client'
import type { KnowledgeTidyProgress } from '../../../shared/ipc-channels'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'

export function KnowledgeTidyCard({ progress }: { progress: KnowledgeTidyProgress }) {
  const text = useLocaleStore(s => s.text)
  const titleId = useId()
  const { projectPath, step, total, stopping } = progress
  const max = Math.max(1, total)
  const completed = total > 0 ? Math.max(0, Math.min(total, step - 1)) : 0
  const ratio = total > 0 ? completed / total : 0
  const meta = stopping
    ? text('做完这一步就停，以后会再整理', 'Stops after this step and tidies again later', 'この手順が終わると停止します。整理はまた後で行います')
    : step === 1
      ? text(`资料已存好 · 第 ${step} 步，共 ${total} 步`, `Material saved · Step ${step} of ${total}`, `資料は保存済み・全${total}手順中の${step}番目`)
      : text(`第 ${step} 步，共 ${total} 步 · 可以照常写`, `Step ${step} of ${total} · You can keep writing`, `全${total}手順中の${step}番目・執筆は続けられます`)
  return (
    <article className="run-card" aria-labelledby={titleId}>
      <header className="run-card-head">
        <div className="run-card-heading">
          <h3 id={titleId} className="run-card-title">{text('整理知识库', 'Tidy knowledge base', 'ナレッジベースを整理')}</h3>
          <p className="run-card-meta" role="status">{meta}</p>
        </div>
        {!stopping && (
          <div className="run-card-actions">
            <Button variant="text" size="sm" aria-label={text('停止整理知识库', 'Stop tidying the knowledge base', 'ナレッジベースの整理を停止')} onClick={() => void ipc.invoke('kb:tidy-stop', projectPath)}>
              {text('停止', 'Stop', '停止')}
            </Button>
          </div>
        )}
      </header>
      <div
        className="run-progress"
        role="progressbar"
        aria-labelledby={titleId}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={completed}
      >
        <span style={{ width: `${ratio * 100}%` }} />
      </div>
    </article>
  )
}
