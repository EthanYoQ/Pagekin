import { useId, useState } from 'react'
import { ChevronDown, ChevronRight, Eye, Lock, Pencil, Plus, Trash2, Users } from 'lucide-react'
import {
  MAX_STORY_SECRET_KNOWN_BY,
  MAX_STORY_SECRET_TITLE_CHARS,
  MAX_STORY_SECRET_TRUTH_CHARS,
  readKnownByFromChapter,
  type StorySecret,
  type StorySecretVisibility,
} from '../../../shared/story-secrets'
import { pluralEn } from '../../../shared/plural-en'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { randomUUID } from '../../../utils/id'
import { Button } from '../../ui/Button'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { Notice } from '../../ui/Notice'
import { SegmentedControl } from '../../ui/SegmentedControl'
import {
  getRetainedStorySecretDraft,
  useRetainedStorySecretDraft,
  useStorySecrets,
  type SecretDraft,
} from './use-story-secrets'

function createUniqueSecretId(existingIds: ReadonlySet<string>): string {
  let candidate = ''
  do {
    candidate = `secret-${randomUUID()}`
  } while (existingIds.has(candidate))
  return candidate
}

function emptyDraft(existingIds: ReadonlySet<string>): SecretDraft {
  return {
    mode: 'create',
    id: createUniqueSecretId(existingIds),
    title: '',
    truth: '',
    visibility: 'nobody',
    knownByCharacterIds: [],
    knownByFromChapter: {},
    revealChapter: '',
    readerRevealedChapter: '',
    publiclyKnownFromChapter: '',
  }
}

function readDraftFromChapter(map: Record<string, string> | undefined, characterId: string): string | undefined {
  if (!map || !Object.hasOwn(map, characterId)) return undefined
  return map[characterId]
}

function draftFromSecret(secret: StorySecret): SecretDraft {
  const knownByFromChapter: Record<string, string> = {}
  for (const [id, chapter] of Object.entries(secret.knownByFromChapter ?? {})) {
    Object.defineProperty(knownByFromChapter, id, {
      value: String(chapter),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return {
    mode: 'edit',
    id: secret.id,
    title: secret.title,
    truth: secret.truth,
    visibility: secret.visibility,
    knownByCharacterIds: [...secret.knownByCharacterIds],
    knownByFromChapter,
    revealChapter: secret.revealChapter !== null ? String(secret.revealChapter) : '',
    readerRevealedChapter: secret.readerRevealedChapter !== undefined && secret.readerRevealedChapter !== null
      ? String(secret.readerRevealedChapter)
      : '',
    publiclyKnownFromChapter: secret.publiclyKnownFromChapter !== undefined && secret.publiclyKnownFromChapter !== null
      ? String(secret.publiclyKnownFromChapter)
      : '',
  }
}

function parseOptionalChapterInput(raw: string | undefined): { ok: true; value: number | null } | { ok: false } {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { ok: true, value: null }
  if (!/^\d+$/u.test(trimmed)) return { ok: false }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return { ok: false }
  return { ok: true, value: parsed }
}

function visibilityIcon(visibility: StorySecretVisibility) {
  if (visibility === 'nobody') return <Lock size={12} aria-hidden="true" />
  if (visibility === 'selected') return <Users size={12} aria-hidden="true" />
  return <Eye size={12} aria-hidden="true" />
}

function StorySecretListItem({
  secret,
  characterNameById,
  canMutate,
  draftOpen,
  confirming,
  onEdit,
  onRequestDelete,
}: {
  secret: StorySecret
  characterNameById: ReadonlyMap<string, string>
  canMutate: boolean
  draftOpen: boolean
  confirming: boolean
  onEdit: () => void
  onRequestDelete: () => void
}) {
  const text = useLocaleStore(s => s.text)

  const visibilityLabel = (visibility: StorySecretVisibility) => {
    if (visibility === 'nobody') return text('无人知晓', 'Nobody knows', '誰も知らない')
    if (visibility === 'selected') return text('仅指定角色知晓', 'Selected cast', '指定人物のみ')
    return text('已公开', 'Public', '公開済み')
  }

  return (
    <li className="stage-secret-item">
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
        {secret.readerRevealedChapter !== undefined && secret.readerRevealedChapter !== null && (
          <span className="stage-secret-reveal">
            {text(`读者第 ${secret.readerRevealedChapter} 章可见`, `Reader Ch. ${secret.readerRevealedChapter}`, `読者は第${secret.readerRevealedChapter}章で知る`)}
          </span>
        )}
        {secret.publiclyKnownFromChapter !== undefined && secret.publiclyKnownFromChapter !== null && (
          <span className="stage-secret-reveal">
            {text(`第 ${secret.publiclyKnownFromChapter} 章起全员公开`, `Public from Ch. ${secret.publiclyKnownFromChapter}`, `第${secret.publiclyKnownFromChapter}章から全人物公開`)}
          </span>
        )}
        {secret.revealedInFinalizedChapter !== null && (
          <span className="stage-secret-reveal">
            {text(`第 ${secret.revealedInFinalizedChapter} 章已揭晓`, `Revealed Ch. ${secret.revealedInFinalizedChapter}`, `第${secret.revealedInFinalizedChapter}章で公開済み`)}
          </span>
        )}
        <div className="stage-secret-actions">
          <Button
            variant="text"
            size="sm"
            disabled={!canMutate || draftOpen}
            aria-label={text(`编辑秘密「${secret.title}」`, `Edit secret “${secret.title}”`, `秘密「${secret.title}」を編集`)}
            onClick={onEdit}
          >
            <Pencil size={13} aria-hidden="true" />
            {text('编辑', 'Edit', '編集')}
          </Button>
          <Button
            variant="danger"
            size="sm"
            disabled={!canMutate || draftOpen || confirming}
            aria-label={text(`删除秘密「${secret.title}」`, `Delete secret “${secret.title}”`, `秘密「${secret.title}」を削除`)}
            onClick={onRequestDelete}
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
            secret.knownByCharacterIds.map(id => {
              const name = characterNameById.get(id) ?? text('未命名角色', 'Unnamed character', '名称未設定の人物')
              const fromChapter = readKnownByFromChapter(secret.knownByFromChapter, id)
              return (
                <span key={id} className="stage-secret-knower-chip">
                  {fromChapter !== undefined
                    ? text(`${name}（第 ${fromChapter} 章起）`, `${name} (Ch. ${fromChapter}+)`, `${name}（第${fromChapter}章〜）`)
                    : name}
                </span>
              )
            })
          ) : (
            <span className="stage-secret-knowers-empty">{text('尚未选择', 'None selected', '未選択')}</span>
          )}
        </div>
      )}
    </li>
  )
}

