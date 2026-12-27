import { useId, useState } from 'react'
import { ChevronRight, Ellipsis, Eye, Lock, Plus, Users } from 'lucide-react'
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
import { Check } from '../../ui/Check'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { Menu } from '../../ui/Menu'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'
import {
  useRetainedStorySecretDraft,
  useStorySecrets,
  type SecretDraft,
} from './use-story-secrets'

interface SecretFieldErrors {
  title?: string
  truth?: string
  revealChapter?: string
  readerRevealedChapter?: string
  publiclyKnownFromChapter?: string
  knowers?: string
}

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

function StorySecretRow({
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

  const visibilitySummary = () => {
    if (secret.visibility === 'nobody') {
      return text('没人知道', 'Nobody knows', '誰も知らない')
    }
    if (secret.visibility === 'public') {
      return text('已经公开', 'Public', '公開済み')
    }
    if (secret.knownByCharacterIds.length === 0) {
      return text('仅部分角色知道（未选）', 'Selected cast (none chosen)', '指定人物のみ（未選択）')
    }
    const names = secret.knownByCharacterIds.map(id => {
      const name = characterNameById.get(id) ?? text('未命名角色', 'Unnamed character', '名称未設定の人物')
      const fromChapter = readKnownByFromChapter(secret.knownByFromChapter, id)
      return fromChapter !== undefined
        ? text(`${name}（第 ${fromChapter} 章起）`, `${name} (Ch. ${fromChapter}+)`, `${name}（第${fromChapter}章〜）`)
        : name
    }).join(text('、', ', ', '、'))
    return text(`仅${names}知道`, `Known by ${names}`, `${names}のみ把握`)
  }

  const metaParts: string[] = [visibilitySummary()]
  if (secret.revealChapter !== null) {
    metaParts.push(text(`第 ${secret.revealChapter} 章揭晓`, `Reveal Ch. ${secret.revealChapter}`, `第${secret.revealChapter}章で明かす`))
  }
  if (secret.readerRevealedChapter !== undefined && secret.readerRevealedChapter !== null) {
    metaParts.push(text(`读者第 ${secret.readerRevealedChapter} 章可见`, `Reader Ch. ${secret.readerRevealedChapter}`, `読者は第${secret.readerRevealedChapter}章で知る`))
  }
  if (secret.publiclyKnownFromChapter !== undefined && secret.publiclyKnownFromChapter !== null) {
    metaParts.push(text(`第 ${secret.publiclyKnownFromChapter} 章起全员公开`, `Public from Ch. ${secret.publiclyKnownFromChapter}`, `第${secret.publiclyKnownFromChapter}章から全人物公開`))
  }
  if (secret.revealedInFinalizedChapter !== null) {
    metaParts.push(text(`第 ${secret.revealedInFinalizedChapter} 章已揭晓`, `Revealed Ch. ${secret.revealedInFinalizedChapter}`, `第${secret.revealedInFinalizedChapter}章で公開済み`))
  }

  return (
    <li className="stage-setup-row stage-secret-row">
      <div className="stage-setup-row-side">
        <span className="stage-secret-row-name">{secret.title}</span>
      </div>
      <div className="stage-setup-row-main">
        <p className="stage-secret-row-truth">{secret.truth}</p>
        <p className="stage-secret-row-meta">
          {visibilityIcon(secret.visibility)}
          <span>{metaParts.join(' · ')}</span>
        </p>
      </div>
      <div className="stage-setup-row-act">
        <Menu
          label={text(`秘密「${secret.title}」的更多操作`, `More actions for “${secret.title}”`, `秘密「${secret.title}」のその他の操作`)}
          icon={<Ellipsis size={16} aria-hidden="true" />}
          align="end"
          groups={[
            {
              id: 'edit',
              items: [{
                id: 'edit-secret',
                label: text('编辑…', 'Edit…', '編集…'),
                disabled: !canMutate || draftOpen,
                onSelect: onEdit,
              }],
            },
            {
              id: 'danger',
              tone: 'danger',
              items: [{
                id: 'delete-secret',
                label: text('删除…', 'Delete…', '削除…'),
                disabled: !canMutate || draftOpen || confirming,
                onSelect: onRequestDelete,
              }],
            },
          ]}
        />
      </div>
    </li>
  )
}

export default function StorySecretsSection({ projectKey }: { projectKey: string }) {
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  return (
    <StorySecretsCard
      key={`${projectKey}\0${sessionLease ?? ''}`}
      projectKey={projectKey}
      sessionLease={sessionLease}
    />
  )
}

function StorySecretsCard({ projectKey, sessionLease }: { projectKey: string; sessionLease: string | undefined }) {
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
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<SecretFieldErrors>({})
  const baseId = useId()
  const radioName = useId()

  const ready = status === 'ready'
  const canMutate = ready && !saving
  const characterNameById = new Map(
    characters
      .filter(entry => Boolean(entry.characterId))
      .map(entry => [entry.characterId!, entry.name] as const),
  )

  const visibilityChoices: readonly [StorySecretVisibility, string, string][] = [
    [
      'nobody',
      text('没人知道', 'Nobody knows', '誰も知らない'),
      text('目前没有任何角色知情，直到后续揭晓。', 'No character knows yet until revealed later.', 'まだどの人物も知らず、後の展開で明かされます。'),
    ],
    [
      'selected',
      text('只有部分角色知道', 'Selected characters only', '一部の人物だけ知っている'),
      text('只有勾选的角色知情，其他角色不会提前说破。', 'Only checked characters know; others will not spoil it.', '選んだ人物だけが把握し、他の人物はネタバレしません。'),
    ],
    [
      'public',
      text('已经公开', 'Already public', 'すでに公開済み'),
      text('所有角色都已知晓，不再限制视角。', 'All characters know; no POV restriction.', 'すべての人物が把握しており、視点の制限はありません。'),
    ],
  ]

  const clearFieldError = (key: keyof SecretFieldErrors) => {
    setFieldErrors(current => {
      if (!current[key]) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  const toggleCharacter = (characterId: string) => {
    if (saving) return
    clearFieldError('knowers')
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
    clearFieldError('knowers')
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
    setConfirmingDeleteId(null)
    setFieldErrors({})
    clearError()
    updateDraft(emptyDraft(new Set(secrets.map(item => item.id))))
  }

  const startEdit = (secret: StorySecret) => {
    if (!canMutate || draft !== null) return
    setConfirmingDeleteId(null)
    setFieldErrors({})
    clearError()
    updateDraft(draftFromSecret(secret))
  }

  const cancelDraft = () => {
    if (saving) return
    updateDraft(null)
    setFieldErrors({})
    clearError()
  }

  const submitDraft = async () => {
    if (!draft || !canMutate) return
    const nextErrors: SecretFieldErrors = {}
    const title = draft.title.trim()
    const truth = draft.truth.trim()
    if (!title) {
      nextErrors.title = text('请填写秘密标题。', 'Enter a secret title.', '秘密の見出しを入力してください。')
    }
    if (!truth) {
      nextErrors.truth = text('请填写真相内容。', 'Enter the hidden truth.', '真相を入力してください。')
    }
    const parsedReveal = parseOptionalChapterInput(draft.revealChapter)
    if (!parsedReveal.ok) {
      nextErrors.revealChapter = text('计划揭晓章号须为大于 0 的整数。', 'Reveal chapter must be a positive whole number.', '明かす章は1以上の整数で入力してください。')
    }
    const parsedReaderReveal = parseOptionalChapterInput(draft.readerRevealedChapter)
    if (!parsedReaderReveal.ok) {
      nextErrors.readerRevealedChapter = text('读者可见章号须为大于 0 的整数。', 'Reader reveal chapter must be a positive whole number.', '読者に明かす章は1以上の整数で入力してください。')
    }
    const parsedPublicFrom = draft.visibility === 'public'
      ? { ok: true as const, value: null }
      : parseOptionalChapterInput(draft.publiclyKnownFromChapter)
    if (!parsedPublicFrom.ok) {
      nextErrors.publiclyKnownFromChapter = text('全员公开章号须为大于 0 的整数。', 'Public reveal chapter must be a positive whole number.', '全人物公開章は1以上の整数で入力してください。')
    }
    if (draft.visibility === 'selected' && draft.knownByCharacterIds.length > MAX_STORY_SECRET_KNOWN_BY) {
      nextErrors.knowers = text(
        `单条秘密最多选择 ${MAX_STORY_SECRET_KNOWN_BY} 位知情角色。`,
        `Choose at most ${MAX_STORY_SECRET_KNOWN_BY} informed ${pluralEn(MAX_STORY_SECRET_KNOWN_BY, 'character')} per secret.`,
        `1つの秘密につき選択できる人物は最大${MAX_STORY_SECRET_KNOWN_BY}人です。`,
      )
    }
    const knownByFromChapter: Record<string, number> = {}
    if (draft.visibility === 'selected' && !nextErrors.knowers) {
      for (const characterId of draft.knownByCharacterIds) {
        const parsedCharacterChapter = parseOptionalChapterInput(readDraftFromChapter(draft.knownByFromChapter, characterId))
        if (!parsedCharacterChapter.ok) {
          nextErrors.knowers = text('角色知情起始章号须为大于 0 的整数。', 'Character knowledge chapter must be a positive whole number.', '人物の把握開始章は1以上の整数で入力してください。')
          break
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
    if (Object.keys(nextErrors).length > 0 || !parsedReveal.ok || !parsedReaderReveal.ok || !parsedPublicFrom.ok) {
      setFieldErrors(nextErrors)
      return
    }

    const revealChapter = parsedReveal.value
    const readerRevealedChapter = parsedReaderReveal.value
    const publiclyKnownFromChapter = parsedPublicFrom.value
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
    setFieldErrors({})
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
  const moreChaptersOpen = Boolean(
    draft?.readerRevealedChapter?.trim()
    || draft?.publiclyKnownFromChapter?.trim()
    || fieldErrors.readerRevealedChapter
    || fieldErrors.publiclyKnownFromChapter,
  )

  return (
    <section className="stage-setup-sheet stage-setup-secrets-card" aria-labelledby={`${baseId}-heading`}>
      <div className="stage-setup-sheet-head stage-secrets-card-head">
        <div className="stage-secrets-card-top">
          <h2 id={`${baseId}-heading`} className="stage-setup-sheet-title">
            {text('故事秘密', 'Story secrets', '物語の秘密')}
          </h2>
          <span className="stage-setup-sheet-count" role="status">{countText}</span>
        </div>
        <p className="stage-secrets-card-sub">
          {text(
            '写下暂未公开的真相，AI 不会让不知情的角色提前说破。',
            'Record hidden truths so uninformed characters won’t spoil them.',
            '未公開の真相を登録し、知らない人物のネタバレを防ぎます。',
          )}
        </p>
      </div>

      {status === 'loading' && (
        <p className="stage-secrets-empty" role="status">
          {text('正在读取故事秘密…', 'Loading story secrets…', '物語の秘密を読み込み中…')}
        </p>
      )}

      {status === 'error' && !draft && (
        <div className="stage-secrets-notice">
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
        </div>
      )}

      {status === 'ready' && error && !draft && <p className="stage-setup-error" role="alert">{error}</p>}

      {status === 'ready' && secrets.length === 0 && (
        <p className="stage-secrets-empty">{text('还没有秘密。', 'No secrets yet.', '秘密はまだありません。')}</p>
      )}

      {secrets.length > 0 && (
        <ul className="stage-secrets-rows">
          {secrets.map(secret => (
            <StorySecretRow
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

      <div className="stage-secrets-foot">
        <Button variant="text" size="sm" disabled={!canMutate || draft !== null} onClick={startAdd}>
          <Plus size={14} aria-hidden="true" />
          {text('添加秘密…', 'Add secret…', '秘密を追加…')}
        </Button>
      </div>

      <InkDialog
        open={draft !== null}
        onOpenChange={next => { if (!next) cancelDraft() }}
        keepOnOutsideClick={saving}
        title={draft?.mode === 'edit'
          ? text('编辑故事秘密', 'Edit story secret', '物語の秘密を編集')
          : text('添加故事秘密', 'Add story secret', '物語の秘密を追加')}
        footer={(
          <>
            <Button variant="secondary" disabled={saving} onClick={cancelDraft}>
              {text('取消', 'Cancel', 'キャンセル')}
            </Button>
            <Button
              variant="primary"
              disabled={!canMutate}
              aria-busy={saving || undefined}
              onClick={() => void submitDraft()}
            >
              {saving ? text('保存中…', 'Saving…', '保存中…') : text('保存秘密', 'Save secret', '秘密を保存')}
            </Button>
          </>
        )}
      >
        {draft && (
          <div className="stage-secret-dialog-body">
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
            <div className="pi-field">
              <label htmlFor={`${baseId}-title`}>{text('秘密标题', 'Secret title', '秘密の見出し')}</label>
              <input
                id={`${baseId}-title`}
                className="pi-input"
                disabled={saving}
                maxLength={MAX_STORY_SECRET_TITLE_CHARS}
                aria-invalid={Boolean(fieldErrors.title) || undefined}
                aria-describedby={fieldErrors.title ? `${baseId}-title-err` : undefined}
                value={draft.title}
                placeholder={text('如：沈舟是黑潮会内鬼', 'e.g. Shen Zhou is the mole', '例：沈舟は内通者である')}
                onChange={event => {
                  clearFieldError('title')
                  updateDraft(current => current ? { ...current, title: event.target.value } : null)
                }}
              />
              {fieldErrors.title && (
                <p id={`${baseId}-title-err`} className="stage-secret-field-error" role="alert">
                  {fieldErrors.title}
                </p>
              )}
            </div>

            <div className="pi-field">
              <label htmlFor={`${baseId}-truth`}>{text('真相', 'Hidden truth', '真相')}</label>
              <textarea
                id={`${baseId}-truth`}
                className="pi-input stage-secret-textarea"
                rows={3}
                disabled={saving}
                maxLength={MAX_STORY_SECRET_TRUTH_CHARS}
                aria-invalid={Boolean(fieldErrors.truth) || undefined}
                aria-describedby={fieldErrors.truth ? `${baseId}-truth-err` : undefined}
                value={draft.truth}
                placeholder={text('写明完整真相，便于 AI 在未揭晓前避开剧透。', 'State the full truth so AI avoids spoiling it early.', '未公開のうちにネタバレしないよう真相を具体的に書いてください。')}
                onChange={event => {
                  clearFieldError('truth')
                  updateDraft(current => current ? { ...current, truth: event.target.value } : null)
                }}
              />
              {fieldErrors.truth && (
                <p id={`${baseId}-truth-err`} className="stage-secret-field-error" role="alert">
                  {fieldErrors.truth}
                </p>
              )}
            </div>

            <fieldset className="stage-secret-radio-group">
              <legend>{text('谁知道', 'Who knows', '誰が知っているか')}</legend>
              <div className="stage-secret-radio-cards">
                {visibilityChoices.map(([value, label, desc]) => (
                  <label key={value} className="stage-secret-radio-card">
                    <input
                      type="radio"
                      name={radioName}
                      value={value}
                      checked={draft.visibility === value}
                      disabled={saving}
                      onChange={() => {
                        if (saving) return
                        clearFieldError('knowers')
                        clearFieldError('publiclyKnownFromChapter')
                        updateDraft(current => current ? { ...current, visibility: value } : null)
                      }}
                    />
                    <span>
                      <b>{label}</b>
                      <small>{desc}</small>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            {draft.visibility === 'selected' && (
              <div className="pi-field">
                <span>
                  {text(
                    `知情角色（已选 ${selectedCount}/${MAX_STORY_SECRET_KNOWN_BY}）`,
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
                  <div className="stage-secret-check-list" role="group" aria-label={text('选择知情角色', 'Characters who know', '真相を知る人物')}>
                    {characters.map(character => {
                      const id = character.characterId!
                      const selected = draft.knownByCharacterIds.includes(id)
                      const checkDisabled = saving || (!selected && atKnowerLimit)
                      return (
                        <div key={id} className="stage-secret-check-row">
                          <Check
                            checked={selected}
                            disabled={checkDisabled}
                            onChange={() => toggleCharacter(id)}
                            label={character.name}
                          />
                          {selected && (
                            <input
                              className="pi-input stage-secret-ch-compact"
                              type="text"
                              inputMode="numeric"
                              disabled={saving}
                              aria-label={text(`${character.name} 知情起始章（留空表示开篇已知）`, `${character.name} learns at chapter (blank = from start)`, `${character.name}の把握開始章（空欄で初期から把握）`)}
                              value={readDraftFromChapter(draft.knownByFromChapter, id) ?? ''}
                              placeholder={text('开篇已知', 'From start', '初期から')}
                              onChange={event => updateCharacterFromChapter(id, event.target.value)}
                            />
                          )}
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
                {fieldErrors.knowers && (
                  <p className="stage-secret-field-error" role="alert">{fieldErrors.knowers}</p>
                )}
              </div>
            )}

            <div className="pi-field">
              <label htmlFor={`${baseId}-reveal`}>
                {text('计划第几章揭晓', 'Planned reveal chapter', '明かす予定の章')} <em>{text('可选', 'Optional', '任意')}</em>
              </label>
              <input
                id={`${baseId}-reveal`}
                className="pi-input stage-secret-reveal-input"
                type="text"
                inputMode="numeric"
                disabled={saving}
                aria-invalid={Boolean(fieldErrors.revealChapter) || undefined}
                aria-describedby={fieldErrors.revealChapter ? `${baseId}-reveal-err` : undefined}
                value={draft.revealChapter}
                placeholder={text('如：12', 'e.g. 12', '例：12')}
                onChange={event => {
                  clearFieldError('revealChapter')
                  updateDraft(current => current ? { ...current, revealChapter: event.target.value } : null)
                }}
              />
              {fieldErrors.revealChapter && (
                <p id={`${baseId}-reveal-err`} className="stage-secret-field-error" role="alert">
                  {fieldErrors.revealChapter}
                </p>
              )}
            </div>

            <details className="stage-secret-more" open={moreChaptersOpen || undefined}>
              <summary className="stage-secret-more-summary pi-focusable">
                <ChevronRight size={14} className="stage-secret-more-chevron" aria-hidden="true" />
                {text('更多揭晓时间（可选）', 'More reveal timings (optional)', '詳しい公開時期（任意）')}
              </summary>
              <div className="stage-secret-more-grid">
                <div className="pi-field">
                  <label htmlFor={`${baseId}-reader-reveal`}>
                    {text('读者可见章号', 'Reader reveal chapter', '読者に明かす章')}
                  </label>
                  <input
                    id={`${baseId}-reader-reveal`}
                    className="pi-input stage-secret-reveal-input"
                    type="text"
                    inputMode="numeric"
                    disabled={saving}
                    aria-invalid={Boolean(fieldErrors.readerRevealedChapter) || undefined}
                    aria-describedby={fieldErrors.readerRevealedChapter ? `${baseId}-reader-err` : undefined}
                    value={draft.readerRevealedChapter ?? ''}
                    placeholder={text('如：20', 'e.g. 20', '例：20')}
                    onChange={event => {
                      clearFieldError('readerRevealedChapter')
                      updateDraft(current => current ? { ...current, readerRevealedChapter: event.target.value } : null)
                    }}
                  />
                  {fieldErrors.readerRevealedChapter && (
                    <p id={`${baseId}-reader-err`} className="stage-secret-field-error" role="alert">
                      {fieldErrors.readerRevealedChapter}
                    </p>
                  )}
                </div>

                {draft.visibility !== 'public' && (
                  <div className="pi-field">
                    <label htmlFor={`${baseId}-public-from`}>
                      {text('全员公开章号', 'Public to cast from chapter', '全人物公開章')}
                    </label>
                    <input
                      id={`${baseId}-public-from`}
                      className="pi-input stage-secret-reveal-input"
                      type="text"
                      inputMode="numeric"
                      disabled={saving}
                      aria-invalid={Boolean(fieldErrors.publiclyKnownFromChapter) || undefined}
                      aria-describedby={fieldErrors.publiclyKnownFromChapter ? `${baseId}-public-err` : undefined}
                      value={draft.publiclyKnownFromChapter ?? ''}
                      placeholder={text('如：80', 'e.g. 80', '例：80')}
                      onChange={event => {
                        clearFieldError('publiclyKnownFromChapter')
                        updateDraft(current => current ? { ...current, publiclyKnownFromChapter: event.target.value } : null)
                      }}
                    />
                    {fieldErrors.publiclyKnownFromChapter && (
                      <p id={`${baseId}-public-err`} className="stage-secret-field-error" role="alert">
                        {fieldErrors.publiclyKnownFromChapter}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </details>

            {status === 'ready' && error && <p className="stage-secret-field-error" role="alert">{error}</p>}
          </div>
        )}
      </InkDialog>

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
        confirmLabel={text('删除秘密', 'Delete secret', '秘密を削除')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => {
          if (!pendingDeleteSecret) return
          void removeSecret(pendingDeleteSecret.id)
        }}
      />
    </section>
  )
}
