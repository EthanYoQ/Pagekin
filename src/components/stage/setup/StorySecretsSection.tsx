import { useId, useState } from 'react'
import { ChevronDown, ChevronRight, Eye, Lock, Pencil, Plus, Trash2, Users } from 'lucide-react'
import {
  MAX_STORY_SECRET_TITLE_CHARS,
  MAX_STORY_SECRET_TRUTH_CHARS,
  type StorySecret,
  type StorySecretVisibility,
} from '../../../shared/story-secrets'
import { pluralEn } from '../../../shared/plural-en'
import { useLocaleStore } from '../../../stores/locale-store'
import { randomUUID } from '../../../utils/id'
import { Button } from '../../ui/Button'
import { SegmentedControl } from '../../ui/SegmentedControl'
import { useStorySecrets } from './use-story-secrets'

interface SecretDraft {
  id: string | null
  title: string
  truth: string
  visibility: StorySecretVisibility
  knownByCharacterIds: string[]
  revealChapter: string
}

function emptyDraft(): SecretDraft {
  return {
    id: null,
    title: '',
    truth: '',
    visibility: 'nobody',
    knownByCharacterIds: [],
    revealChapter: '',
  }
}

function draftFromSecret(secret: StorySecret): SecretDraft {
  return {
    id: secret.id,
    title: secret.title,
    truth: secret.truth,
    visibility: secret.visibility,
    knownByCharacterIds: [...secret.knownByCharacterIds],
    revealChapter: secret.revealChapter !== null ? String(secret.revealChapter) : '',
  }
}

