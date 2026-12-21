import type { ReactNode } from 'react'
import { Globe, FolderOpen, RotateCcw } from 'lucide-react'
import { Button } from '../ui/Button'
import { useLocaleStore } from '../../stores/locale-store'
import type { PromptSource } from '../../services/prompt-catalog'

const SOURCE_CONFIG = {
  builtin: { label: '内置', labelEn: 'Built-in', labelJa: '組み込み', color: 'var(--ink-3)', bg: 'var(--sunken)' },
  global: { label: '全局', labelEn: 'Global', labelJa: '全体', color: 'var(--color-info)', bg: 'color-mix(in srgb, var(--color-info) 10%, transparent)' },
  project: { label: '项目', labelEn: 'Project', labelJa: 'プロジェクト', color: 'var(--ok)', bg: 'color-mix(in srgb, var(--color-success) 10%, transparent)' },
} as const

export function PromptSourceBadge({ source }: { source: PromptSource | undefined }) {
  const text = useLocaleStore(s => s.text)
  const conf = source && SOURCE_CONFIG[source]
  if (!conf) return null
  return (
    <span
      className="text-[0.65rem] px-1.5 py-0.5 rounded-full font-medium flex-shrink-0"
      style={{ color: conf.color, backgroundColor: conf.bg }}
    >
      {text(conf.label, conf.labelEn, conf.labelJa)}
    </span>
  )
}

export function PromptScopeSaveButtons({
  saving,
  projectSession,
  source,
  onSaveGlobal,
  onSaveProject,
  onReset,
  children,
}: {
  saving: boolean
  projectSession: boolean
  source: PromptSource | undefined
  onSaveGlobal: () => void
  onSaveProject: () => void
  onReset?: () => void
  children?: ReactNode
}) {
  const text = useLocaleStore(s => s.text)
  return (
    <div className="flex items-center gap-2 pt-1">
      <Button
        variant="secondary"
        size="sm"
        onClick={onSaveGlobal}
        disabled={saving}
        title={text('保存到全局配置（所有小说生效）', 'Save globally for all novels', '全体設定に保存（すべての作品に適用）')}
      >
        <Globe size={12} />
        {text('保存到全局', 'Save globally', '全体設定に保存')}
      </Button>
      <Button
        variant="secondary"
        size="sm"
        onClick={onSaveProject}
        disabled={saving || !projectSession}
        title={projectSession ? text('保存到当前项目（仅此小说生效）', 'Save for this project only', 'このプロジェクトに保存（この作品にのみ適用）') : text('请先打开一个项目', 'Open a project first', '先にプロジェクトを開いてください。')}
      >
        <FolderOpen size={12} />
        {text('保存到项目', 'Save to project', 'プロジェクトに保存')}
      </Button>
      {onReset && (
        <Button
          variant="text"
          size="sm"
          onClick={onReset}
          disabled={saving || source === 'builtin'}
          title={text('恢复为内置默认版本', 'Restore built-in default', '組み込みのデフォルト設定に戻す')}
        >
          <RotateCcw size={12} />
          {text('恢复默认', 'Restore default', 'デフォルトに戻す')}
        </Button>
      )}
      {children}
    </div>
  )
}
