import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronRight, MoreHorizontal, Pencil, WandSparkles, X } from 'lucide-react'
import type { ChapterBlueprint } from '../../../services/workflows/directory-workflow'
import { BLUEPRINT_BRIDGE_FIELDS, hasBlueprintBridge } from '../../../shared/blueprint-bridge-fields'
import type { BlueprintRippleField } from '../../../shared/blueprint-ripple-patch'
import { chapterRoleOptions, chapterRoleSelectValue } from '../../../shared/chapter-role'
import { sqliteTime } from '../../../shared/sqlite-time'
import type { ChapterRow } from '../../../stores/navigation/stage-progress'
import { useLocaleStore } from '../../../stores/locale-store'
import type { EditableChapterBlueprintField } from '../../editor/chapter-card-draft-ledger'
import { Button } from '../../ui/Button'
import { Menu } from '../../ui/Menu'
import MarkdownContent from '../../ui/MarkdownContent'
import SingleFieldPatchPopover from '../shared/SingleFieldPatchPopover'
import type { BlueprintSingleFieldPatchResult } from '../shared/run-targeted-patch'
import { isComposing } from '../shortcut-keys'
import { CHAPTER_PHASE_TEXT, CHAPTER_RUNNING_TEXT } from '../stage-text'

interface BlueprintCardProps {
  projectKey?: string
  blueprint: ChapterBlueprint
  previous: ChapterBlueprint | undefined
  row: ChapterRow | undefined
  saving: boolean
  locked?: boolean
  notices?: ReactNode
  onField: <K extends EditableChapterBlueprintField>(key: K, value: ChapterBlueprint[K]) => void
  onSave: () => void
  onDelete: () => void
  onRipplePatch?: () => void
  onPatchField?: (
    field: BlueprintRippleField,
    instruction: string,
    modelId: string | null,
    signal?: AbortSignal,
  ) => Promise<BlueprintSingleFieldPatchResult>
}