export default function StorySecretsSection({ projectKey }: { projectKey: string }) {
  const text = useLocaleStore(s => s.text)
  const { secrets, characters, saving, error, saveSecrets, clearError } = useStorySecrets(projectKey, { includeCharacters: true })
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null)
  const [draft, setDraft] = useState<SecretDraft | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const baseId = useId()

  const expanded = expandedOverride ?? secrets.length > 0
  const characterNameById = new Map(
    characters
      .filter(entry => Boolean(entry.characterId))
      .map(entry => [entry.characterId!, entry.name] as const),
  )

  const visibilityLabel = (visibility: StorySecretVisibility) => {
    if (visibility === 'nobody') return text('无人知晓', 'Nobody knows', '誰も知らない')
    if (visibility === 'selected') return text('仅指定角色知晓', 'Selected cast', '指定人物のみ')
    return text('已公开', 'Public', '公開済み')
  }

  const visibilityIcon = (visibility: StorySecretVisibility) => {
    if (visibility === 'nobody') return <Lock size={12} aria-hidden="true" />
    if (visibility === 'selected') return <Users size={12} aria-hidden="true" />
    return <Eye size={12} aria-hidden="true" />
  }

  const visibilityOptions: Array<{ value: StorySecretVisibility; label: string }> = [
    { value: 'nobody', label: text('无人知晓', 'Nobody', '誰も知らない') },
    { value: 'selected', label: text('仅指定角色知晓', 'Selected cast', '指定人物のみ') },
    { value: 'public', label: text('已公开', 'Public', '公開済み') },
  ]

  const toggleCharacter = (characterId: string) => {
    setDraft(current => {
      if (!current) return null
      const exists = current.knownByCharacterIds.includes(characterId)
      const nextIds = exists
        ? current.knownByCharacterIds.filter(id => id !== characterId)
        : [...current.knownByCharacterIds, characterId]
      return { ...current, knownByCharacterIds: nextIds }
    })
  }

  const startAdd = () => {
    setExpandedOverride(true)
    setFormError(null)
    clearError()
    setDraft(emptyDraft())
  }

  const startEdit = (secret: StorySecret) => {
    setExpandedOverride(true)
    setFormError(null)
    clearError()
    setDraft(draftFromSecret(secret))
  }

  const cancelDraft = () => {
    setDraft(null)
    setFormError(null)
    clearError()
  }

  const submitDraft = async () => {
    if (!draft || saving) return
    const title = draft.title.trim()
    const truth = draft.truth.trim()
    if (!title || !truth) {
      setFormError(text('请填写秘密标题与真相。', 'Enter both a title and the truth.', '見出しと真相を入力してください。'))
      return
    }
    let revealChapter: number | null = null
    if (draft.revealChapter.trim()) {
      const parsed = Number.parseInt(draft.revealChapter.trim(), 10)
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        setFormError(text('计划揭晓章号须为大于 0 的整数。', 'Reveal chapter must be a positive whole number.', '明かす章は1以上の整数で入力してください。'))
        return
      }
      revealChapter = parsed
    }
    const existing = draft.id ? secrets.find(item => item.id === draft.id) : undefined
    const nextEntry: StorySecret = {
      id: draft.id ?? `secret-${randomUUID().slice(0, 8)}`,
      title,
      truth,
      visibility: draft.visibility,
      knownByCharacterIds: draft.visibility === 'selected' ? [...draft.knownByCharacterIds] : [],
      revealChapter,
      revealedInFinalizedChapter: existing?.revealedInFinalizedChapter ?? null,
    }
    let nextList: StorySecret[]
    if (draft.id) {
      nextList = secrets.map(item => (item.id === draft.id ? nextEntry : item))
    } else {
      nextList = [...secrets, nextEntry]
    }
    setFormError(null)
    const ok = await saveSecrets(nextList)
    if (ok) setDraft(null)
  }

  const removeSecret = async (secretId: string) => {
    if (saving) return
    const nextList = secrets.filter(item => item.id !== secretId)
    const ok = await saveSecrets(nextList)
    if (ok && draft?.id === secretId) setDraft(null)
  }

  const countText = secrets.length === 0
    ? text('可选 · 未设', 'Optional · None', '任意 · 未設定')
    : text(`${secrets.length} 条`, `${secrets.length} ${pluralEn(secrets.length, 'secret')}`, `${secrets.length}件`)

  return (
    <section className="stage-setup-secrets" aria-labelledby={`${baseId}-heading`}>
      <button
        type="button"
        className="stage-setup-secrets-toggle pi-focusable"
        aria-expanded={expanded}
        aria-controls={`${baseId}-panel`}
        onClick={() => setExpandedOverride(!expanded)}
      >
        <span className="stage-setup-secrets-chevron" aria-hidden="true">
          {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </span>
        <Lock size={14} className="stage-setup-secrets-icon" aria-hidden="true" />
        <span id={`${baseId}-heading`} className="stage-setup-secrets-title">
          {text('故事秘密与信息差', 'Story secrets', '物語の秘密と情報差')}
        </span>
        <span className="stage-setup-secrets-count">{countText}</span>
      </button>

      {expanded && (
        <div id={`${baseId}-panel`} className="stage-setup-secrets-body">
          <div className="stage-setup-secrets-bar">
            <p className="stage-setup-secrets-desc">
              {text(
                '登记尚未公开的真相与知情角色。生成蓝图、AI 检查和写正文时会自动隔离视角禁区，防止不知情角色提前说破。',
                'Record hidden truths and who knows them. Blueprint planning, AI checks, and drafting keep unrevealed truths out of uninformed POVs.',
                '未公開の真相と知る人物を登録します。ブループリント生成、AIチェック、執筆時に未把握の視点へのネタバレを防ぎます。',
              )}
            </p>
            {!draft && (
              <Button variant="secondary" size="sm" disabled={saving} onClick={startAdd}>
                <Plus size={14} aria-hidden="true" />
                {text('添加秘密', 'Add secret', '秘密を追加')}
              </Button>
            )}
          </div>

          {error && <p className="stage-setup-error" role="alert">{error}</p>}

          {secrets.length > 0 && (
            <ul className="stage-secrets-list">
              {secrets.map(secret => (
                <li key={secret.id} className="stage-secret-item">
                  <div className="stage-secret-head">
                    <span className="stage-secret-title">{secret.title}</span>
                    <span className="stage-secret-badge" data-visibility={secret.visibility}>
                      {visibilityIcon(secret.visibility)}
                      {visibilityLabel(secret.visibility)}
                    </span>
                    {secret.revealChapter !== null && (
                      <span className="stage-secret-reveal">
                        {text(`计划第 ${secret.revealChapter} 章揭晓`, `Reveal Ch. ${secret.revealChapter}`, `第${secret.revealChapter}章で明かす予定`)}
                      </span>
                    )}
                    <div className="stage-secret-actions">
                      <Button
                        variant="text"
                        size="sm"
                        disabled={saving}
                        aria-label={text(`编辑秘密「${secret.title}」`, `Edit secret “${secret.title}”`, `秘密「${secret.title}」を編集`)}
                        onClick={() => startEdit(secret)}
                      >
                        <Pencil size={13} aria-hidden="true" />
                        {text('编辑', 'Edit', '編集')}
                      </Button>
                      <Button
                        variant="text"
                        size="sm"
                        disabled={saving}
                        aria-label={text(`删除秘密「${secret.title}」`, `Delete secret “${secret.title}”`, `秘密「${secret.title}」を削除`)}
                        onClick={() => void removeSecret(secret.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        {text('删除', 'Delete', '削除')}
                      </Button>
                    </div>
                  </div>
                  <p className="stage-secret-truth">{secret.truth}</p>
                  {secret.visibility === 'selected' && (
                    <div className="stage-secret-knowers">
                      <span className="stage-secret-knowers-label">{text('知情角色：', 'Known by: ', '把握している人物：')}</span>
                      {secret.knownByCharacterIds.length > 0 ? (
                        secret.knownByCharacterIds.map(id => (
                          <span key={id} className="stage-secret-knower-chip">
                            {characterNameById.get(id) ?? id}
                          </span>
                        ))
                      ) : (
                        <span className="stage-secret-knowers-empty">{text('尚未选择', 'None selected', '未選択')}</span>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}

          {draft && (
            <div className="stage-secret-form">
              <div className="stage-secret-form-row">
                <label className="stage-setup-label" htmlFor={`${baseId}-title`}>
                  {text('秘密标题', 'Secret title', '秘密の見出し')}
                </label>
                <input
                  id={`${baseId}-title`}
                  className="pi-input"
                  maxLength={MAX_STORY_SECRET_TITLE_CHARS}
                  value={draft.title}
                  placeholder={text('如：沈舟是黑潮会内鬼', 'e.g. Shen Zhou is the mole', '例：沈舟は内通者である')}
                  onChange={event => setDraft(current => current ? { ...current, title: event.target.value } : null)}
                />
              </div>

              <div className="stage-secret-form-row">
                <label className="stage-setup-label" htmlFor={`${baseId}-truth`}>
                  {text('真实情况', 'Hidden truth', '真相')}
                </label>
                <textarea
                  id={`${baseId}-truth`}
                  className="pi-input stage-secret-textarea"
                  rows={2}
                  maxLength={MAX_STORY_SECRET_TRUTH_CHARS}
                  value={draft.truth}
                  placeholder={text('写明完整真相，便于 AI 在未揭晓前避开剧透。', 'State the full truth so AI avoids spoiling it early.', '未公開のうちにネタバレしないよう真相を具体的に書いてください。')}
                  onChange={event => setDraft(current => current ? { ...current, truth: event.target.value } : null)}
                />
              </div>

              <div className="stage-secret-form-grid">
                <div className="stage-secret-form-row">
                  <span className="stage-setup-label">{text('知情范围', 'Visibility', '公開範囲')}</span>
                  <SegmentedControl
                    label={text('知情范围', 'Visibility', '公開範囲')}
                    options={visibilityOptions}
                    value={draft.visibility}
                    onChange={value => setDraft(current => current ? { ...current, visibility: value } : null)}
                  />
                </div>

                <div className="stage-secret-form-row">
                  <label className="stage-setup-label" htmlFor={`${baseId}-reveal`}>
                    {text('计划揭晓章号（可选）', 'Planned reveal chapter (optional)', '明かす予定の章（任意）')}
                  </label>
                  <input
                    id={`${baseId}-reveal`}
                    className="pi-input stage-secret-reveal-input"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    value={draft.revealChapter}
                    placeholder={text('如：12', 'e.g. 12', '例：12')}
                    onChange={event => setDraft(current => current ? { ...current, revealChapter: event.target.value } : null)}
                  />
                </div>
              </div>

              {draft.visibility === 'selected' && (
                <div className="stage-secret-form-row">
                  <span className="stage-setup-label">{text('选择知情角色', 'Characters who know', '真相を知る人物')}</span>
                  {characters.length > 0 ? (
                    <div className="stage-secret-char-picker" role="group" aria-label={text('选择知情角色', 'Characters who know', '真相を知る人物')}>
                      {characters.map(character => {
                        const id = character.characterId!
                        const selected = draft.knownByCharacterIds.includes(id)
                        return (
                          <button
                            key={id}
                            type="button"
                            className="stage-secret-char-pill pi-focusable"
                            aria-pressed={selected}
                            onClick={() => toggleCharacter(id)}
                          >
                            {character.name}
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="stage-setup-field-note">
                      {text('作品还没有角色档案，可在角色页建卡后再回来指定。', 'No character profiles yet. Add characters first, then assign them here.', 'まだ人物が登録されていません。人物を追加してから指定してください。')}
                    </p>
                  )}
                </div>
              )}

              {formError && <p className="stage-setup-error" role="alert">{formError}</p>}

              <div className="stage-secret-form-actions">
                <Button variant="text" size="sm" disabled={saving} onClick={cancelDraft}>
                  {text('取消', 'Cancel', 'キャンセル')}
                </Button>
                <Button variant="secondary" size="sm" disabled={saving} onClick={() => void submitDraft()}>
                  {saving ? text('保存中…', 'Saving…', '保存中…') : text('保存秘密', 'Save secret', '秘密を保存')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
