import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronRight, Trash2 } from 'lucide-react'
import { failureText, reasonOf } from '../../../i18n/app-errors'
import {
  adoptImportSuggestions,
  composeWritingStyleApplication,
  deleteReferenceArchive,
  loadReferenceArchive,
  type LoadedReferenceArchive,
  type WritingStyleApplyMode,
} from '../../../services/workflows/import-suggestions'
import type { ImportFillField, ImportFillSuggestion } from '../../../shared/import-fill-empty'
import type { ReferenceArchiveModule } from '../../../shared/import-run'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import { pluralEn } from '../../../shared/plural-en'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { Notice } from '../../ui/Notice'
import { toast } from '../../ui/Toast'
import { POV_OPTIONS, STRUCTURE_OPTIONS } from '../setup/setup-fields'
import { StyleDraftReview } from '../shared/StyleDraftReview'

type Pair = readonly [string, string, string]

const FIELD_NAMES: Record<ImportFillField, Pair> = {
  genre: ['类型', 'Genre', 'ジャンル'],
  subGenre: ['细分类型', 'Subgenre', 'サブジャンル'],
  targetAudience: ['目标读者', 'Target readers', '想定読者'],
  totalChapters: ['总章数', 'Total chapters', '総章数'],
  wordsPerChapter: ['每章篇幅', 'Chapter length', '1章あたりの長さ'],
  plotStructure: ['故事结构', 'Story structure', 'プロット構成'],
  narrativePov: ['叙事视角', 'Point of view', '語りの視点'],
  goldenFinger: ['金手指', 'Core hook', '特殊能力'],
  globalGuidance: ['全局写作要求', 'Global guidance', '作品全体の執筆指示'],
  coreOutline: ['核心大纲', 'Core outline', 'コアアウトライン'],
  worldSetting: ['世界观（设定）', 'World (setup)', '世界観（作品設定）'],
  protagonistProfile: ['主角人设', 'Protagonist', '主人公の設定'],
  premise: ['故事前提', 'Premise', '物語の前提'],
  worldbuilding: ['世界观（架构）', 'World (architecture)', '世界観（物語の構成）'],
  synopsis: ['情节大纲', 'Plot outline', 'プロットアウトライン'],
  writingStyle: ['文风', 'Writing style', '文体'],
}

const MODULE_NAMES: Record<ReferenceArchiveModule, Pair> = {
  style: ['文风', 'Style', '文体'],
  global: ['宏观设定与角色', 'Structure & cast', '構成と人物'],
  blueprints: ['逐章细纲', 'Chapter outlines', '章別プロット'],
  knowledge: ['参考知识索引', 'Reference index', '参考索引'],
}

const CHOICE_NAMES = new Map<string, Pair>([...POV_OPTIONS, ...STRUCTURE_OPTIONS])
const ARCHIVE_LIST_PAGE_SIZE = 100

interface ArchiveListViewState {
  archiveKey: string
  charactersOpen: boolean
  charactersLimit: number
  blueprintsOpen: boolean
  blueprintsLimit: number
}

function defaultArchiveListViewState(archiveKey: string): ArchiveListViewState {
  return {
    archiveKey,
    charactersOpen: false,
    charactersLimit: ARCHIVE_LIST_PAGE_SIZE,
    blueprintsOpen: false,
    blueprintsLimit: ARCHIVE_LIST_PAGE_SIZE,
  }
}

