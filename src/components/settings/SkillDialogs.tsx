import { useId, useMemo } from 'react'
import { ChevronRight } from 'lucide-react'
import type { WritingLanguage } from '../../shared/writing-language'
import {
  canonicalWritingSkillPathKey,
  type CustomWritingSkillScope,
} from '../../shared/writing-skills'
import type { LoadedSkill } from '../../services/agent/skill-registry'
import { useLocaleStore } from '../../stores/locale-store'
import { InkDialog } from '../stage/InkDialog'
import { Button } from '../ui/Button'
import { Notice } from '../ui/Notice'
import { SegmentedControl } from '../ui/SegmentedControl'
import {
  canEditWritingSkillInPlace,
  evaluateEditorDraft,
  formatCompatibilityReasons,
  isApproachingSkillLimit,
  languageLabel,
  localizedSkillDescription,
  localizedSkillLabel,
  resolveSkillRawMarkdown,
  SCOPE_COPY,
  scopeSegmentOptions,
  skillLabel,
  SOURCE_COPY,
  stageCopy,
  stripSkillFrontmatter,
  type SkillEditorState,
} from './skill-settings-model'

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
  const rawMarkdown = skill ? resolveSkillRawMarkdown(skill, preferredLanguage) : ''
  const guidanceBody = skill ? stripSkillFrontmatter(rawMarkdown) : ''
  const canEditInPlace = skill ? canEditWritingSkillInPlace(skill) : false
  const listSeparator = text('、', ', ', '、')
  const metaSummary = skill
    ? [
        text(...SOURCE_COPY[skill.source]),
        text(
          `适合 ${stageCopy(text, skill.writingSkill.suggestedStage)}`,
          `Best for ${stageCopy(text, skill.writingSkill.suggestedStage)}`,
          `${stageCopy(text, skill.writingSkill.suggestedStage)}向け`,
        ),
        languageLabel(skill.writingSkill.metadata.language, text),
      ].filter(Boolean).join(' · ')
    : ''

  return (
    <InkDialog
      open={skill !== null}
      onOpenChange={open => { if (!open) onClose() }}
      className="skills-dialog-wide"
      title={skill ? localizedSkillLabel(skill, text) : ''}
      description={skill ? localizedSkillDescription(skill, text) : undefined}
      footer={skill ? (
        <>
          <Button variant="secondary" onClick={onClose}>
            {text('关闭', 'Close', '閉じる')}
          </Button>
          {canEditInPlace && (
            <Button variant="secondary" onClick={() => onEdit(skill)}>
              {text('编辑…', 'Edit…', '編集…')}
            </Button>
          )}
          <Button variant="primary" onClick={() => onFork(skill)}>
            {text('复制并编辑…', 'Copy & edit…', '複製して編集…')}
          </Button>
        </>
      ) : null}
    >
      {skill && (
        <>
          <p className="skills-viewer-meta">{metaSummary}</p>
          <div className="skills-viewer-body">{guidanceBody || rawMarkdown}</div>
          <details className="skills-details">
            <summary>
              <ChevronRight size={14} aria-hidden />
              <span>{text('查看原始文件与附带信息', 'View raw file & details', '元のファイルと詳細を見る')}</span>
            </summary>
            <div className="skills-details-body">
              {skill.metadata.version && (
                <p>{text('版本', 'Version', 'バージョン')}{text('：', ': ', '：')}{skill.metadata.version}</p>
              )}
              {skill.bundledFiles.length > 0 && (
                <p>
                  {text('附带参考文件', 'Bundled reference files', '付属参照ファイル')}{text('：', ': ', '：')}
                  {skill.bundledFiles.map(file => file.path).join(listSeparator)}
                </p>
              )}
              <pre className="skills-viewer-raw">{rawMarkdown}</pre>
            </div>
          </details>
        </>
      )}
    </InkDialog>
  )
}

