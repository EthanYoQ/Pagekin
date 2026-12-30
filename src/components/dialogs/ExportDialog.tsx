import { useId, useState } from 'react'
import { CheckCircle2, Download, FileText, Files, Type, XCircle } from 'lucide-react'
import { useProjectStore } from '../../stores/project-store'
import {
  exportNovel,
  type ExportFormat,
  type ExportProjectSnapshot,
} from '../../services/export-service'
import { ipc } from '../../services/ipc-client'
import {
  Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription,
} from '../ui/Dialog'
import { Button } from '../ui/Button'
import { cn } from '../../lib/utils'
import { useLocaleStore } from '../../stores/locale-store'
import {
  captureProjectSession,
  isProjectSessionCurrent,
} from '../project-session-gate'
import type { ExternalDirectoryGrant, ProjectSessionContext } from '../../shared/ipc-channels'
import { resolveWritingLanguage } from '../../shared/writing-language'
import { markUsed } from '../usage-stats/usage-stats-store'

interface Props {
  isOpen: boolean
  onClose: () => void
}

interface ExportTaskState {
  session: ProjectSessionContext
  exporting: boolean
  result: { success: boolean; path?: string; error?: string } | null
}

export default function ExportDialog({ isOpen, onClose }: Props) {
  const currentProject = useProjectStore(s => s.currentProject)
  const formatGroup = useId()
  const [format, setFormat] = useState<ExportFormat>('merged-md')
  const [includeOutline, setIncludeOutline] = useState(true)
  const supportsOutline = format === 'merged-md'
  const [taskState, setTaskState] = useState<ExportTaskState | null>(null)
  const text = useLocaleStore(s => s.text)
  const activeTask = taskState && isProjectSessionCurrent(taskState.session) ? taskState : null
  const exporting = activeTask?.exporting ?? false
  const optionCursor = exporting ? 'cursor-default' : 'cursor-pointer'
  const result = activeTask?.result ?? null

  const handleExport = async () => {
    const projectSession = captureProjectSession(currentProject)
    if (!currentProject || !projectSession) return
    const projectSnapshot: ExportProjectSnapshot = Object.freeze({
      id: projectSession.projectId,
      sessionLease: projectSession.leaseId,
      path: projectSession.projectPath,
      name: currentProject.name,
      novelConfig: Object.freeze({
        genre: currentProject.novelConfig.genre,
        targetAudience: currentProject.novelConfig.targetAudience,
        writingLanguage: resolveWritingLanguage(currentProject.novelConfig.writingLanguage),
      }),
    })
    let destination: ExternalDirectoryGrant | null
    try {
      destination = await ipc.invoke('dialog:select-export-directory')
    } catch {
      if (!isProjectSessionCurrent(projectSession)) return
      setTaskState({
        session: projectSession,
        exporting: false,
        result: { success: false, error: text('选择导出目录失败，请重试。', 'Could not choose an export folder. Try again.', '書き出し先のフォルダーを選択できませんでした。もう一度お試しください。') },
      })
      return
    }
    if (!destination || !isProjectSessionCurrent(projectSession)) return

    const options = {
      format,
      grantId: destination.grantId,
      ...(supportsOutline && { includeOutline }),
    }
    setTaskState({ session: projectSession, exporting: true, result: null })
    let res: Awaited<ReturnType<typeof exportNovel>>
    try {
      res = await exportNovel(options, projectSnapshot, projectSession)
    } catch {
      if (!isProjectSessionCurrent(projectSession)) return
      setTaskState({
        session: projectSession,
        exporting: false,
        result: { success: false, error: text('导出失败，请重试。', 'Export failed. Try again.', '書き出しに失敗しました。もう一度お試しください。') },
      })
      return
    }
    if (res.success) markUsed('usedExport')
    if (!isProjectSessionCurrent(projectSession)) return
    setTaskState({
      session: projectSession,
      exporting: false,
      result: res.success && res.path
        ? { ...res, path: `${destination.displayName}/${res.path}` }
        : res,
    })
  }

  const FORMAT_OPTIONS: Array<{ value: ExportFormat; label: string; desc: string; icon: React.ReactNode }> = [
    { value: 'merged-md', label: text('合并 Markdown', 'Merged Markdown', 'Markdown（全章をまとめる）'), desc: text('全书合并为单个 .md 文件', 'Combine the novel into one .md file', '全章を1つの.mdファイルにまとめます。'), icon: <FileText size={18} /> },
    { value: 'split-md', label: text('分章 Markdown', 'Chapter Markdown', 'Markdown（章ごと）'), desc: text('每章一个独立 .md 文件', 'Create one .md file per chapter', '章ごとに個別の.mdファイルを作成します。'), icon: <Files size={18} /> },
    { value: 'txt', label: text('纯文本 TXT', 'Plain text', 'プレーンテキスト（TXT）'), desc: text('去除格式标记的纯文本', 'Export plain text without formatting', '書式マークを取り除いたテキストです。'), icon: <Type size={18} /> },
  ]

  return (
    <Dialog open={isOpen} onOpenChange={(v) => !v && onClose()}>
      <DialogContent style={{ width: 'calc(100vw - 48px)', maxWidth: 480, maxHeight: 'none', overflow: 'auto' }}>
        <DialogHeader style={{ flexDirection: 'column', gap: 2, paddingRight: 56 }}>
          <DialogTitle className="flex items-center gap-2">
            <Download size={16} className="text-[var(--accent)]" />
            {text('导出项目', 'Export project', 'プロジェクトを書き出す')}
          </DialogTitle>
          <DialogDescription>{text('选择导出格式和目标目录', 'Choose a format and destination folder.', '書き出し形式と保存先のフォルダーを選んでください。')}</DialogDescription>
        </DialogHeader>

        <div className="px-5 py-4 space-y-3">
          <div className="space-y-2" role="radiogroup" aria-label={text('导出格式', 'Export format', '書き出し形式')}>
            {FORMAT_OPTIONS.map((opt) => (
              <label
                key={opt.value}
                className={cn(
                  'flex items-center gap-3 p-3 rounded-lg transition-colors border',
                  optionCursor,
                  format === opt.value
                    ? 'bg-[var(--accent-soft)] border-[var(--accent)]'
                    : 'bg-[var(--surface-2)] border-[var(--rule-strong)]',
                  !exporting && format !== opt.value && 'hover:bg-[var(--sunken)]'
                )}
              >
                <input
                  type="radio" name={formatGroup} value={opt.value} checked={format === opt.value}
                  tabIndex={format === opt.value ? 0 : -1}
                  disabled={exporting} onChange={() => setFormat(opt.value)}
                  aria-label={opt.label} aria-describedby={`${formatGroup}-${opt.value}`}
                  className="pi-focusable accent-[var(--accent)]"
                />
                <span aria-hidden="true" className={cn(
                  'transition-colors',
                  format === opt.value ? 'text-[var(--accent)]' : 'text-[var(--ink-2)]'
                )}>
                  {opt.icon}
                </span>
                <span>
                  <span className="block text-xs font-medium text-[var(--ink)]">{opt.label}</span>
                  <span id={`${formatGroup}-${opt.value}`} className="block text-xs text-[var(--ink-3)]">{opt.desc}</span>
                </span>
              </label>
            ))}
          </div>

          {supportsOutline && (
            <label className={cn('flex items-center gap-2 text-xs text-[var(--ink-2)]', optionCursor)}>
              <input type="checkbox" checked={includeOutline} disabled={exporting} onChange={(e) => setIncludeOutline(e.target.checked)} />
              {text('包含故事大纲', 'Include story outline', '物語のアウトラインを含める')}
            </label>
          )}

          {result && (
            <div role={result.success ? 'status' : 'alert'} className={cn(
              'p-3 rounded-lg text-xs',
              result.success ? 'bg-green-500/10 text-[var(--ok)]' : 'bg-red-500/10 text-[var(--danger)]'
            )}>
              {result.success ? <CheckCircle2 size={14} className="inline mr-1" /> : <XCircle size={14} className="inline mr-1" />}
              {result.success ? text(`已导出到：${result.path}`, `Exported to: ${result.path}`, `書き出し先：${result.path}`) : result.error}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="primary" size="sm" onClick={handleExport} disabled={exporting}>
            <Download size={13} />
            {exporting ? text('导出中...', 'Exporting...', '書き出し中...') : text('选择目录并导出', 'Choose folder and export', 'フォルダーを選んで書き出す')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