function formatArchiveTime(raw: string, locale: string): string {
  const normalized = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`
  const date = new Date(normalized)
  if (Number.isNaN(date.getTime())) return raw
  return date.toLocaleString(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export interface ReferenceArchiveReaderProps {
  runId: string
  onDeleted: (runId: string) => void
  onDirtyChange?: (dirty: boolean) => void
}

export function ReferenceArchiveReader({ runId, onDeleted, onDirtyChange }: ReferenceArchiveReaderProps) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.locale)
  useLocaleStore(s => s.interfaceLocale)
  const project = useProjectStore(s => s.currentProject)

  const [loaded, setLoaded] = useState<LoadedReferenceArchive | null>(null)
  const [settledKey, setSettledKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [styleDraft, setStyleDraft] = useState('')
  const [styleApplyMode, setStyleApplyMode] = useState<WritingStyleApplyMode>('replace')
  const [appliedStyleState, setAppliedStyleState] = useState<{
    draft: string
    mode: WritingStyleApplyMode
    committedValue: string
  } | null>(null)
  const [listViewState, setListViewState] = useState<ArchiveListViewState>(() => defaultArchiveListViewState(''))
  const reads = useRef(new LatestRequestGate())
  const editedRunRef = useRef<string>('')
  const requestKey = `${project?.sessionLease ?? ''}:${runId}`

  const reload = useCallback(async (preserveDraft = false, preserveError = false) => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    const targetKey = `${session.leaseId}:${runId}`
    const req = reads.current.begin()
    try {
      const next = await loadReferenceArchive(runId, session, session.projectPath)
      if (!reads.current.isLatest(req) || !isProjectSessionCurrent(session)) return
      const matched = next && next.detail.summary.runId === runId ? next : null
      setLoaded(matched)
      if (!preserveError) setError('')
      setSettledKey(targetKey)
      if (!preserveDraft || editedRunRef.current !== targetKey) {
        setStyleDraft(matched?.detail.writingStyle ?? '')
        setStyleApplyMode('replace')
        setAppliedStyleState(null)
        setDeleteOpen(false)
        editedRunRef.current = targetKey
      } else {
        const refreshedStyleField = matched?.fields.find(field => field.field === 'writingStyle')
        const refreshedCurrentStyle = refreshedStyleField ? String(refreshedStyleField.current).trim() : ''
        setAppliedStyleState(prev => (
          prev && prev.committedValue !== refreshedCurrentStyle ? null : prev
        ))
      }
    } catch (caught) {
      if (!reads.current.isLatest(req) || !isProjectSessionCurrent(session)) return
      setLoaded(prev => (preserveDraft && prev?.detail.summary.runId === runId ? prev : null))
      setDeleteOpen(false)
      setError(failureText(currentInterfaceLocale(), reasonOf(caught)))
      setSettledKey(targetKey)
    }
  }, [runId])

  useEffect(() => {
    editedRunRef.current = ''
    void Promise.resolve().then(() => reload(false))
  }, [project?.sessionLease, reload, runId])

  const activeLoaded = loaded && loaded.detail.summary.runId === runId ? loaded : null
  const loading = settledKey !== requestKey
  const styleField = activeLoaded?.fields.find(field => field.field === 'writingStyle')
  const currentStyle = styleField ? String(styleField.current) : ''
  const effectiveApplyMode: WritingStyleApplyMode = currentStyle.trim() ? styleApplyMode : 'replace'
  const composedStyle = composeWritingStyleApplication(
    currentStyle,
    styleDraft,
    effectiveApplyMode,
  )
  const styleAlreadyMatched = Boolean(styleField) && (
    composedStyle === currentStyle.trim()
    || (appliedStyleState !== null
      && appliedStyleState.draft === styleDraft.trim()
      && appliedStyleState.mode === effectiveApplyMode)
  )
  const archiveStyleDirty = !loading
    && Boolean(activeLoaded && styleField)
    && styleDraft !== (activeLoaded?.detail.writingStyle ?? '')
    && !styleAlreadyMatched

  const onDirtyChangeRef = useRef(onDirtyChange)
  useEffect(() => { onDirtyChangeRef.current = onDirtyChange })
  useEffect(() => {
    onDirtyChangeRef.current?.(archiveStyleDirty)
  }, [archiveStyleDirty])
  useEffect(() => () => {
    onDirtyChangeRef.current?.(false)
  }, [])

  const showValue = (value: string | number) => {
    const choice = CHOICE_NAMES.get(String(value))
    return choice ? text(...choice) : String(value)
  }

  const copyItem = async (item: ImportFillSuggestion, successMessage: string, onWritten?: () => void) => {
    if (loading || !activeLoaded) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    setBusy(true)
    setError('')
    try {
      await adoptImportSuggestions([item], session, session.projectPath, runId, {
        rejectUnsavedEdits: true,
        onCommitted: onWritten,
      })
      if (!isProjectSessionCurrent(session)) return
      toast.success(successMessage)
      await reload(true)
    } catch (caught) {
      if (!isProjectSessionCurrent(session)) return
      setError(failureText(currentInterfaceLocale(), reasonOf(caught)))
      await reload(true, true)
    } finally {
      if (isProjectSessionCurrent(session)) setBusy(false)
    }
  }

  const handleDelete = async () => {
    if (loading || !activeLoaded) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    setBusy(true)
    setError('')
    try {
      await deleteReferenceArchive(runId, session, session.projectPath)
      if (!isProjectSessionCurrent(session)) return
      toast.success(text('参考书档案已删除', 'Reference archive deleted.', '参考書アーカイブを削除しました。'))
      onDeleted(runId)
    } catch (caught) {
      if (!isProjectSessionCurrent(session)) return
      setError(failureText(currentInterfaceLocale(), reasonOf(caught)))
    } finally {
      if (isProjectSessionCurrent(session)) setBusy(false)
    }
  }

  if (loading) {
    return <p className="stage-kb-help stage-kb-hint" role="status">{text('正在读取参考书档案…', 'Loading reference archive…', '参考書アーカイブを読み込み中…')}</p>
  }

  if (!activeLoaded) {
    return error
      ? <Notice tone="danger" title={text('读取参考书档案失败', 'Could not read reference archive', '参考書アーカイブを読み込めませんでした。')}>{error}</Notice>
      : <p className="stage-kb-help stage-kb-hint">{text('未找到这份参考书档案。', 'Reference archive not found.', 'この参考書アーカイブは見つかりませんでした。')}</p>
  }

  const { detail, fields } = activeLoaded
  const { summary } = detail
  const archiveListKey = `${project?.sessionLease ?? ''}:${summary.runId}`
  const activeListView = listViewState.archiveKey === archiveListKey
    ? listViewState
    : defaultArchiveListViewState(archiveListKey)
  const visibleCharacters = activeListView.charactersOpen
    ? detail.characters.slice(0, activeListView.charactersLimit)
    : []
  const nextCharacterBatch = Math.min(
    ARCHIVE_LIST_PAGE_SIZE,
    Math.max(0, detail.characters.length - visibleCharacters.length),
  )
  const visibleBlueprints = activeListView.blueprintsOpen
    ? detail.blueprints.slice(0, activeListView.blueprintsLimit)
    : []
  const nextBlueprintBatch = Math.min(
    ARCHIVE_LIST_PAGE_SIZE,
    Math.max(0, detail.blueprints.length - visibleBlueprints.length),
  )
  const otherFields = fields.filter(field => field.field !== 'writingStyle')
  const moduleSummary = summary.modules.map(mod => text(...MODULE_NAMES[mod])).join(text('、', ', ', '・'))
  const archiveTime = formatArchiveTime(summary.completedAt ?? summary.updatedAt, locale)
  const emptyText = text('（未填）', '(empty)', '（未入力）')

  return (
    <div className="stage-kb-archive" data-testid="kb-reference-archive-reader">
      <header className="stage-kb-reader-head">
        <div className="stage-kb-eyebrow">
          {summary.styleOnly
            ? text('参考书档案 · 只学文风', 'Reference archive · Style only', '参考書アーカイブ · 文体のみ')
            : text('参考书档案 · 已隔离', 'Reference archive · Isolated', '参考書アーカイブ · 隔離済み')}
        </div>
        <Button
          variant="danger"
          size="sm"
          disabled={busy}
          onClick={() => setDeleteOpen(true)}
        >
          <Trash2 size={13} aria-hidden />
          {text('删除档案…', 'Delete archive…', 'アーカイブを削除…')}
        </Button>
      </header>

      <h2 className="stage-kb-doc-title">{summary.sourceTitle}</h2>

      <p className="stage-kb-meta">
        {text(`共 ${summary.totalChapters} 章`, `${summary.totalChapters} ${pluralEn(summary.totalChapters, 'chapter')}`, `全${summary.totalChapters}章`)}
        {moduleSummary ? ` · ${moduleSummary}` : ''}
        {` · ${archiveTime}`}
      </p>

      <Notice title={text('拆解结果独立保存，不污染本书创作', 'Stored separately from this book', '作品データとは分離して保存されています')}>
        {text(
          '写作、审稿、修稿默认不会引用这里的任何参考书内容。需要借鉴某项时，确认后才会写入本书设定。',
          'Drafting, reviewing, and revising never pull from this archive by default. Nothing enters your book until you explicitly apply or copy it.',
          '執筆・レビュー・改稿ではここの内容を参照しません。必要な項目だけを確定してから作品設定に反映します。',
        )}
      </Notice>

      {error && (
        <Notice tone="danger" title={text('操作未完成', 'Action could not complete', '操作を完了できませんでした。')}>
          {error}
        </Notice>
      )}

      {styleField && (
        <section className="stage-kb-archive-section" data-testid="kb-archive-style-section">
          <h3 className="stage-kb-archive-heading">{text('文风与写法', 'Writing style & craft', '文体と書き方')}</h3>
          <StyleDraftReview
            currentValue={currentStyle}
            draft={styleDraft}
            onDraftChange={setStyleDraft}
            applyMode={styleApplyMode}
            onApplyModeChange={setStyleApplyMode}
            leakSource={detail.leakCheckSource}
            disabled={busy}
            actionSlot={(
              <div className="stage-kb-archive-actions">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || !styleDraft.trim() || styleAlreadyMatched}
                  aria-label={text('把「文风」应用到本书设定', 'Apply writing style to this book', '「文体」をこの作品の設定に適用')}
                  onClick={() => void copyItem(
                    { field: 'writingStyle', current: currentStyle, inferred: composedStyle },
                    text('已应用到本书文风', 'Applied to this book’s writing style.', 'この作品の文体に適用しました。'),
                    () => setAppliedStyleState({
                      draft: styleDraft.trim(),
                      mode: effectiveApplyMode,
                      committedValue: composedStyle.trim(),
                    }),
                  )}
                >
                  {styleAlreadyMatched
                    ? text('已应用到本书文风', 'Applied to writing style', '文体に適用済み')
                    : text('应用到本书文风', 'Apply to writing style', 'この作品の文体に適用')}
                </Button>
              </div>
            )}
          />
        </section>
      )}

      {otherFields.length > 0 && (
        <section className="stage-kb-archive-section" data-testid="kb-archive-global-section">
          <h3 className="stage-kb-archive-heading">{text('宏观结构与设定', 'Macro structure & settings', '全体構成と設定')}</h3>
          <ul className="stage-kb-archive-fields">
            {otherFields.map(item => {
              const label = text(...FIELD_NAMES[item.field])
              const currentDisplay = String(item.current).trim() ? showValue(item.current) : emptyText
              const inferredDisplay = showValue(item.inferred)
              const matched = item.current === item.inferred
              return (
                <li key={item.field} className="stage-kb-archive-card">
                  <div className="stage-kb-archive-card-head">
                    <span className="stage-kb-archive-card-name">{label}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy || matched}
                      aria-label={text(`把「${label}」复制到本书设定`, `Copy ${label} to this book`, `「${label}」をこの作品の設定にコピー`)}
                      onClick={() => void copyItem(
                        item,
                        text(`已将「${label}」复制到本书设定`, `Copied ${label} to this book.`, `「${label}」をこの作品の設定にコピーしました。`),
                      )}
                    >
                      {matched
                        ? text('已复制到本书', 'Copied to book', 'コピー済み')
                        : text('复制到本书设定', 'Copy to this book', 'この作品の設定にコピー')}
                    </Button>
                  </div>
                  <dl className="stage-kb-archive-dl">
                    <dt>{text('本书现在', 'Current', '現在')}</dt>
                    <dd>{currentDisplay}</dd>
                    <dt>{text('参考书', 'Reference', '参考書')}</dt>
                    <dd>{inferredDisplay}</dd>
                  </dl>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {detail.characters.length > 0 && (
        <details
          key={`characters:${archiveListKey}`}
          className="stage-kb-archive-details"
          data-testid="kb-archive-characters"
          onToggle={event => {
            const nextOpen = event.currentTarget.open
            setListViewState(prev => ({
              ...(prev.archiveKey === archiveListKey ? prev : defaultArchiveListViewState(archiveListKey)),
              charactersOpen: nextOpen,
            }))
          }}
        >
          <summary>
            <ChevronRight size={14} aria-hidden />
            <span>{text(`参考角色（${detail.characters.length} 位）`, `Reference characters (${detail.characters.length})`, `参考キャラクター（${detail.characters.length}人）`)}</span>
          </summary>
          {activeListView.charactersOpen && (
            <>
              <p className="stage-kb-help">{text('仅供查阅借鉴，未写入本书角色名单。', 'Read-only reference preview; not written to this book’s cast.', '閲覧専用です。この作品の登場人物には書き込みません。')}</p>
              <ul className="stage-kb-archive-list">
                {visibleCharacters.map((character, index) => (
                  <li key={`${character.name}-${index}`}>
                    <strong>{character.name}</strong>
                    {character.personality ? <span>{character.personality}</span> : null}
                  </li>
                ))}
              </ul>
              {nextCharacterBatch > 0 && (
                <div className="stage-kb-help">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setListViewState(prev => {
                      const base = prev.archiveKey === archiveListKey
                        ? prev
                        : defaultArchiveListViewState(archiveListKey)
                      return {
                        ...base,
                        charactersOpen: true,
                        charactersLimit: base.charactersLimit + ARCHIVE_LIST_PAGE_SIZE,
                      }
                    })}
                  >
                    {text(
                      `显示后 ${nextCharacterBatch} 位（共 ${detail.characters.length} 位）`,
                      `Show next ${nextCharacterBatch} ${pluralEn(nextCharacterBatch, 'character')} (${detail.characters.length} total)`,
                      `次の${nextCharacterBatch}人を表示（全${detail.characters.length}人）`,
                    )}
                  </Button>
                </div>
              )}
            </>
          )}
        </details>
      )}

      {detail.blueprints.length > 0 && (
        <details
          key={`blueprints:${archiveListKey}`}
          className="stage-kb-archive-details"
          data-testid="kb-archive-blueprints"
          onToggle={event => {
            const nextOpen = event.currentTarget.open
            setListViewState(prev => ({
              ...(prev.archiveKey === archiveListKey ? prev : defaultArchiveListViewState(archiveListKey)),
              blueprintsOpen: nextOpen,
            }))
          }}
        >
          <summary>
            <ChevronRight size={14} aria-hidden />
            <span>{text(`逐章细纲（${detail.blueprints.length} 章）`, `Chapter outlines (${detail.blueprints.length})`, `章別プロット（${detail.blueprints.length}章）`)}</span>
          </summary>
          {activeListView.blueprintsOpen && (
            <>
              <p className="stage-kb-help">{text('仅供查阅借鉴，未写入本书蓝图。', 'Read-only reference preview; not written to this book’s blueprints.', '閲覧専用です。この作品のブループリントには書き込みません。')}</p>
              <ul className="stage-kb-archive-list">
                {visibleBlueprints.map(blueprint => (
                  <li key={blueprint.chapterNumber}>
                    <strong>{text(`第 ${blueprint.chapterNumber} 章 ${blueprint.title}`, `Chapter ${blueprint.chapterNumber} ${blueprint.title}`, `第${blueprint.chapterNumber}章 ${blueprint.title}`)}</strong>
                    {blueprint.keyEvents ? <span>{blueprint.keyEvents}</span> : null}
                  </li>
                ))}
              </ul>
              {nextBlueprintBatch > 0 && (
                <div className="stage-kb-help">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setListViewState(prev => {
                      const base = prev.archiveKey === archiveListKey
                        ? prev
                        : defaultArchiveListViewState(archiveListKey)
                      return {
                        ...base,
                        blueprintsOpen: true,
                        blueprintsLimit: base.blueprintsLimit + ARCHIVE_LIST_PAGE_SIZE,
                      }
                    })}
                  >
                    {text(
                      `显示后 ${nextBlueprintBatch} 章（共 ${detail.blueprints.length} 章）`,
                      `Show next ${nextBlueprintBatch} ${pluralEn(nextBlueprintBatch, 'chapter')} (${detail.blueprints.length} total)`,
                      `次の${nextBlueprintBatch}章を表示（全${detail.blueprints.length}章）`,
                    )}
                  </Button>
                </div>
              )}
            </>
          )}
        </details>
      )}

      {summary.hasKnowledge && (
        <p className="stage-kb-help">
          {text(
            '本书已建立独立参考知识索引，可在右侧直接按关键词检索参考原文。',
            'An isolated reference index is available. Search its passages from the panel on the right.',
            '独立した参考索引が作成されています。右側の検索欄から原文を検索できます。',
          )}
        </p>
      )}

      <DangerConfirm
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={text('删除这份参考书档案？', 'Delete this reference archive?', 'この参考書アーカイブを削除しますか？')}
        consequence={text(
          `会删除「${summary.sourceTitle}」保存的拆解记录（文风、结构设定、参考角色与逐章细纲）。你的本书正文、蓝图和已应用的设定不受影响。`,
          `This removes the saved breakdown archive for “${summary.sourceTitle}” (style, settings, cast, outlines). Your manuscript, blueprints, and applied settings are untouched.`,
          `「${summary.sourceTitle}」の分析アーカイブ（文体・設定・人物・章別プロット）を削除します。あなたの本文、ブループリント、適用済みの設定には影響しません。`,
        )}
        recoverability={text('删除后无法恢复，如需再看需要重新拆解。', 'This cannot be undone. You would need to re-analyze the book to restore it.', '削除すると元に戻せません。再度参照するには分析をやり直す必要があります。')}
        confirmLabel={text('删除档案', 'Delete archive', 'アーカイブを削除')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => void handleDelete()}
      />
    </div>
  )
}