export function SkillEditorDialog({
  editor,
  hasOpenProject,
  expectedWritingLanguage,
  saving,
  errorMessage,
  onChangeMarkdown,
  onChangeScope,
  onRequestClose,
  onSave,
}: {
  editor: SkillEditorState | null
  hasOpenProject: boolean
  expectedWritingLanguage?: WritingLanguage
  saving: boolean
  errorMessage: string | null
  onChangeMarkdown: (markdown: string) => void
  onChangeScope: (scope: CustomWritingSkillScope) => void
  onRequestClose: () => void
  onSave: () => void
}) {
  const text = useLocaleStore(state => state.text)
  const statusId = useId()
  const limitId = useId()
  const evaluation = useMemo(
    () => editor
      ? evaluateEditorDraft(
          editor.markdown,
          editor.bundledFiles,
          editor.kind === 'edit' ? editor.skill.directoryName : undefined,
          expectedWritingLanguage,
          editor.kind === 'edit' && editor.skill.bundleStatus === 'none',
        )
      : null,
    [editor, expectedWritingLanguage],
  )

  const title = !editor
    ? ''
    : editor.kind === 'create'
      ? text('新建写作 Skill', 'New writing skill', '執筆 Skill を新規作成')
      : editor.kind === 'fork'
        ? text('复制并编辑写作 Skill', 'Copy and edit writing skill', '執筆 Skill を複製して編集')
        : text(`编辑「${skillLabel(editor.skill)}」`, `Edit “${skillLabel(editor.skill)}”`, `「${skillLabel(editor.skill)}」を編集`)

  const subtitle = !editor
    ? undefined
    : editor.kind === 'edit'
      ? (editor.scope === 'user'
          ? text(
              '改好后保存，系统会检查能不能用。其他作品若仍按旧名称绑定，改名后需重选。',
              'Save when ready; Pagekin checks whether it can be used. Books bound by an old name will need to reselect it after renaming.',
              '編集して保存すると使えるか確認します。他の作品で旧名称のまま割り当てている場合は改名後に選び直してください。',
            )
          : text(
              '改好后保存，系统会检查能不能用。当前作品已绑定的阶段保持生效。',
              'Save when ready; Pagekin checks whether it can be used. Active stage bindings in this book stay attached.',
              '編集して保存すると使えるか確認します。この作品の割り当ては維持されます。',
            ))
      : text(
          '改好后保存，系统会检查能不能用。',
          'Save when ready; Pagekin checks whether it can be used.',
          '編集して保存すると使えるか確認します。',
        )

  const effectiveScope: CustomWritingSkillScope = editor && hasOpenProject ? editor.scope : 'user'
  const referencedKeys = new Set(evaluation?.inspection.bundledFiles.map(canonicalWritingSkillPathKey) ?? [])
  const retainedFiles = editor
    ? editor.bundledFiles
        .filter(file => referencedKeys.has(canonicalWritingSkillPathKey(file.path)))
        .map(file => file.path)
    : []
  const droppedFiles = editor
    ? editor.bundledFiles
        .filter(file => !referencedKeys.has(canonicalWritingSkillPathKey(file.path)))
        .map(file => file.path)
    : []
  const listSeparator = text('、', ', ', '、')

  const invalidMessages: string[] = []
  if (evaluation && !evaluation.canSave) {
    if (evaluation.empty) {
      invalidMessages.push(text('请先填写内容。', 'Enter skill content before saving.', '内容を入力してください。'))
    } else {
      if (evaluation.hasNullByte) {
        invalidMessages.push(text('内容包含无效空字符。', 'Content contains invalid null characters.', '無効な NUL 文字が含まれています。'))
      }
      if (evaluation.invalidName) {
        invalidMessages.push(text(
          'Skill 名称不能为空，不能含控制符，且不超过 128 字。',
          'Skill name cannot be empty, contain control characters, or exceed 128 characters.',
          'Skill 名は空にできず、制御文字を含めず 128 文字以内にしてください。',
        ))
      }
      const blockingReasons = evaluation.reasons.filter(reason => reason !== 'language-mismatch')
      if (blockingReasons.length > 0) {
        invalidMessages.push(formatCompatibilityReasons(blockingReasons, text))
      }
    }
  }

  const approachingLimit = evaluation !== null && !evaluation.overLimit && isApproachingSkillLimit(evaluation.effectiveUtf8Bytes)
  const validSummary = evaluation
    ? [
        evaluation.inspection.metadata.name,
        stageCopy(text, evaluation.inspection.suggestedStage),
        languageLabel(evaluation.inspection.metadata.language, text),
      ].filter(Boolean).join(' · ')
    : ''

  return (
    <InkDialog
      open={editor !== null}
      onOpenChange={open => { if (!open && !saving) onRequestClose() }}
      className="skills-dialog-wide"
      title={title}
      description={subtitle}
      footer={editor && evaluation ? (
        <>
          <Button variant="secondary" onClick={onRequestClose} disabled={saving}>
            {text('取消', 'Cancel', 'キャンセル')}
          </Button>
          <Button
            variant="primary"
            onClick={onSave}
            aria-busy={saving || undefined}
            disabled={saving || !evaluation.canSave}
          >
            {saving ? text('保存中…', 'Saving…', '保存中…') : text('保存 Skill', 'Save skill', 'Skill を保存')}
          </Button>
        </>
      ) : null}
    >
      {editor && evaluation && (
        <>
          <div className="skills-editor-scope">
            {editor.kind === 'edit' ? (
              <span>
                {text('保存位置', 'Location', '保存先')}{text('：', ': ', '：')}
                {text(...SCOPE_COPY[editor.scope])}
              </span>
            ) : (
              <>
                <span>
                  {text('保存到', 'Save to', '保存先')}
                  {!hasOpenProject && (
                    <span className="skills-editor-scope-note">
                      {text('（打开作品后可存入当前作品）', '(Open a book to save to it)', '（作品を開くとこの作品に保存できます）')}
                    </span>
                  )}
                </span>
                <SegmentedControl
                  label={text('保存目标作用域', 'Target scope', '保存先の範囲')}
                  options={scopeSegmentOptions(text, hasOpenProject, saving)}
                  value={effectiveScope}
                  onChange={onChangeScope}
                />
              </>
            )}
          </div>

          {editor.bundledFiles.length > 0 && (
            <div className="skills-editor-files">
              {retainedFiles.length > 0 && (
                <p>
                  {text('保留附带文件', 'Retained reference files', '保持される付属ファイル')}{text('：', ': ', '：')}
                  {retainedFiles.join(listSeparator)}
                </p>
              )}
              {droppedFiles.length > 0 && (
                <p className="skills-editor-files-dropped">
                  {text('正文未引用，保存后不再保留', 'Unreferenced and dropped on save', '本文で未参照のため保存時に除外')}{text('：', ': ', '：')}
                  {droppedFiles.join(listSeparator)}
                </p>
              )}
            </div>
          )}

          <label className="pi-field">
            <span>{text('指导内容', 'Skill content', 'Skill の内容')}</span>
            <textarea
              className="pi-input skills-editor-textarea"
              aria-label={text('SKILL.md 内容', 'SKILL.md content', 'SKILL.md の内容')}
              aria-invalid={!evaluation.canSave || undefined}
              aria-describedby={[statusId, approachingLimit ? limitId : null].filter(Boolean).join(' ')}
              value={editor.markdown}
              onChange={event => onChangeMarkdown(event.target.value)}
              disabled={saving}
              spellCheck={false}
            />
          </label>

          {!evaluation.canSave ? (
            <p id={statusId} role="alert" className="skills-field-error">
              {invalidMessages.join(text('；', '; ', '、'))}
            </p>
          ) : evaluation.languageMismatch ? (
            <p id={statusId} className="skills-field-warn">
              {validSummary}
              {' · '}
              {text('与当前作品语言不匹配（仍可保存）', 'Mismatches current book language (can still save)', 'この作品の執筆言語と不一致（保存は可能）')}
            </p>
          ) : (
            <p id={statusId} className="skills-field-hint">
              {validSummary}
            </p>
          )}

          {approachingLimit && (
            <p id={limitId} aria-live="polite" className="skills-field-warn">
              {text('快到长度上限了。', 'Approaching the length limit.', '長さの上限に近づいています。')}
            </p>
          )}

          {errorMessage && (
            <div role="alert">
              <Notice tone="danger" title={errorMessage} />
            </div>
          )}
        </>
      )}
    </InkDialog>
  )
}
