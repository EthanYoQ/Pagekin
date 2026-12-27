import { useState, type DragEvent } from 'react'
import {
  AlertTriangle,
  ChevronRight,
  FileText,
  FolderOpen,
  ShieldCheck,
  Upload,
} from 'lucide-react'
import type { CustomWritingSkillScope, LocalWritingSkillSourceKind } from '../../shared/writing-skills'
import { useLocaleStore } from '../../stores/locale-store'
import { InkDialog } from '../stage/InkDialog'
import { Button } from '../ui/Button'
import { SegmentedControl } from '../ui/SegmentedControl'
import {
  formatCompatibilityReasons,
  languageLabel,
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

function CandidateSummary({ candidate }: { candidate: SkillCandidate }) {
  const text = useLocaleStore(state => state.text)
  const { inspection } = candidate
  const local = candidate.origin === 'local' ? candidate.inspection : null
  const sourceLabel = local
    ? text(
        `${LOCAL_SOURCE_COPY[local.sourceKind][0]} ${local.sourceName}`,
        `${LOCAL_SOURCE_COPY[local.sourceKind][1]} ${local.sourceName}`,
        `${LOCAL_SOURCE_COPY[local.sourceKind][2]} ${local.sourceName}`,
      )
    : 'GitHub'
  const hasFileDetails = Boolean(
    local && (local.bundledFiles.length > 0 || local.unbundledReferences.length > 0 || local.skippedFiles.length > 0),
  )
  const listSep = text('、', ', ', '、')
  const metaParts = [
    sourceLabel,
    text(`适合 ${stageCopy(text, inspection.suggestedStage)}`, `Best for ${stageCopy(text, inspection.suggestedStage)}`, `${stageCopy(text, inspection.suggestedStage)}向け`),
    languageLabel(inspection.metadata.language, text),
  ].filter(Boolean)

  return (
    <div
      role="group"
      aria-label={text('待安装的 Skill', 'Skill to install', 'インストール予定の Skill')}
      className="skills-candidate"
      data-incompatible={!inspection.compatible || undefined}
    >
      {inspection.compatible
        ? <ShieldCheck size={16} aria-hidden className="skills-candidate-icon" />
        : <AlertTriangle size={16} aria-hidden className="skills-candidate-icon" />}
      <div className="skills-candidate-body">
        <p className="skills-candidate-title">{inspection.metadata.name}</p>
        <p className="skills-candidate-meta">{metaParts.join(' · ')}</p>
        {inspection.metadata.description && (
          <p className="skills-candidate-desc">{inspection.metadata.description}</p>
        )}
        {hasFileDetails && local && (
          <details className="skills-details">
            <summary>
              <ChevronRight size={14} aria-hidden />
              <span>{text('包含的文件', 'Included files', '含まれるファイル')}</span>
            </summary>
            <div className="skills-details-body">
              {local.bundledFiles.length > 0 && (
                <p>
                  {text('并入指导内容', 'Merged into guidance', '指導内容に含めるファイル')}{text('：', ': ', '：')}
                  {local.bundledFiles.join(listSep)}
                </p>
              )}
              {local.unbundledReferences.length > 0 && (
                <p>
                  {text(
                    `正文提到了这些文件，但不会随 Skill 安装，AI 看不到：${local.unbundledReferences.join('、')}`,
                    `Referenced in the text, but not installed with the skill so the AI cannot see them: ${local.unbundledReferences.join(', ')}`,
                    `${local.unbundledReferences.join('、')}は本文で参照されていますが、インストールされないため AI からは見えません。`,
                  )}
                </p>
              )}
              {local.skippedFiles.length > 0 && (
                <p>
                  {text(
                    `不会安装（写作只读文字指导，用不到这些文件）：${local.skippedFiles.join('、')}`,
                    `Not installed (writing only reads text guidance and does not use these files): ${local.skippedFiles.join(', ')}`,
                    `執筆ではテキストの指導だけを読むため、${local.skippedFiles.join('、')}はインストールしません。`,
                  )}
                </p>
              )}
            </div>
          </details>
        )}
        {!inspection.compatible && (
          <p role="alert" className="skills-field-error">
            {formatCompatibilityReasons(inspection.reasons, text)}
            {local?.sourceKind === 'file' && inspection.reasons.includes('relative-reference') && text(
              '。含附带文件请导入文件夹或 .zip。',
              '. If it comes with other files, import a folder or .zip archive.',
              '。付属ファイルがある場合は、フォルダーまたは .zip でインポートしてください。',
            )}
          </p>
        )}
      </div>
    </div>
  )
}

export function SkillImportDialog({
  open,
  busy,
  sourceUrl,
  candidate,
  installScope,
  hasOpenProject,
  error,
  onClose,
  onChangeSourceUrl,
  onInspectSource,
  onPickLocal,
  onDropFiles,
  onChangeInstallScope,
  onInstallCandidate,
}: {
  open: boolean
  busy: boolean
  sourceUrl: string
  candidate: SkillCandidate | null
  installScope: CustomWritingSkillScope
  hasOpenProject: boolean
  error: string | null
  onClose: () => void
  onChangeSourceUrl: (value: string) => void
  onInspectSource: () => void
  onPickLocal: (kind: LocalWritingSkillSourceKind) => void
  onDropFiles: (files: readonly File[]) => void
  onChangeInstallScope: (scope: CustomWritingSkillScope) => void
  onInstallCandidate: () => void
}) {
  const text = useLocaleStore(state => state.text)
  const [dragOver, setDragOver] = useState(false)
  const effectiveScope: CustomWritingSkillScope = hasOpenProject ? installScope : 'user'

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
    <InkDialog
      open={open}
      onOpenChange={nextOpen => { if (!nextOpen && !busy) onClose() }}
      className="skills-import-dialog"
      title={text('导入 Skill', 'Import skill', 'Skill をインポート')}
      description={text(
        '拖入 Skill 文件、压缩包或文件夹，只导入文字指导。',
        'Drop a skill file, archive, or folder. Only plain text guidance is imported.',
        'Skill ファイル、圧縮ファイル、またはフォルダーをドロップします。テキストの指導内容だけを取り込みます。',
      )}
      footer={(
        <div className="skills-import-foot">
          <div className="skills-import-foot-scope">
            <SegmentedControl
              label={text('安装目标作用域', 'Install target scope', 'インストール先の範囲')}
              options={scopeSegmentOptions(text, hasOpenProject, busy)}
              value={effectiveScope}
              onChange={onChangeInstallScope}
            />
          </div>
          <Button variant="text" onClick={onClose} disabled={busy}>
            {text('取消', 'Cancel', 'キャンセル')}
          </Button>
          <Button
            variant="primary"
            onClick={onInstallCandidate}
            disabled={busy || !candidate?.inspection.compatible}
          >
            {text('安装', 'Install', 'インストール')}
          </Button>
        </div>
      )}
    >
      <div
        data-testid="skill-dropzone"
        data-drag-over={dragOver ? 'true' : undefined}
        data-disabled={busy ? 'true' : undefined}
        aria-disabled={busy || undefined}
        onDragEnter={handleDragOver}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="skills-dropzone"
      >
        <div className="skills-dropzone-head">
          <Upload size={18} aria-hidden className="skills-dropzone-icon" />
          <p className="skills-dropzone-prompt">
            {dragOver
              ? text('松开后开始检查', 'Release to inspect this skill', 'ドロップして内容を確認')
              : text('把文件、.zip 压缩包或文件夹拖到这里', 'Drop a file, .zip archive, or folder here', 'ファイル、.zip、またはフォルダーをここにドロップ')}
          </p>
        </div>
        <div className="skills-dropzone-actions">
          <Button variant="secondary" size="sm" onClick={() => onPickLocal('file')} disabled={busy}>
            <FileText size={13} aria-hidden />
            {text('选择文件', 'Choose file', 'ファイルを選択')}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onPickLocal('folder')} disabled={busy}>
            <FolderOpen size={13} aria-hidden />
            {text('选择文件夹', 'Choose folder', 'フォルダーを選択')}
          </Button>
        </div>
      </div>

      <details className="skills-details">
        <summary>
          <ChevronRight size={14} aria-hidden />
          <span>{text('从 GitHub 导入', 'Import from GitHub', 'GitHub からインポート')}</span>
        </summary>
        <div className="skills-details-body">
          <div className="skills-github-row">
            <input
              type="url"
              className="pi-input skills-github-input"
              value={sourceUrl}
              onChange={event => onChangeSourceUrl(event.target.value)}
              placeholder="https://github.com/owner/repository/blob/main/SKILL.md"
              aria-label={text('GitHub Skill 地址', 'GitHub skill URL', 'GitHub の Skill のURL')}
              disabled={busy}
            />
            <Button
              variant="secondary"
              size="sm"
              onClick={onInspectSource}
              disabled={busy || !sourceUrl.trim()}
            >
              {text('检查', 'Inspect', '確認')}
            </Button>
          </div>
        </div>
      </details>

      <details className="skills-details">
        <summary>
          <ChevronRight size={14} aria-hidden />
          <span>{text('支持哪些文件', 'Supported files', '対応しているファイル')}</span>
        </summary>
        <div className="skills-details-body">
          <p>{text(
            '支持 .md、.markdown、.txt、.zip 压缩包和文件夹，附带的参考文本会一起检查。',
            'Supports .md, .markdown, .txt, .zip archives, and folders, including referenced plain-text notes.',
            '.md、.markdown、.txt、.zip、およびフォルダーに対応しています。参照先のテキスト資料も一緒に確認します。',
          )}</p>
          <p>{text(
            '只导入文字指导，脚本和其他自动执行扩展都不会安装。',
            'Only plain text guidance is installed. Scripts and other automation extensions are skipped.',
            'テキストの指導内容だけを取り込み、スクリプトやその他の自動実行拡張はインストールしません。',
          )}</p>
        </div>
      </details>

      {error && <p role="alert" className="skills-field-error">{error}</p>}

      {candidate && <CandidateSummary candidate={candidate} />}
    </InkDialog>
  )
}
