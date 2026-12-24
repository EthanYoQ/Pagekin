import { useMemo, useRef, type KeyboardEvent } from 'react'
import { AlertTriangle, Copy, Pencil, ShieldCheck } from 'lucide-react'
import type { WritingLanguage } from '../../shared/writing-language'
import {
  isValidWritingSkillDirectoryName,
  type CustomWritingSkillScope,
} from '../../shared/writing-skills'
import type { LoadedSkill } from '../../services/agent/skill-registry'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/Dialog'
import {
  evaluateEditorDraft,
  formatByteBudget,
  formatBytes,
  formatCompatibilityReasons,
  localizedSkillDescription,
  localizedSkillLabel,
  resolveSkillRawMarkdown,
  SCOPE_COPY,
  skillLabel,
  SOURCE_COPY,
  stageCopy,
  type SkillEditorState,
} from './skill-settings-model'

interface SkillScopeOption {
  readonly value: CustomWritingSkillScope
  readonly label: string
  readonly disabled?: boolean
}

export function SkillScopeSwitch({
  label,
  value,
  hasOpenProject,
  disabled,
  onChange,
}: {
  label: string
  value: CustomWritingSkillScope
  hasOpenProject: boolean
  disabled?: boolean
  onChange: (scope: CustomWritingSkillScope) => void
}) {
  const text = useLocaleStore(state => state.text)
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const effectiveValue: CustomWritingSkillScope = hasOpenProject ? value : 'user'
  const options: readonly SkillScopeOption[] = [
    { value: 'user', label: text(SCOPE_COPY.user[0], SCOPE_COPY.user[1], SCOPE_COPY.user[2]), disabled },
    { value: 'project', label: text(SCOPE_COPY.project[0], SCOPE_COPY.project[1], SCOPE_COPY.project[2]), disabled: disabled || !hasOpenProject },
  ]
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === effectiveValue))

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const enabledIndices = options.flatMap((option, index) => option.disabled ? [] : [index])
    if (enabledIndices.length <= 1) return
    const currentPos = Math.max(0, enabledIndices.indexOf(selectedIndex))
    let nextPos = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextPos = (currentPos + 1) % enabledIndices.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextPos = (currentPos - 1 + enabledIndices.length) % enabledIndices.length
    } else if (event.key === 'Home') {
      nextPos = 0
    } else if (event.key === 'End') {
      nextPos = enabledIndices.length - 1
    }
    if (nextPos < 0) return
    event.preventDefault()
    const targetIndex = enabledIndices[nextPos]
    onChange(options[targetIndex].value)
    buttons.current[targetIndex]?.focus()
  }

  return (
    <div className="pi-seg" role="group" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={element => { buttons.current[index] = element }}
          type="button"
          className="pi-seg-item skill-scope-item"
          aria-pressed={option.value === effectiveValue}
          disabled={option.disabled}
          tabIndex={index === selectedIndex ? 0 : -1}
          onClick={() => { if (!option.disabled) onChange(option.value) }}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

export function SkillViewerDialog({
  skill,
  preferredLanguage,
  onClose,
  onFork,
  onEdit,
}: {
  skill: LoadedSkill | null
  preferredLanguage: WritingLanguage
  onClose: () => void
  onFork: (skill: LoadedSkill) => void
  onEdit: (skill: LoadedSkill) => void
}) {
  const text = useLocaleStore(state => state.text)
  if (!skill) return null
  const rawMarkdown = resolveSkillRawMarkdown(skill, preferredLanguage)
  const canEditInPlace = skill.source !== 'builtin' && isValidWritingSkillDirectoryName(skill.directoryName)

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="skill-dialog">
        <DialogHeader>
          <div className="pi-dialog-heading">
            <DialogTitle>{localizedSkillLabel(skill, text)}</DialogTitle>
            <DialogDescription>{localizedSkillDescription(skill, text)}</DialogDescription>
          </div>
        </DialogHeader>
        <div className="pi-dialog-body">
          <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-[var(--radius-lg)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--ink-2)]">
            <span>
              {text('来源', 'Source', '提供元')}: {text(SOURCE_COPY[skill.source][0], SOURCE_COPY[skill.source][1], SOURCE_COPY[skill.source][2])}
            </span>
            <span>
              {text('建议阶段', 'Suggested stage', '推奨工程')}: {stageCopy(text, skill.writingSkill.suggestedStage)}
            </span>
            <span>
              {text('语言', 'Language', '言語')}: {skill.writingSkill.metadata.language}
            </span>
            <span>
              {text('大小', 'Size', 'サイズ')}: {formatBytes(skill.writingSkill.utf8Bytes)}
            </span>
            <span>
              {text('版本', 'Version', 'バージョン')}: {skill.metadata.version ?? '—'}
            </span>
          </div>
          {skill.bundledFiles.length > 0 && (
            <div className="rounded-[var(--radius-lg)] border border-[var(--rule)] bg-[var(--paper)] px-3 py-2 text-xs text-[var(--ink-2)]">
              <span className="font-medium text-[var(--ink)]">
                {text('附带参考文件', 'Bundled reference files', '付属参照ファイル')}:
              </span>{' '}
              {skill.bundledFiles.map(file => file.path).join(text('、', ', ', '、'))}
            </div>
          )}
          <div className="pi-field">
            <span>SKILL.md</span>
            <pre className="skill-viewer-pre">{rawMarkdown}</pre>
          </div>
        </div>
        <DialogFooter>
          <Button variant="secondary" size="sm" onClick={onClose}>
            {text('关闭', 'Close', '閉じる')}
          </Button>
          {canEditInPlace && (
            <Button variant="secondary" size="sm" onClick={() => onEdit(skill)}>
              <Pencil size={13} aria-hidden />
              {text('编辑…', 'Edit…', '編集…')}
            </Button>
          )}
          <Button variant="primary" size="sm" onClick={() => onFork(skill)}>
            <Copy size={13} aria-hidden />
            {text('复制并编辑…', 'Copy & edit…', '複製して編集…')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function SkillEditorDialog({
  editor,
  hasOpenProject,
  saving,
  errorMessage,
  onChangeMarkdown,
  onChangeScope,
  onRequestClose,
  onSave,
}: {
  editor: SkillEditorState | null
  hasOpenProject: boolean
  saving: boolean
  errorMessage: string | null
  onChangeMarkdown: (markdown: string) => void
  onChangeScope: (scope: CustomWritingSkillScope) => void
  onRequestClose: () => void
  onSave: () => void
}) {
  const text = useLocaleStore(state => state.text)
  const evaluation = useMemo(
    () => editor
      ? evaluateEditorDraft(
          editor.markdown,
          editor.bundledFiles,
          editor.kind === 'edit' ? editor.skill.directoryName : undefined,
        )
      : null,
    [editor],
  )

  if (!editor || !evaluation) return null

  const title = editor.kind === 'create'
    ? text('新建写作 Skill', 'New writing skill', '執筆 Skill を新規作成')
    : editor.kind === 'fork'
      ? text('复制并编辑写作 Skill', 'Copy and edit writing skill', '執筆 Skill を複製して編集')
      : text(`编辑「${skillLabel(editor.skill)}」`, `Edit “${skillLabel(editor.skill)}”`, `「${skillLabel(editor.skill)}」を編集`)

  const subtitle = editor.kind === 'edit'
    ? text(
        '保存后将原地更新，当前作品已绑定的阶段无需重新选择。',
        'Saving updates this skill in place; active stage bindings stay attached.',
        '保存するとそのまま更新され、現在の作品の工程割り当てを選び直す必要はありません。',
      )
    : text(
        '支持中文或英文 YAML 头信息与纯提示词正文，保存时自动校验自包含规则。',
        'Write YAML frontmatter and prompt guidance in Chinese or English; compatibility is checked live.',
        'YAML ヘッダーとプロンプト本文を記述できます。互換性はリアルタイムで検証されます。',
      )

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onRequestClose() }}>
      <DialogContent className="skill-dialog">
        <DialogHeader>
          <div className="pi-dialog-heading">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{subtitle}</DialogDescription>
          </div>
        </DialogHeader>
        <div className="pi-dialog-body">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] bg-[var(--surface)] px-3 py-2 text-xs">
            {editor.kind === 'edit' ? (
              <span className="text-[var(--ink-2)]">
                {text('保存位置', 'Location', '保存先')}:{' '}
                <strong className="font-medium text-[var(--ink)]">
                  {text(SCOPE_COPY[editor.scope][0], SCOPE_COPY[editor.scope][1], SCOPE_COPY[editor.scope][2])}
                </strong>
                {' · '}
                {editor.skill.directoryName}
              </span>
            ) : (
              <>
                <span className="text-[var(--ink-2)]">
                  {text('保存到', 'Save to', '保存先')}
                  {!hasOpenProject && (
                    <span className="ml-2 text-[var(--ink-3)]">
                      {text('（打开作品后可存入当前作品）', '(Open a book to save to it)', '（作品を開くとこの作品に保存できます）')}
                    </span>
                  )}
                </span>
                <SkillScopeSwitch
                  label={text('保存目标作用域', 'Target scope', '保存先の範囲')}
                  value={editor.scope}
                  hasOpenProject={hasOpenProject}
                  disabled={saving}
                  onChange={onChangeScope}
                />
              </>
            )}
          </div>

          {editor.bundledFiles.length > 0 && (
            <div className="rounded-[var(--radius-lg)] border border-[var(--rule)] bg-[var(--paper)] px-3 py-2 text-xs text-[var(--ink-2)]">
              <span className="font-medium text-[var(--ink)]">
                {text('保留附带文件', 'Retained reference files', '保持される付属ファイル')}:
              </span>{' '}
              {editor.bundledFiles.map(file => file.path).join(text('、', ', ', '、'))}
            </div>
          )}

          <label className="pi-field">
            <span className="flex items-center justify-between gap-2">
              <span>{text('SKILL.md 内容', 'SKILL.md content', 'SKILL.md の内容')}</span>
              <span
                className={evaluation.overLimit ? 'font-medium text-[var(--danger)] tabular-nums' : 'text-[var(--ink-2)] tabular-nums'}
              >
                {formatByteBudget(evaluation.effectiveUtf8Bytes)}
              </span>
            </span>
            <textarea
              className="pi-input skill-editor-textarea"
              aria-label={text('SKILL.md 内容', 'SKILL.md content', 'SKILL.md の内容')}
              value={editor.markdown}
              onChange={event => onChangeMarkdown(event.target.value)}
              disabled={saving}
              spellCheck={false}
            />
          </label>

          <div className="rounded-[var(--radius-lg)] border border-[var(--rule)] bg-[var(--paper)] px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {evaluation.canSave ? (
                  <>
                    <ShieldCheck size={15} aria-hidden className="shrink-0 text-[var(--ok)]" />
                    <span className="font-medium text-[var(--ok)]">{text('兼容', 'Compatible', '対応')}</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle size={15} aria-hidden className="shrink-0 text-[var(--warn)]" />
                    <span className="font-medium text-[var(--warn)]">{text('需修正后保存', 'Fix issues before saving', '修正してから保存してください')}</span>
                  </>
                )}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[var(--ink-2)]">
                <span>{text('名称', 'Name', '名前')}: {evaluation.inspection.metadata.name}</span>
                <span>{text('建议阶段', 'Suggested stage', '推奨工程')}: {stageCopy(text, evaluation.inspection.suggestedStage)}</span>
                <span>{text('语言', 'Language', '言語')}: {evaluation.inspection.metadata.language}</span>
              </div>
            </div>
            {evaluation.empty && (
              <p className="mt-1.5 leading-5 text-[var(--warn)]">
                {text('请填写 SKILL.md 正文内容。', 'Enter SKILL.md content before saving.', 'SKILL.md の内容を入力してください。')}
              </p>
            )}
            {!evaluation.empty && evaluation.hasNullByte && (
              <p className="mt-1.5 leading-5 text-[var(--warn)]">
                {text('内容包含无效空字符。', 'Content contains invalid null characters.', '無効な NUL 文字が含まれています。')}
              </p>
            )}
            {!evaluation.empty && evaluation.reasons.length > 0 && (
              <p className="mt-1.5 leading-5 text-[var(--warn)]">
                {formatCompatibilityReasons(evaluation.reasons, text)}
              </p>
            )}
          </div>

          {errorMessage && (
            <p role="alert" className="text-xs text-[var(--danger)]">{errorMessage}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="secondary" size="sm" onClick={onRequestClose} disabled={saving}>
            {text('取消', 'Cancel', 'キャンセル')}
          </Button>
          <Button variant="primary" size="sm" onClick={onSave} aria-busy={saving || undefined} disabled={saving || !evaluation.canSave}>
            {saving ? text('保存中…', 'Saving…', '保存中…') : text('保存 Skill', 'Save skill', 'Skill を保存')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
