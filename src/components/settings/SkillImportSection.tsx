import { useState, type DragEvent } from 'react'
import {
  AlertTriangle,
  Download,
  FilePlus2,
  FileText,
  FolderOpen,
  Link2,
  RefreshCw,
  ShieldCheck,
  Upload,
} from 'lucide-react'
import {
  MAX_WRITING_SKILL_BYTES,
  type CustomWritingSkillScope,
  type LocalWritingSkillSourceKind,
} from '../../shared/writing-skills'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { SegmentedControl } from '../ui/SegmentedControl'
import { SETTINGS_FIELD } from './settings-field'
import { cn } from '../../lib/utils'
import {
  formatBytes,
  formatCompatibilityReasons,
  LOCAL_SOURCE_COPY,
  scopeSegmentOptions,
  stageCopy,
  type SkillCandidate,
} from './skill-settings-model'

function hasDroppedFilePayload(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  if (dataTransfer.files && dataTransfer.files.length > 0) return true
  return Array.from(dataTransfer.types ?? []).includes('Files')
}

function CandidateCard({
  candidate,
  busy,
  installScope,
  hasOpenProject,
  onChangeScope,
  onInstall,
}: {
  candidate: SkillCandidate
  busy: boolean
  installScope: CustomWritingSkillScope
  hasOpenProject: boolean
  onChangeScope: (scope: CustomWritingSkillScope) => void
  onInstall: () => void
}) {
  const text = useLocaleStore(state => state.text)
  const { inspection } = candidate
  const local = candidate.origin === 'local' ? candidate.inspection : null
  const sourceLabel = local
    ? text(`${LOCAL_SOURCE_COPY[local.sourceKind][0]} ${local.sourceName}`, `${LOCAL_SOURCE_COPY[local.sourceKind][1]} ${local.sourceName}`, `${LOCAL_SOURCE_COPY[local.sourceKind][2]} ${local.sourceName}`)
    : 'GitHub'
  const effectiveScope: CustomWritingSkillScope = hasOpenProject ? installScope : 'user'

  return (
    <div role="group" aria-label={text('待安装的 Skill', 'Skill to install', 'インストール予定の Skill')} className="rounded-[var(--radius-panel)] border border-[var(--rule)] bg-[var(--paper)] px-4 py-3">
      <div className="flex flex-wrap items-start gap-3">
        {inspection.compatible
          ? <ShieldCheck size={17} aria-hidden className="mt-0.5 shrink-0 text-[var(--ok)]" />
          : <AlertTriangle size={17} aria-hidden className="mt-0.5 shrink-0 text-[var(--warn)]" />}
        <div className="min-w-0 flex-1 basis-56">
          <div className="break-words text-sm font-medium text-[var(--ink)]">{inspection.metadata.name}</div>
          <p className="mt-0.5 break-words text-xs leading-5 text-[var(--ink-3)]">{inspection.metadata.description}</p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--ink-2)]">
            <span>{text('来源', 'Source', '提供元')}: {sourceLabel}</span>
            <span>{text('建议阶段', 'Suggested stage', '推奨工程')}: {stageCopy(text, inspection.suggestedStage)}</span>
            <span>{text('语言', 'Language', '言語')}: {inspection.metadata.language}</span>
            <span>{text('大小', 'Size', 'サイズ')}: {formatBytes(inspection.utf8Bytes)}</span>
          </div>
          {local && local.bundledFiles.length > 0 && (
            <p className="mt-2 break-words text-xs leading-5 text-[var(--ink-2)]">
              {text('并入提示词', 'Merged into the prompt', 'プロンプトに含めるファイル')}: {local.bundledFiles.join(text('、', ', ', '、'))}
            </p>
          )}
          {local && local.unbundledReferences.length > 0 && (
            <p className="mt-1 break-words text-xs leading-5 text-[var(--ink-3)]">
              {text(
                `SKILL.md 引用了这些文件，但它们不会随 Skill 安装，模型看不到：${local.unbundledReferences.join('、')}`,
                `SKILL.md links to these files, but they are not installed with the skill and the model cannot see them: ${local.unbundledReferences.join(', ')}`,
                `${local.unbundledReferences.join('、')}は SKILL.md の参照先ですが、インストールされないためモデルからは見えません。`,
              )}
            </p>
          )}
          {local && local.skippedFiles.length > 0 && (
            <p className="mt-1 break-words text-xs leading-5 text-[var(--ink-3)]">
              {text(
                `不会安装（写作流程只读取提示词，用不到这些文件）：${local.skippedFiles.join('、')}`,
                `Not installed (writing workflows only read the prompt and cannot use these files): ${local.skippedFiles.join(', ')}`,
                `執筆工程ではプロンプトだけを読み取るため、${local.skippedFiles.join('、')}はインストールしません。`,
              )}
            </p>
          )}
          {!inspection.compatible && (
            <p role="alert" className="mt-2 text-xs leading-5 text-[var(--ink-2)]">
              {formatCompatibilityReasons(inspection.reasons, text)}
              {local?.sourceKind === 'file' && inspection.reasons.includes('relative-reference') && text(
                '。含附带文件请导入文件夹或 .zip。',
                '. If it comes with other files, import a folder or .zip archive.',
                '。付属ファイルがある場合は、フォルダーまたは .zip でインポートしてください。',
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            label={text('安装目标作用域', 'Install target scope', 'インストール先の範囲')}
            options={scopeSegmentOptions(text, hasOpenProject, busy)}
            value={effectiveScope}
            onChange={onChangeScope}
          />
          <Button variant="primary" size="sm" onClick={onInstall} disabled={busy || !inspection.compatible}>
            <Download size={13} aria-hidden />
            {text('确认安装', 'Confirm install', 'インストールを確定')}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function SkillImportSection({
  busy,
  sourceUrl,
  candidate,
  installScope,
  hasOpenProject,
  error,
  onChangeSourceUrl,
  onInspectSource,
  onPickLocal,
  onDropFiles,
  onOpenCreate,
  onChangeInstallScope,
  onInstallCandidate,
}: {
  busy: boolean
  sourceUrl: string
  candidate: SkillCandidate | null
  installScope: CustomWritingSkillScope
  hasOpenProject: boolean
  error: string | null
  onChangeSourceUrl: (value: string) => void
  onInspectSource: () => void
  onPickLocal: (kind: LocalWritingSkillSourceKind) => void
  onDropFiles: (files: readonly File[]) => void
  onOpenCreate: () => void
  onChangeInstallScope: (scope: CustomWritingSkillScope) => void
  onInstallCandidate: () => void
}) {
  const text = useLocaleStore(state => state.text)
  const [dragOver, setDragOver] = useState(false)

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDroppedFilePayload(event.dataTransfer)) return
    event.preventDefault()
    if (busy) return
    event.dataTransfer.dropEffect = 'copy'
    if (!dragOver) setDragOver(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOver(false)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDroppedFilePayload(event.dataTransfer)) return
    event.preventDefault()
    setDragOver(false)
    if (busy) return
    const files = Array.from(event.dataTransfer.files ?? [])
    if (files.length === 0) return
    onDropFiles(files)
  }

  return (
    <section className="space-y-3" aria-labelledby="writing-skill-source-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h3 id="writing-skill-source-title" className="text-sm font-semibold text-[var(--ink)]">
            {text('导入与创建写作 Skill', 'Import or create a writing skill', '執筆 Skill のインポートと作成')}
          </h3>
          <p className="mt-1 text-xs leading-5 text-[var(--ink-3)]">
            {text(
              '支持拖入或选择 .md、.markdown、.txt、.zip 与文件夹（支持中文名称与附带参考文本）。只并入纯文本指导，脚本、hook、子代理和工具调用不会安装。',
              'Drop or choose a .md, .markdown, .txt, .zip archive, or folder (Unicode names and referenced text included). Scripts, hooks, subagents, and tool calls are never installed.',
              '.md、.markdown、.txt、.zip、またはフォルダーをドロップ・選択できます。プロンプトテキストと参照テキストのみを取り込み、スクリプト、hook、サブエージェント、ツール呼び出しはインストールしません。',
            )}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={onOpenCreate} disabled={busy}>
          <FilePlus2 size={13} aria-hidden />
          {text('新建 Skill…', 'New skill…', 'Skill を新規作成…')}
        </Button>
      </div>

      <div className="overflow-hidden rounded-[var(--radius-panel)] border border-[var(--rule)] bg-[var(--paper)]">
        <div className="p-3">
          <div
            data-testid="skill-dropzone"
            data-drag-over={dragOver ? 'true' : undefined}
            data-disabled={busy ? 'true' : undefined}
            aria-disabled={busy || undefined}
            onDragEnter={handleDragOver}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className="skill-dropzone flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
          >
            <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
              <Upload size={18} aria-hidden className="mt-0.5 shrink-0 text-[var(--ink-2)]" />
              <div className="min-w-0">
                <div className="text-sm font-medium text-[var(--ink)]">
                  {dragOver
                    ? text('松开以只读检查该 Skill', 'Release to inspect this skill', 'ドロップしてこの Skill を確認')
                    : text('拖拽文件、.zip 或文件夹到这里，或用按钮选择', 'Drop a file, .zip, or folder here, or use the buttons to choose', 'ファイル、.zip、またはフォルダーをここにドロップするかボタンで選択')}
                </div>
                <p className="mt-0.5 text-xs text-[var(--ink-3)]">
                  {text(
                    `支持 SKILL.md、单文件 .md/.txt、.zip 压缩包或文件夹，合并后不超过 ${MAX_WRITING_SKILL_BYTES / 1024} KiB`,
                    `Supports SKILL.md, standalone .md/.txt, .zip archives, or folders up to ${MAX_WRITING_SKILL_BYTES / 1024} KiB merged`,
                    `SKILL.md、単体 .md/.txt、.zip、またはフォルダーに対応（結合後の上限：${MAX_WRITING_SKILL_BYTES / 1024} KiB）`,
                  )}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" onClick={() => onPickLocal('file')} disabled={busy}>
                <FileText size={13} aria-hidden />
                {text('选择文件/压缩包', 'Choose file / ZIP', 'ファイル／ZIPを選択')}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => onPickLocal('folder')} disabled={busy}>
                <FolderOpen size={13} aria-hidden />
                {text('选择文件夹', 'Choose folder', 'フォルダーを選択')}
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-2 border-t border-[var(--rule)] px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--ink-2)]">
            <Link2 size={13} aria-hidden />
            {text('从 GitHub 导入（支持仓库、目录或任意 .md/.txt 链接）', 'Import from GitHub (repository, folder, or any .md/.txt link)', 'GitHub からインポート（リポジトリ、フォルダー、任意の .md/.txt リンク）')}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1 basis-48">
              <Input
                value={sourceUrl}
                onChange={event => onChangeSourceUrl(event.target.value)}
                placeholder="https://github.com/owner/repository/blob/main/SKILL.md"
                aria-label={text('GitHub Skill 地址', 'GitHub skill URL', 'GitHub の Skill のURL')}
                className={cn('w-full', SETTINGS_FIELD)}
              />
            </div>
            <Button variant="secondary" size="sm" onClick={onInspectSource} disabled={busy || !sourceUrl.trim()}>
              <RefreshCw size={13} aria-hidden className={busy ? 'animate-spin' : ''} />
              {text('只读检查', 'Inspect', '読み取り専用で確認')}
            </Button>
          </div>
        </div>
      </div>
      {candidate && (
        <CandidateCard
          candidate={candidate}
          busy={busy}
          installScope={installScope}
          hasOpenProject={hasOpenProject}
          onChangeScope={onChangeInstallScope}
          onInstall={onInstallCandidate}
        />
      )}
      {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
    </section>
  )
}
