import { useEffect, useState } from 'react'
import { displayedErrorMessage } from '../../i18n/app-errors'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { Check } from '../ui/Check'
import UsageStatsContents from './UsageStatsContents'
import { useUsageStats } from './usage-stats-store'

export default function UsageStatsRow() {
  const text = useLocaleStore(s => s.text)
  const { view, load, choose } = useUsageStats()
  const [showContents, setShowContents] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => { void load() }, [load])

  if (view.state === 'unavailable') return null
  const title = text('匿名使用统计', 'Anonymous usage statistics', '匿名の利用統計')
  const change = async (enabled: boolean) => {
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
    <div className="stage-set-row">
      <div>
        <p className="stage-set-row-title">{title}</p>
        <p className="stage-set-row-desc">{view.state === 'stopped'
          ? text('统计已经停止收集，书童不再记录或发送。', 'Collection has ended. Pagekin no longer records or sends anything.', '収集は終了しました。書童は記録も送信も行いません。')
          : text(
            '每周发送一次用了哪些功能、定稿了多少章。不发送作品内容、书名、提示词、文件路径和 API Key。',
            'Once a week, sends which features you used and how many chapters you finalized. Never sends your writing, book titles, prompts, file paths or API keys.',
            '使った機能と定稿した章の数を週に1回送信します。作品の内容、タイトル、プロンプト、ファイルのパス、APIキーは送信しません。',
          )}</p>
        {error && <p className="stage-set-error" role="alert">{error}</p>}
      </div>
      <div className="stage-set-row-ctl">
        <Button variant="text" size="sm" aria-expanded={showContents} onClick={() => setShowContents(shown => !shown)}>{text('查看内容', 'View contents', '内容を見る')}</Button>
        <Check kind="switch" checked={view.state === 'on'} disabled={saving || view.state === 'stopped'} onChange={enabled => void change(enabled)}
          label={<span className="stage-visually-hidden">{title}</span>} />
      </div>
      {showContents && <div className="stage-set-row-extra"><UsageStatsContents view={view} /></div>}
    </div>
  )
}
