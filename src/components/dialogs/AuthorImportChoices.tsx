import { useId, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { LocalizedText } from '../../i18n/core'
import type { AuthorImportChoice, AuthorImportAction } from '../../shared/author-manuscript-import'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'

interface AuthorImportChoicesProps {
  choices: AuthorImportChoice[]
  sourceNames: string[]
  disabled: boolean
  previewLoading: boolean
  existingFirst: boolean
  materialError: number | null
  onChange: (choice: AuthorImportChoice, action?: AuthorImportAction) => void
  onSave: (id: number) => void
}

function actionLabel(choice: AuthorImportChoice, action: AuthorImportAction, text: LocalizedText, existingFirst: boolean) {
  if (existingFirst && !choice.number && !choice.attachTo && (action === 'append' || (choice.kind === 'front' && action === 'keep'))) {
    return text('与第 1 章已有前文核对，不重复写入', 'Match the opening already in Chapter 1 without writing it again', '第1章の既存の冒頭と照合し、重複して書き込まない')
  }
  switch (action) {
    case 'append':
      return text('并入第 1 章开头', 'Add to the start of Chapter 1', '第1章の冒頭に加える')
    case 'material':
      return text('转存为创作资料', 'Save as planning material', '創作資料に保存')
    case 'skip':
      return text('不导入这段', 'Skip this passage', 'この部分を取り込まない')
    case 'split':
      return text('确认分章', 'Start a chapter here', 'ここで章を区切る')
    case 'keep':
      if (choice.kind === 'heading') return text('改回正文', 'Keep as body text', '本文に戻す')
      if (choice.kind === 'front' && choice.number) {
        return text(`作为第 ${choice.number} 章正文`, `Use as Chapter ${choice.number}`, `第${choice.number}章の本文にする`)
      }
      if (choice.kind === 'front' && choice.attachTo === 'previous') {
        return text('接回上一章末尾', 'Append to previous chapter', '前の章の末尾に続ける')
      }
      if (choice.kind === 'front' && choice.attachTo === 'next') {
        return text('并入下一章开头', 'Add to the start of the next chapter', '次の章の冒頭に加える')
      }
      if (choice.kind === 'front') return text('并入第 1 章开头', 'Add to the start of Chapter 1', '第1章の冒頭に加える')
      return text('保留原文', 'Keep original text', '原文を残す')
    case 'order':
      return text('按章号排序', 'Sort by chapter number', '章番号順に並べる')
    case 'start':
      return text('从这里开始，前面的正章不导入', 'Start here and skip earlier numbered chapters', 'ここから取り込み、それ以前の番号付きの章は除外')
  }
}

function problemLabel(problem: AuthorImportChoice['problem'], text: LocalizedText) {
  switch (problem) {
    case 'duplicate': return text('章号重复', 'Duplicate chapter number', '章番号の重複')
    case 'empty': return text('本章没有正文', 'No chapter text', '本文がありません')
    case 'invalid': return text('章号无效', 'Invalid chapter number', '章番号が無効です')
    case 'limit': return text('超出章节限制', 'Chapter limit exceeded', '章の上限を超えています')
  }
}

export function AuthorImportChoices({ choices, sourceNames, disabled, previewLoading, existingFirst, onChange, onSave, materialError }: AuthorImportChoicesProps) {
  const text = useLocaleStore(state => state.text)
  const group = useId()
  const isPassage = (choice: AuthorImportChoice) => choice.kind === 'front' || choice.kind === 'zero'
  const corrections = choices.filter(choice => !isPassage(choice))
  const passages = choices.filter(isPassage)
  const showCorrections = corrections.some(choice => choice.requiresDecision || choice.problem
    || choice.kind === 'separator' || (choice.kind === 'heading' && choice.selected !== 'split'))
  const [expanded, setExpanded] = useState(showCorrections)
  if (!choices.length) return null
  const renderChoice = (choice: AuthorImportChoice) => {
    const { id, sourceIndex, line, endLine, page, excerpt, selected, savedName, problem } = choice
    const lines = line === endLine ? line : `${line}–${endLine}`
    const location = [
      sourceNames[sourceIndex] ?? text(`文件 ${sourceIndex + 1}`, `File ${sourceIndex + 1}`, `ファイル${sourceIndex + 1}`),
      page !== undefined && text(`第 ${page} 页`, `Page ${page}`, `${page}ページ`),
      text(`第 ${lines} 行`, `Line ${lines}`, `${lines}行目`),
      problemLabel(problem, text) || (choice.requiresDecision && text('待选择', 'Choice needed', '要選択')),
    ].filter(Boolean).join(' · ')
    return (
      <fieldset key={id} className="import-passage" disabled={disabled} data-testid={`author-choice-${id}`}>
        <legend>{location}</legend>
        <div className="import-passage-excerpt">{excerpt}</div>
        <div className="import-passage-actions">
          {choice.actions.map(action => (
            <label key={action}>
              <input
                type={action === 'start' ? 'checkbox' : 'radio'}
                name={`${group}-${id}`}
                checked={selected === action}
                onChange={event => onChange(choice, event.target.checked ? action : undefined)}
              />
              {actionLabel(choice, action, text, existingFirst)}
            </label>
          ))}
          {selected === 'material' && !savedName && (
            <Button variant="secondary" size="sm" disabled={disabled || previewLoading} onClick={() => onSave(id)}>
              {text('确认转存', 'Confirm save', '保存を確定')}
            </Button>
          )}
        </div>
        {savedName && (
          <span className="import-section-hint" role="status">
            {text(`已存入创作资料「${savedName}」`, `Saved in Planning material as “${savedName}”`, `創作資料に「${savedName}」として保存しました`)}
          </span>
        )}
        {materialError === id && !savedName && (
          <span className="import-field-error" role="alert">
            {text('未确认转存成功。请到「知识库」的「创作资料」核对，或重试', 'Save not confirmed. Check Knowledge base → Planning material or retry.', '保存を確認できません。「ナレッジベース」の「創作資料」で確認するか、もう一度お試しください')}
          </span>
        )}
      </fieldset>
    )
  }

  return (
    <div className="import-preview">
      {passages.some(choice => choice.actions.includes('material') || choice.savedName) && (
        <span className="import-section-hint">
          {text(
            '转存的资料不会随正文导出。可在「知识库」的「创作资料」中取回全文，取消导入也会保留',
            'Saved material is excluded from manuscript exports. You can retrieve the full text in Knowledge base → Planning material, even if you cancel this import.',
            '保存した資料は本文と一緒に出力されません。取り込みを取り消しても「ナレッジベース」の「創作資料」で全文を確認できます。',
          )}
        </span>
      )}
      {passages.map(renderChoice)}
      {corrections.length > 0 && (
        <details className="import-corrections" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary>
            <ChevronRight size={14} aria-hidden />
            {text(`核对分章（${corrections.length} 处）`, `Check chapter breaks (${corrections.length})`, `章の区切りを確認（${corrections.length}か所）`)}
          </summary>
          <div className="import-preview-list">{corrections.map(renderChoice)}</div>
        </details>
      )}
    </div>
  )
}
