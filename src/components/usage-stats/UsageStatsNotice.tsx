import { useEffect, useState } from 'react'
import { displayedErrorMessage } from '../../i18n/app-errors'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { InkDialog } from '../stage/InkDialog'
import { Button } from '../ui/Button'
import UsageStatsContents from './UsageStatsContents'
import { useUsageStats } from './usage-stats-store'

export default function UsageStatsNotice() {
  const text = useLocaleStore(s => s.text)
  const { view, asking, ask, answerLater, choose } = useUsageStats()
  const [showContents, setShowContents] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => { void ask() }, [ask])

  if (!asking || view.state === 'unavailable') return null
  const answer = async (enabled: boolean) => {
    setSaving(true)
    setError(null)
    try {
      await choose(enabled)
    } catch (cause) {
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <InkDialog
      open
      onOpenChange={open => { if (!open) answerLater() }}
      keepOnOutsideClick
      title={text('书童想知道哪些功能有用', 'Pagekin would like to know which features are useful', 'どの機能が役に立っているか教えてください')}
      footer={(
        <div className="usage-stats-choices">
          <Button variant="secondary" disabled={saving} onClick={() => void answer(false)}>{text('关闭统计', 'Turn off', '無効にする')}</Button>
          <Button variant="secondary" disabled={saving} onClick={() => void answer(true)}>{text('知道了', 'Got it', '了解')}</Button>
        </div>
      )}
    >
      <p className="pi-dialog-text">{text(
        '书童会每周发送一次匿名使用统计，例如用了哪些功能、定稿了多少章。新用户还会发送配置和首次写作的进度。',
        'Pagekin sends anonymous usage statistics once a week, such as which features you used and how many chapters you finalized. For new users it also sends progress through setup and first writing.',
        '書童は、使った機能や定稿した章の数などの匿名の利用統計を週に1回送信します。新規ユーザーの場合は、設定と最初の執筆の進み具合も送信します。',
      )}</p>
      <p className="pi-dialog-text">{text(
        '不发送作品内容、书名、提示词、文件路径和 API Key。随时可以在设置里关闭。',
        'It never sends your writing, book titles, prompts, file paths or API keys. You can turn it off in Settings at any time.',
        '作品の内容、タイトル、プロンプト、ファイルのパス、APIキーは送信しません。設定からいつでも無効にできます。',
      )}</p>
      <div>
        <Button variant="text" size="sm" className="usage-stats-reveal" aria-expanded={showContents} onClick={() => setShowContents(shown => !shown)}>
          {text('查看会发送什么', 'See what is sent', '送信する内容を見る')}
        </Button>
      </div>
      {showContents && <UsageStatsContents view={view} />}
      {error && <p className="stage-dialog-error" role="alert">{error}</p>}
    </InkDialog>
  )
}