const LATIN_WORD = /^\p{Script=Latin}[\p{Script=Latin}\p{M}\p{N}.'’·-]*$/u

const splitNames = (typed: string) => typed.split(/[,，、;；]/u).flatMap(part => {
  const words = part.split(/\s+/u).filter(Boolean)
  return words.reduce<string[]>((names, word, index) => index > 0 && LATIN_WORD.test(words[index - 1]) && LATIN_WORD.test(word)
    ? [...names.slice(0, -1), `${names.at(-1)} ${word}`] : [...names, word], [])
})

export default function BlueprintCard({
  projectKey,
  blueprint,
  previous,
  row,
  saving,
  locked = false,
  notices,
  onField,
  onSave,
  onDelete,
  onRipplePatch,
  onPatchField,
}: BlueprintCardProps) {
  const text = useLocaleStore(s => s.text)
  const [draft, setDraft] = useState({ chapter: blueprint.chapterNumber, name: '' })
  const person = draft.chapter === blueprint.chapterNumber ? draft.name : ''
  const setPerson = (name: string) => setDraft({ chapter: blueprint.chapterNumber, name })
  const ids = { purpose: useId(), conflict: useId(), hook: useId(), guide: useId(), notes: useId(), person: useId() }
  const number = blueprint.chapterNumber
  const cardRef = useRef<HTMLElement>(null)
  const [patchedCharacters, setPatchedCharacters] = useState<{ key: string; names: string[] } | null>(null)
  useEffect(() => { cardRef.current?.scrollTo({ top: 0 }) }, [number])

  const canPatchField = !row?.hasFinal && Boolean(onPatchField) && Boolean(projectKey)
  const listSeparator = text('、', ', ', '、')
  const charactersValue = blueprint.characters.join(listSeparator)

  const renderFieldPatch = (
    field: BlueprintRippleField,
    label: string,
    currentValue: string,
    onAccept: (patchedText: string) => void,
  ) => {
    if (!canPatchField || !onPatchField || !projectKey) return null
    const popoverKey = `${projectKey}:${number}:${field}`
    return (
      <SingleFieldPatchPopover
        key={popoverKey}
        targetKey={popoverKey}
        mode={currentValue.trim() ? 'patch' : 'expand'}
        fieldLabel={label}
        currentValue={currentValue}
        disabled={saving || locked}
        triggerLabelMode="sr-only"
        onGenerate={async (instruction, modelId, signal) => {
          const result = await onPatchField(field, instruction, modelId, signal)
          if (field === 'characters' && result.patchedCharacters) {
            setPatchedCharacters({
              key: `${number}:${result.patchedText}`,
              names: result.patchedCharacters,
            })
          }
          return result
        }}
        onAccept={onAccept}
      />
    )
  }

  const addPeople = () => {
    if (locked) return
    const names = [...new Set(splitNames(person))].filter(name => !blueprint.characters.includes(name))
    setPerson('')
    if (names.length > 0) onField('characters', [...blueprint.characters, ...names])
  }

  const onPersonKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (locked || isComposing({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return
    if (['Enter', ',', '，', '、', ';', '；'].includes(event.key)) {
      event.preventDefault()
      addPeople()
    } else if (event.key === 'Backspace' && !person && blueprint.characters.length > 0) {
      onField('characters', blueprint.characters.slice(0, -1))
    }
  }

  const status = row?.running ? CHAPTER_RUNNING_TEXT : CHAPTER_PHASE_TEXT[row?.phase ?? 'todo']

  return (
    <section ref={cardRef} className="stage-bp-card" aria-label={text(`第 ${number} 章蓝图`, `Chapter ${number} blueprint`, `第${number}章のブループリント`)}>
      <div className="stage-bp-card-inner">
        <div className="stage-bp-card-bar">
          <span className="stage-bp-card-status">{text('正文', 'Manuscript', '本文')} · {text(...status)}</span>
          <span className="stage-bp-card-gap" />
          {!row?.hasFinal && onRipplePatch && (
            <Button variant="text" size="sm" disabled={saving || locked} onClick={onRipplePatch}>
              <WandSparkles size={13} aria-hidden />{text('按指令微调本章…', 'Patch this chapter…', 'この章を指示で微調整…')}
            </Button>
          )}
          <Button variant="secondary" size="sm" disabled={saving || locked} aria-busy={saving || undefined} onClick={onSave}>
            {saving ? text('保存中…', 'Saving…', '保存中…') : text('保存此章', 'Save chapter', 'この章を保存')}
          </Button>
          <Menu
            label={text(`第 ${number} 章更多操作`, `More for chapter ${number}`, `第${number}章のその他の操作`)}
            icon={<MoreHorizontal size={16} aria-hidden />}
            align="end"
            groups={[{ id: 'danger', tone: 'danger', label: text('危险', 'Danger', '危険な操作'), items: [
              { id: 'delete', label: text('删除此章…', 'Delete chapter…', 'この章を削除…'), disabled: saving || locked, onSelect: onDelete },
            ] }]}
          />
        </div>

        <div className="stage-bp-title-row">
          <span className="stage-bp-title-no" title={text('章节号是现有内容的稳定标识，不能修改', 'The chapter number is a stable identifier and cannot be changed.', '章番号は既存の内容を識別するため、変更できません。')}>{number}</span>
          <input
            className="stage-bp-title"
            aria-label={text('章节标题', 'Chapter title', '章のタイトル')}
            value={blueprint.title}
            disabled={locked}
            placeholder={text('给这一章起个名字', 'Name this chapter', 'この章のタイトルを入力')}
            onChange={event => onField('title', event.target.value)}
          />
          <label className="stage-bp-role">
            <span className="stage-bp-sr">{text('章节定位', 'Chapter role', '章の役割')}</span>
            <select value={chapterRoleSelectValue(blueprint.role)} disabled={locked} onChange={event => onField('role', event.target.value)}>
              {chapterRoleOptions(blueprint.role).map(({ value, labels }) => (
                <option key={value} value={value}>{labels ? text(labels.zhCN, labels.enUS, labels.jaJP) : value}</option>
              ))}
            </select>
          </label>
        </div>

        {notices}

        <div className="stage-bp-field">
          <div className="stage-bp-field-head">
            <label htmlFor={ids.person}>{text('出场人物', 'Characters', '登場人物')}</label>
            {renderFieldPatch(
              'characters',
              text('出场人物', 'Characters', '登場人物'),
              charactersValue,
              patchedText => {
                const names = patchedCharacters && patchedCharacters.key === `${number}:${patchedText}`
                  ? patchedCharacters.names
                  : [...new Set(splitNames(patchedText))]
                onField('characters', names)
              },
            )}
          </div>
          <div className="stage-bp-people">
            {blueprint.characters.map((name, index) => (
              <span key={`${index}:${name}`} className="stage-bp-person">
                {name}
                <Button
                  variant="icon"
                  size="sm"
                  disabled={locked}
                  aria-label={text(`移除 ${name}`, `Remove ${name}`, `${name}を削除`)}
                  onClick={() => onField('characters', blueprint.characters.filter((_, at) => at !== index))}
                >
                  <X size={12} aria-hidden />
                </Button>
              </span>
            ))}
            <input
              id={ids.person}
              className="stage-bp-person-input"
              value={person}
              disabled={locked}
              placeholder={text('添加人物，回车确认', 'Add a name, press Enter', '人物を追加し、Enterで確定')}
              onChange={event => setPerson(event.target.value)}
              onKeyDown={onPersonKey}
              onBlur={addPeople}
            />
          </div>
        </div>

        <div className="stage-bp-field">
          <div className="stage-bp-field-head">
            <label htmlFor={ids.purpose}>{text('主角小目标', 'Protagonist goal', '主人公の小目標')} <em>{text('本章最想解决的事', 'The main thing to resolve in this chapter', 'この章で最も解決したいこと')}</em></label>
            {renderFieldPatch('purpose', text('主角小目标', 'Protagonist goal', '主人公の小目標'), blueprint.purpose, patchedText => onField('purpose', patchedText))}
          </div>
          <textarea id={ids.purpose} className="stage-bp-ctl" rows={1} value={blueprint.purpose} disabled={locked}
            placeholder={text('这一章主角最想办成什么', 'What the protagonist most wants here', '主人公がこの章で一番成し遂げたいこと')} onChange={event => onField('purpose', event.target.value)} />
        </div>

        <div className="stage-bp-field">
          <div className="stage-bp-field-head">
            <label htmlFor={ids.conflict}>{text('冲突与转折', 'Conflict and turn', '対立と転機')}</label>
            {renderFieldPatch('keyEvents', text('冲突与转折', 'Conflict and turn', '対立と転機'), blueprint.keyEvents, patchedText => onField('keyEvents', patchedText))}
          </div>
          <textarea id={ids.conflict} className="stage-bp-ctl" rows={1} value={blueprint.keyEvents} disabled={locked}
            placeholder={text('谁挡了路，局面在哪里转了', 'Who stands in the way, and where it turns', '誰が行く手を阻み、どこで状況が変わるか')} onChange={event => onField('keyEvents', event.target.value)} />
        </div>

        <div className="stage-bp-field">
          <div className="stage-bp-field-head">
            <label htmlFor={ids.hook}>{text('悬念钩子', 'Suspense hook', '次への引き')}</label>
            {renderFieldPatch('suspenseHook', text('悬念钩子', 'Suspense hook', '次への引き'), blueprint.suspenseHook, patchedText => onField('suspenseHook', patchedText))}
          </div>
          <textarea id={ids.hook} className="stage-bp-ctl" rows={1} value={blueprint.suspenseHook} disabled={locked}
            placeholder={text('结尾留下什么，让人想看下一章', 'What makes the reader turn to the next chapter', '次の章が気になるように、結末に何を残すか')} onChange={event => onField('suspenseHook', event.target.value)} />
        </div>

        <BridgeFields
          key={`bridge:${blueprint.chapterNumber}`}
          blueprint={blueprint}
          previous={previous}
          locked={locked}
          onField={onField}
          renderFieldPatch={canPatchField ? renderFieldPatch : undefined}
        />

        <div className="stage-bp-field">
          <label htmlFor={ids.guide}>{text('作者微操指导', 'Author guidance', '作者の詳細な指示')} <em>{text('写作此章时一并交给 AI，优先于蓝图', 'Sent with this chapter when writing; it takes priority over the blueprint', 'この章の執筆時にAIに渡し、ブループリントより優先します。')}</em></label>
          <textarea
            id={ids.guide}
            className="stage-bp-ctl"
            rows={1}
            value={blueprint.userGuidance}
            disabled={locked}
            placeholder={text('不填则完全按蓝图写。', 'Leave blank to follow the blueprint exactly.', '空欄ならブループリントどおりに執筆します。')}
            onChange={event => onField('userGuidance', event.target.value)}
          />
        </div>

        <Notes key={blueprint.chapterNumber} blueprint={blueprint} id={ids.notes} locked={locked} onChange={value => onField('notes', value)} />
      </div>
    </section>
  )
}

function BridgeFields({
  blueprint,
  previous,
  locked = false,
  onField,
  renderFieldPatch,
}: Pick<BlueprintCardProps, 'blueprint' | 'previous' | 'locked' | 'onField'> & {
  renderFieldPatch?: (
    field: BlueprintRippleField,
    label: string,
    currentValue: string,
    onAccept: (patchedText: string) => void,
  ) => ReactNode
}) {
  const text = useLocaleStore(s => s.text)
  const say = ([zh, en, ja]: readonly [string, string, string]) => text(zh, en, ja)
  const [open] = useState(() => hasBlueprintBridge(blueprint))
  const id = useId()
  const carried = !blueprint.startState?.trim() && previous?.endState?.trim() ? previous : undefined
  const pov = blueprint.povCharacter ?? ''

  return (
    <details className="stage-write-more stage-bp-bridge" open={open || undefined}>
      <summary>
        <ChevronRight size={14} aria-hidden />
        {text('前后衔接与视角', 'Continuity and point of view', '前後のつながりと視点')}
        <em>{text('可选', 'Optional', '任意')}</em>
        <small>{text('写清从哪接、写到哪、哪些别写，AI 写这一章时会照做', 'Say where to pick up, where to stop, and what to leave out. The AI follows it when writing this chapter.', 'どこから続け、どこで止め、何を書かないかを書くと、AIがこの章を書くときに従います。')}</small>
      </summary>
      <div className="stage-bp-bridge-body">
        {BLUEPRINT_BRIDGE_FIELDS.map(field => (
          <div key={field.key} className="stage-bp-field">
            <div className="stage-bp-field-head">
              <label htmlFor={`${id}-${field.key}`}>{say(field.label)} <em>{say(field.hint)}</em></label>
              {field.key !== 'povCharacter' && renderFieldPatch?.(
                field.key,
                say(field.label),
                blueprint[field.key] ?? '',
                patchedText => onField(field.key, patchedText),
              )}
            </div>
            {field.key === 'povCharacter' ? (
              <select id={`${id}-${field.key}`} className="stage-bp-pov" value={pov} disabled={locked} onChange={event => onField('povCharacter', event.target.value)}>
                <option value="">{say(field.placeholder)}</option>
                {blueprint.characters.map((name, index) => <option key={`${index}:${name}`} value={name}>{name}</option>)}
                {pov && !blueprint.characters.includes(pov) && (
                  <option value={pov}>{text(`${pov}（不在出场人物中）`, `${pov} (not among this chapter’s characters)`, `${pov}（この章の登場人物にいません）`)}</option>
                )}
              </select>
            ) : (
              <textarea id={`${id}-${field.key}`} className="stage-bp-ctl" rows={1} value={blueprint[field.key] ?? ''} disabled={locked}
                placeholder={say(field.placeholder)} onChange={event => onField(field.key, event.target.value)} />
            )}
            {field.key === 'startState' && carried && (
              <Button variant="text" size="sm" className="stage-bp-carry" disabled={locked} onClick={() => onField('startState', carried.endState)}>
                {text(`沿用第 ${carried.chapterNumber} 章的终点`, `Use the end of chapter ${carried.chapterNumber}`, `第${carried.chapterNumber}章の終わりを引き継ぐ`)}
              </Button>
            )}
          </div>
        ))}
      </div>
    </details>
  )
}

function Notes({ blueprint, id, locked = false, onChange }: { blueprint: ChapterBlueprint; id: string; locked?: boolean; onChange: (value: string) => void }) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.locale)
  const [editingNotes, setEditingNotes] = useState(false)
  const hasNotes = blueprint.notes.trim() !== ''
  const editing = editingNotes || !hasNotes
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (editingNotes) input.current?.focus() }, [editingNotes])
  const toggle = () => { if (!locked) setEditingNotes(!editingNotes) }

  return (
    <div className="stage-bp-field stage-bp-notes">
      <div className="stage-bp-notes-head">
        <label htmlFor={editing ? id : undefined}>
          {text('章节要点', 'Chapter notes', '章の要点')}{' '}
          <em>{blueprint.notesUpdatedAt
            ? text(`定稿后自动生成 · ${sqliteTime(blueprint.notesUpdatedAt).toLocaleDateString(locale)}`, `Generated after finalization · ${sqliteTime(blueprint.notesUpdatedAt).toLocaleDateString(locale)}`, `定稿後に自動生成 · ${sqliteTime(blueprint.notesUpdatedAt).toLocaleDateString(locale)}`)
            : text('定稿后自动生成，也可以先手写给 AI 参考', 'Generated after finalization; you can also write them first for reference', '定稿後に自動生成します。先に手書きしてAIの参考にもできます。')}</em>
        </label>
        {hasNotes && (
          <Button variant="text" size="sm" disabled={locked} aria-label={editingNotes ? text('完成编辑章节要点', 'Finish editing chapter notes', '章の要点の編集を完了') : text('编辑章节要点', 'Edit chapter notes', '章の要点を編集')} onClick={toggle}>
            {editingNotes ? <Check size={13} aria-hidden /> : <Pencil size={13} aria-hidden />}
            {editingNotes ? text('完成', 'Done', '完了') : text('编辑', 'Edit', '編集')}
          </Button>
        )}
      </div>
      {editing
        ? <textarea ref={input} id={id} className="stage-bp-ctl" rows={1} value={blueprint.notes} disabled={locked}
            placeholder={text('还没有要点，支持 Markdown', 'No notes yet. Markdown works here', '要点はまだありません。Markdownを使えます。')} onChange={event => {
              if (!editingNotes) setEditingNotes(true)
              onChange(event.target.value)
            }} />
        : <div className="stage-bp-notes-read"><MarkdownContent content={blueprint.notes} /></div>}
    </div>
  )
}