export default function StorySecretsSection({ projectKey }: { projectKey: string }) {
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  return (
    <StorySecretsPanel
      key={`${projectKey}\0${sessionLease ?? ''}`}
      projectKey={projectKey}
      sessionLease={sessionLease}
    />
  )
}

function StorySecretsPanel({ projectKey, sessionLease }: { projectKey: string; sessionLease: string | undefined }) {
  const text = useLocaleStore(s => s.text)
  const {
    secrets,
    characters,
    status,
    rosterStatus,
    saving,
    error,
    reload,
    reloadRoster,
    saveSecrets,
    clearError,
  } = useStorySecrets(projectKey, { includeCharacters: true })
  const [draft, updateDraft] = useRetainedStorySecretDraft(projectKey, sessionLease)
  const [expanded, setExpanded] = useState<boolean>(() => getRetainedStorySecretDraft(projectKey, sessionLease) !== null)
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const baseId = useId()

  const ready = status === 'ready'
  const canMutate = ready && !saving
  const characterNameById = new Map(
    characters
      .filter(entry => Boolean(entry.characterId))
      .map(entry => [entry.characterId!, entry.name] as const),
  )

  const visibilityOptions: Array<{ value: StorySecretVisibility; label: string; disabled: boolean }> = [
    { value: 'nobody', label: text('无人知晓', 'Nobody', '誰も知らない'), disabled: saving },
    { value: 'selected', label: text('仅指定角色知晓', 'Selected cast', '指定人物のみ'), disabled: saving },
    { value: 'public', label: text('已公开', 'Public', '公開済み'), disabled: saving },
  ]

  const toggleCharacter = (characterId: string) => {
    if (saving) return
    updateDraft(current => {
      if (!current) return null
      const exists = current.knownByCharacterIds.includes(characterId)
      if (!exists && current.knownByCharacterIds.length >= MAX_STORY_SECRET_KNOWN_BY) {
        return current
      }
      const nextIds = exists
        ? current.knownByCharacterIds.filter(id => id !== characterId)
        : [...current.knownByCharacterIds, characterId]
      const nextFromChapter = Object.fromEntries(
        Object.entries(current.knownByFromChapter ?? {}).filter(([key]) => !exists || key !== characterId),
      )
      return { ...current, knownByCharacterIds: nextIds, knownByFromChapter: nextFromChapter }
    })
  }

  const updateCharacterFromChapter = (characterId: string, value: string) => {
    if (saving) return
    updateDraft(current => {
      if (!current) return null
      const entries = Object.entries(current.knownByFromChapter ?? {}).filter(([key]) => key !== characterId)
      entries.push([characterId, value])
      return {
        ...current,
        knownByFromChapter: Object.fromEntries(entries),
      }
    })
  }

  const startAdd = () => {
    if (!canMutate || draft !== null) return
    setExpanded(true)
    setConfirmingDeleteId(null)
    setFormError(null)
    clearError()
    updateDraft(emptyDraft(new Set(secrets.map(item => item.id))))
  }

  const startEdit = (secret: StorySecret) => {
    if (!canMutate || draft !== null) return
    setExpanded(true)
    setConfirmingDeleteId(null)
    setFormError(null)
    clearError()
    updateDraft(draftFromSecret(secret))
  }

  const cancelDraft = () => {
    if (saving) return
    updateDraft(null)
    setFormError(null)
    clearError()
  }

  const submitDraft = async () => {
    if (!draft || !canMutate) return
    const title = draft.title.trim()
    const truth = draft.truth.trim()
    if (!title || !truth) {
      setFormError(text('请填写秘密标题与真相。', 'Enter both a title and the truth.', '見出しと真相を入力してください。'))
      return
    }
    const parsedReveal = parseOptionalChapterInput(draft.revealChapter)
    if (!parsedReveal.ok) {
      setFormError(text('计划揭晓章号须为大于 0 的整数。', 'Reveal chapter must be a positive whole number.', '明かす章は1以上の整数で入力してください。'))
      return
    }
    const parsedReaderReveal = parseOptionalChapterInput(draft.readerRevealedChapter)
    if (!parsedReaderReveal.ok) {
      setFormError(text('读者可见章号须为大于 0 的整数。', 'Reader reveal chapter must be a positive whole number.', '読者に明かす章は1以上の整数で入力してください。'))
      return
    }
    const parsedPublicFrom = draft.visibility === 'public'
      ? { ok: true as const, value: null }
      : parseOptionalChapterInput(draft.publiclyKnownFromChapter)
    if (!parsedPublicFrom.ok) {
      setFormError(text('全员公开章号须为大于 0 的整数。', 'Public reveal chapter must be a positive whole number.', '全人物公開章は1以上の整数で入力してください。'))
      return
    }
    const revealChapter = parsedReveal.value
    const readerRevealedChapter = parsedReaderReveal.value
    const publiclyKnownFromChapter = parsedPublicFrom.value
    if (draft.visibility === 'selected' && draft.knownByCharacterIds.length > MAX_STORY_SECRET_KNOWN_BY) {
      setFormError(text(
        `单条秘密最多选择 ${MAX_STORY_SECRET_KNOWN_BY} 位知情角色。`,
        `Choose at most ${MAX_STORY_SECRET_KNOWN_BY} informed ${pluralEn(MAX_STORY_SECRET_KNOWN_BY, 'character')} per secret.`,
        `1つの秘密につき選択できる人物は最大${MAX_STORY_SECRET_KNOWN_BY}人です。`,
      ))
      return
    }
    const knownByFromChapter: Record<string, number> = {}
    if (draft.visibility === 'selected') {
      for (const characterId of draft.knownByCharacterIds) {
        const parsedCharacterChapter = parseOptionalChapterInput(readDraftFromChapter(draft.knownByFromChapter, characterId))
        if (!parsedCharacterChapter.ok) {
          setFormError(text('角色知情起始章号须为大于 0 的整数。', 'Character knowledge chapter must be a positive whole number.', '人物の把握開始章は1以上の整数で入力してください。'))
          return
        }
        if (parsedCharacterChapter.value !== null) {
          Object.defineProperty(knownByFromChapter, characterId, {
            value: parsedCharacterChapter.value,
            enumerable: true,
            writable: true,
            configurable: true,
          })
        }
      }
    }
    const hasKnownByFromChapter = Object.keys(knownByFromChapter).length > 0
    let nextList: StorySecret[]
    if (draft.mode === 'create') {
      const existingIds = new Set(secrets.map(item => item.id))
      const entryId = existingIds.has(draft.id) ? createUniqueSecretId(existingIds) : draft.id
      if (entryId !== draft.id) {
        updateDraft(current => (current ? { ...current, id: entryId } : null))
      }
      const nextEntry: StorySecret = {
        id: entryId,
        title,
        truth,
        visibility: draft.visibility,
        knownByCharacterIds: draft.visibility === 'selected' ? [...draft.knownByCharacterIds] : [],
        ...(hasKnownByFromChapter ? { knownByFromChapter } : {}),
        revealChapter,
        ...(readerRevealedChapter !== null ? { readerRevealedChapter } : {}),
        ...(publiclyKnownFromChapter !== null ? { publiclyKnownFromChapter } : {}),
        revealedInFinalizedChapter: null,
      }
      nextList = [...secrets, nextEntry]
    } else {
      const existing = secrets.find(item => item.id === draft.id)
      const nextEntry: StorySecret = {
        id: draft.id,
        title,
        truth,
        visibility: draft.visibility,
        knownByCharacterIds: draft.visibility === 'selected' ? [...draft.knownByCharacterIds] : [],
        ...(hasKnownByFromChapter ? { knownByFromChapter } : {}),
        revealChapter,
        ...(readerRevealedChapter !== null ? { readerRevealedChapter } : {}),
        ...(publiclyKnownFromChapter !== null ? { publiclyKnownFromChapter } : {}),
        revealedInFinalizedChapter: existing?.revealedInFinalizedChapter ?? null,
      }
      nextList = existing
        ? secrets.map(item => (item.id === draft.id ? nextEntry : item))
        : [...secrets, nextEntry]
    }
    setFormError(null)
    const ok = await saveSecrets(nextList)
    if (ok) updateDraft(null)
  }

  const removeSecret = async (secretId: string) => {
    if (!canMutate || draft !== null) return
    setConfirmingDeleteId(null)
    const nextList = secrets.filter(item => item.id !== secretId)
    await saveSecrets(nextList)
  }

  let countText: string
  if (status === 'loading') {
    countText = text('读取中…', 'Loading…', '読み込み中…')
  } else if (status === 'error') {
    countText = text('读取失败', 'Unavailable', '読み込み失敗')
  } else if (secrets.length === 0) {
    countText = text('可选 · 未设', 'Optional · None', '任意 · 未設定')
  } else {
    countText = text(`${secrets.length} 条`, `${secrets.length} ${pluralEn(secrets.length, 'secret')}`, `${secrets.length}件`)
  }

  const selectedCount = draft?.knownByCharacterIds.length ?? 0
  const atKnowerLimit = selectedCount >= MAX_STORY_SECRET_KNOWN_BY
  const pendingDeleteSecret = confirmingDeleteId
    ? secrets.find(item => item.id === confirmingDeleteId) ?? null
    : null

  return (
    <section className="stage-setup-secrets" aria-labelledby={`${baseId}-heading`}>
      <button
        type="button"
        className="stage-setup-secrets-toggle pi-focusable"
        aria-expanded={expanded}
        aria-controls={`${baseId}-panel`}
        onClick={() => setExpanded(current => !current)}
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
              <Button variant="secondary" size="sm" disabled={!canMutate} onClick={startAdd}>
                <Plus size={14} aria-hidden="true" />
                {text('添加秘密', 'Add secret', '秘密を追加')}
              </Button>
            )}
          </div>

          {status === 'loading' && (
            <p className="stage-setup-field-note" role="status">
              {text('正在读取故事秘密…', 'Loading story secrets…', '物語の秘密を読み込み中…')}
            </p>
          )}

          {status === 'error' && (
            <Notice
              tone="danger"
              title={text('故事秘密读取失败', 'Could not load story secrets', '物語の秘密を読み込めませんでした')}
              actions={(
                <Button variant="secondary" size="sm" onClick={reload}>
                  {text('重试', 'Retry', '再試行')}
                </Button>
              )}
            >
              {error}
            </Notice>
          )}

          {status === 'ready' && error && <p className="stage-setup-error" role="alert">{error}</p>}

          {secrets.length > 0 && (
            <ul className="stage-secrets-list">
              {secrets.map(secret => (
                <StorySecretListItem
                  key={secret.id}
                  secret={secret}
                  characterNameById={characterNameById}
                  canMutate={canMutate}
                  draftOpen={draft !== null}
                  confirming={confirmingDeleteId === secret.id}
                  onEdit={() => startEdit(secret)}
                  onRequestDelete={() => setConfirmingDeleteId(secret.id)}
                />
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
                  disabled={saving}
                  maxLength={MAX_STORY_SECRET_TITLE_CHARS}
                  value={draft.title}
                  placeholder={text('如：沈舟是黑潮会内鬼', 'e.g. Shen Zhou is the mole', '例：沈舟は内通者である')}
                  onChange={event => updateDraft(current => current ? { ...current, title: event.target.value } : null)}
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
                  disabled={saving}
                  maxLength={MAX_STORY_SECRET_TRUTH_CHARS}
                  value={draft.truth}
                  placeholder={text('写明完整真相，便于 AI 在未揭晓前避开剧透。', 'State the full truth so AI avoids spoiling it early.', '未公開のうちにネタバレしないよう真相を具体的に書いてください。')}
                  onChange={event => updateDraft(current => current ? { ...current, truth: event.target.value } : null)}
                />
              </div>

              <div className="stage-secret-form-grid">
                <div className="stage-secret-form-row">
                  <span className="stage-setup-label">{text('知情范围', 'Visibility', '公開範囲')}</span>
                  <SegmentedControl
                    label={text('知情范围', 'Visibility', '公開範囲')}
                    options={visibilityOptions}
                    value={draft.visibility}
                    onChange={value => {
                      if (saving) return
                      updateDraft(current => current ? { ...current, visibility: value } : null)
                    }}
                  />
                </div>

                <div className="stage-secret-form-row">
                  <label className="stage-setup-label" htmlFor={`${baseId}-reveal`}>
                    {text('计划揭晓章号（可选）', 'Planned reveal chapter (optional)', '明かす予定の章（任意）')}
                  </label>
                  <input
                    id={`${baseId}-reveal`}
                    className="pi-input stage-secret-reveal-input"
                    type="text"
                    inputMode="numeric"
                    disabled={saving}
                    value={draft.revealChapter}
                    placeholder={text('如：12', 'e.g. 12', '例：12')}
                    onChange={event => updateDraft(current => current ? { ...current, revealChapter: event.target.value } : null)}
                  />
                </div>
              </div>

              <div className="stage-secret-form-chapters">
                <div className="stage-secret-form-row">
                  <label className="stage-setup-label" htmlFor={`${baseId}-reader-reveal`}>
                    {text('读者可见章号（可选）', 'Reader reveal chapter (optional)', '読者に明かす章（任意）')}
                  </label>
                  <input
                    id={`${baseId}-reader-reveal`}
                    className="pi-input stage-secret-reveal-input"
                    type="text"
                    inputMode="numeric"
                    disabled={saving}
                    value={draft.readerRevealedChapter ?? ''}
                    placeholder={text('如：20', 'e.g. 20', '例：20')}
                    onChange={event => updateDraft(current => current ? { ...current, readerRevealedChapter: event.target.value } : null)}
                  />
                </div>

                {draft.visibility !== 'public' && (
                  <div className="stage-secret-form-row">
                    <label className="stage-setup-label" htmlFor={`${baseId}-public-from`}>
                      {text('全员公开章号（可选）', 'Public to cast from chapter (optional)', '全人物公開章（任意）')}
                    </label>
                    <input
                      id={`${baseId}-public-from`}
                      className="pi-input stage-secret-reveal-input"
                      type="text"
                      inputMode="numeric"
                      disabled={saving}
                      value={draft.publiclyKnownFromChapter ?? ''}
                      placeholder={text('如：80', 'e.g. 80', '例：80')}
                      onChange={event => updateDraft(current => current ? { ...current, publiclyKnownFromChapter: event.target.value } : null)}
                    />
                  </div>
                )}
              </div>

              {draft.visibility === 'selected' && (
                <div className="stage-secret-form-row">
                  <span className="stage-setup-label">
                    {text(
                      `选择知情角色（已选 ${selectedCount}/${MAX_STORY_SECRET_KNOWN_BY}）`,
                      `Characters who know (${selectedCount}/${MAX_STORY_SECRET_KNOWN_BY})`,
                      `真相を知る人物（${selectedCount}/${MAX_STORY_SECRET_KNOWN_BY}）`,
                    )}
                  </span>
                  {(rosterStatus === 'loading' || rosterStatus === 'idle') && (
                    <p className="stage-setup-field-note" role="status">
                      {text('正在读取角色档案…', 'Loading character profiles…', '人物プロフィールを読み込み中…')}
                    </p>
                  )}
                  {rosterStatus === 'unavailable' && (
                    <Notice
                      tone="warn"
                      title={text('角色档案暂时无法读取', 'Character roster unavailable', '人物名簿を読み込めませんでした')}
                      actions={(
                        <Button variant="secondary" size="sm" disabled={saving} onClick={reloadRoster}>
                          {text('重试读取', 'Retry', '再読み込み')}
                        </Button>
                      )}
                    >
                      {text(
                        '暂时无法选择知情角色，请重试或前往角色页修复角色名册。',
                        'Cannot select informed characters right now. Retry or repair the roster on the Characters page.',
                        '知る人物を選択できません。再試行するか、人物ページで名簿を修復してください。',
                      )}
                    </Notice>
                  )}
                  {rosterStatus === 'ready' && characters.length > 0 && (
                    <div className="stage-secret-char-picker" role="group" aria-label={text('选择知情角色', 'Characters who know', '真相を知る人物')}>
                      {characters.map(character => {
                        const id = character.characterId!
                        const selected = draft.knownByCharacterIds.includes(id)
                        const pillDisabled = saving || (!selected && atKnowerLimit)
                        return (
                          <button
                            key={id}
                            type="button"
                            className="stage-secret-char-pill pi-focusable"
                            disabled={pillDisabled}
                            aria-pressed={selected}
                            onClick={() => toggleCharacter(id)}
                          >
                            {character.name}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {draft.knownByCharacterIds.length > 0 && (
                    <div className="stage-secret-knower-chapters">
                      {draft.knownByCharacterIds.map(id => {
                        const name = characterNameById.get(id) ?? text('未命名角色', 'Unnamed character', '名称未設定の人物')
                        const inputId = `${baseId}-knower-ch-${id}`
                        return (
                          <div key={id} className="stage-secret-knower-chapter-row">
                            <label className="stage-secret-knower-chapter-label" htmlFor={inputId}>
                              {text(`${name} 知情起始章（留空表示开篇已知）`, `${name} learns at chapter (blank = from start)`, `${name}の把握開始章（空欄で初期から把握）`)}
                            </label>
                            <input
                              id={inputId}
                              className="pi-input stage-secret-knower-chapter-input"
                              type="text"
                              inputMode="numeric"
                              disabled={saving}
                              value={readDraftFromChapter(draft.knownByFromChapter, id) ?? ''}
                              placeholder={text('开篇', 'Start', '初期')}
                              onChange={event => updateCharacterFromChapter(id, event.target.value)}
                            />
                          </div>
                        )
                      })}
                    </div>
                  )}
                  {rosterStatus === 'ready' && characters.length === 0 && (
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
                <Button variant="secondary" size="sm" disabled={!canMutate} onClick={() => void submitDraft()}>
                  {saving ? text('保存中…', 'Saving…', '保存中…') : text('保存秘密', 'Save secret', '秘密を保存')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      <DangerConfirm
        open={pendingDeleteSecret !== null}
        onOpenChange={open => { if (!open) setConfirmingDeleteId(null) }}
        title={text('删除这条故事秘密？', 'Delete this story secret?', 'この物語の秘密を削除しますか？')}
        consequence={pendingDeleteSecret
          ? text(
              `将删除秘密「${pendingDeleteSecret.title}」，后续蓝图、AI 检查与写正文不再隔离此真相。`,
              `This removes “${pendingDeleteSecret.title}”. Future planning, AI checks, and drafting will no longer isolate this truth.`,
              `秘密「${pendingDeleteSecret.title}」を削除します。以降のブループリントやAIチェック、執筆でこの真相は隔離されなくなります。`,
            )
          : ''}
        recoverability={text('删除后无法恢复。', 'This cannot be undone.', '削除後は復元できません。')}
        confirmLabel={text('确认删除', 'Delete', '削除する')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => {
          if (!pendingDeleteSecret) return
          void removeSecret(pendingDeleteSecret.id)
        }}
      />
    </section>
  )
}
