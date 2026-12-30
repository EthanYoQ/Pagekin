import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react'
import type { ImportFillField, ImportFillSuggestion } from '../../../shared/import-fill-empty'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import { displayedErrorMessage } from '../../../i18n/app-errors'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import type { WorkflowRun } from '../../../stores/workflow-store'
import {
  adoptImportSuggestions,
  composeWritingStyleApplication,
  loadImportRunOutcome,
  type ImportRunSuggestionsOutcome,
  type ReferenceIsolatedArchive,
  type WritingStyleApplyMode,
} from '../../../services/workflows/import-suggestions'
import { projectSessionContextFromProject, sameProjectPathKey } from '../../../shared/project-session-context'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import type { StyleLeakCheckSource } from '../../../shared/style-leak-check'
import { POV_OPTIONS, STRUCTURE_OPTIONS } from '../setup/setup-fields'
import { StyleDraftReview } from '../shared/StyleDraftReview'
import { Button } from '../../ui/Button'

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

const CHOICE_NAMES = new Map<string, Pair>([...POV_OPTIONS, ...STRUCTURE_OPTIONS])
const EMPTY_OUTCOME: ImportRunSuggestionsOutcome = { kind: 'fill-empty', suggestions: [] }

const RAW_ARCHIVE_HEADER = /^(?:#{1,6}\s*)?【?(?:风格档案|仿写指南|Style profile|Imitation guide|スタイルプロフィール|模倣ガイド)】?\s*[:：]?\s*$/iu
const RAW_ARCHIVE_KEY_PREFIX = /^(?:风格档案|仿写指南|节奏与结构|句式与场景|对话与情绪|叙述声线|幽默节拍|心动节拍|幽默与心动节拍|Style profile|Imitation guide|Pacing (?:&|and) structure|Sentence (?:&|and) scene|Dialogue (?:&|and) emotion|Narrative voice)\s*[:：]\s*/iu

function cleanArchiveDisplayValue(raw: string): string {
  const lines: string[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) {
      lines.push('')
      continue
    }
    if (RAW_ARCHIVE_HEADER.test(trimmed)) continue
    const cleaned = trimmed
      .replace(/^(?:[-*•]+|\d+[.)、])\s+/u, '')
      .replace(/\*\*(.*?)\*\*/gu, '$1')
      .replace(RAW_ARCHIVE_KEY_PREFIX, '')
      .trim()
    if (cleaned) lines.push(cleaned)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() || raw
}

type AppliedWritingStyleState = {
  session: ProjectSessionContext
  draft: string
  mode: WritingStyleApplyMode
  committedValue: string
}

function reconcileAppliedStyleState(
  previous: AppliedWritingStyleState | null,
  session: ProjectSessionContext | null,
  outcome: ImportRunSuggestionsOutcome,
): AppliedWritingStyleState | null {
  if (!previous || previous.session !== session) return null
  if (outcome.kind !== 'reference-isolated') return null
  const styleField = outcome.archive.fields.find(field => field.field === 'writingStyle')
  const refreshedCurrentStyle = styleField ? String(styleField.current).trim() : ''
  return previous.committedValue === refreshedCurrentStyle ? previous : null
}

export function ImportSuggestions({ run }: { run: WorkflowRun }) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.locale)
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const projectId = useProjectStore(s => s.currentProject?.id)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const session = useMemo(() => {
    const current = projectId && projectPath && sessionLease
      ? projectSessionContextFromProject({ id: projectId, path: projectPath, sessionLease }) : null
    return current && sameProjectPathKey(run.projectPath, current.projectPath) && current.projectId === run.projectSession?.projectId
      ? current : null
  }, [projectId, projectPath, sessionLease, run.projectPath, run.projectSession?.projectId])
  const [loaded, setLoaded] = useState<{
    session: ProjectSessionContext | null
    outcome: ImportRunSuggestionsOutcome
    failure?: { reason: unknown }
  }>({ session: null, outcome: EMPTY_OUTCOME })
  const [appliedStyleState, setAppliedStyleState] = useState<AppliedWritingStyleState | null>(null)
  const [busy, setBusy] = useState(false)
  const suggestionReads = useRef(new LatestRequestGate())
  const activeSession = useRef(session)
  const current = loaded.session === session
  const outcome = current ? loaded.outcome : EMPTY_OUTCOME
  const activeAppliedStyle = appliedStyleState && appliedStyleState.session === session ? appliedStyleState : null
  const error = current && loaded.failure ? displayedErrorMessage(interfaceLocale, loaded.failure.reason) : ''

  const reload = useCallback(async (): Promise<ImportRunSuggestionsOutcome> => (
    session ? loadImportRunOutcome(run.importRunId ?? run.id, session, run.projectPath) : EMPTY_OUTCOME
  ), [run.id, run.importRunId, run.projectPath, session])

  useEffect(() => {
    activeSession.current = session
    const load = suggestionReads.current.begin()
    void reload().then(next => {
      if (suggestionReads.current.isLatest(load)) {
        setLoaded({ session, outcome: next })
        setAppliedStyleState(previous => reconcileAppliedStyleState(previous, session, next))
      }
    }).catch(failure => {
      if (suggestionReads.current.isLatest(load)) {
        setLoaded(previous => ({
          session,
          outcome: previous.session === session ? previous.outcome : EMPTY_OUTCOME,
          failure: { reason: failure },
        }))
      }
    })
  }, [locale, reload, session])

  const adopt = async (chosen: ImportFillSuggestion[], rejectUnsavedEdits = false, onWritten?: () => void) => {
    if (!session) return
    setBusy(true)
    setLoaded(previous => ({ ...previous, failure: undefined }))
    try {
      await adoptImportSuggestions(chosen, session, run.projectPath, run.importRunId ?? run.id, {
        rejectUnsavedEdits,
        onCommitted: onWritten,
      })
      if (activeSession.current !== session) return
      const load = suggestionReads.current.begin()
      const next = await reload()
      if (suggestionReads.current.isLatest(load)) {
        setLoaded(previous => previous.session === session ? { session, outcome: next } : previous)
        setAppliedStyleState(previous => reconcileAppliedStyleState(previous, session, next))
      }
    } catch (failure) {
      if (activeSession.current !== session) return
      const load = suggestionReads.current.begin()
      try {
        const next = await reload()
        if (suggestionReads.current.isLatest(load)) {
          setLoaded(previous => previous.session === session ? { session, outcome: next, failure: { reason: failure } } : previous)
          setAppliedStyleState(previous => reconcileAppliedStyleState(previous, session, next))
        }
      } catch {
        setLoaded(previous => previous.session === session ? { ...previous, failure: { reason: failure } } : previous)
      }
    } finally {
      setBusy(false)
    }
  }

  if (!session) return null
  const show = (value: string | number) => {
    const choice = CHOICE_NAMES.get(String(value))
    return choice ? text(...choice) : String(value)
  }

  if (outcome.kind === 'reference-isolated') {
    return (
      <ReferenceIsolatedSection
        archive={outcome.archive}
        appliedStyleState={activeAppliedStyle}
        onStyleCommitted={committed => setAppliedStyleState({ session, ...committed })}
        busy={busy}
        error={error}
        show={show}
        onCopy={(item, onWritten) => void adopt([item], true, onWritten)}
      />
    )
  }

  const items = outcome.suggestions
  if (items.length === 0 && !error) return null
  return (
    <section className="run-suggestions" aria-label={text('反推建议', 'Inferred suggestions', '推定結果の提案')}>
      {items.length > 0 && (
        <>
          <p className="run-confirm-summary">{text(`${items.length} 条反推结果与你已有的内容不同`, `${items.length} inferred ${items.length === 1 ? 'value differs' : 'values differ'} from what you wrote`, `${items.length}件の推定結果が既存の内容と異なります。`)}</p>
          <p className="run-note">{text('导入没有改动这些内容。需要的话逐条采用，采用后会替换现有内容。', 'The import left these unchanged. Adopt any you want; adopting replaces what is there now.', '取り込み時には元の内容を残しました。採用した項目だけを推定結果に置き換えます。')}</p>
          <ul className="run-suggestion-list">
            {items.map(item => (
              <SuggestionCard
                key={item.field}
                name={text(...FIELD_NAMES[item.field])}
                current={show(item.current)}
                inferred={show(item.inferred)}
                inferredLabel={text('反推', 'Inferred', '推定結果')}
                actionLabel={text('采用', 'Adopt', '採用')}
                actionAria={text(`采用「${text(...FIELD_NAMES[item.field])}」的反推结果`, `Adopt the inferred ${text(...FIELD_NAMES[item.field])}`, `「${text(...FIELD_NAMES[item.field])}」の推定結果を採用`)}
                busy={busy}
                onAdopt={() => void adopt([item])}
              />
            ))}
          </ul>
        </>
      )}
      {error && <p className="run-note" data-tone="danger" role="alert">{error}</p>}
      {items.length > 1 && (
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void adopt(items)}>{text('全部采用', 'Adopt all', 'すべて採用')}</Button>
      )}
    </section>
  )
}

function ReferenceIsolatedSection({ archive, appliedStyleState, onStyleCommitted, busy, error, show, onCopy }: {
  archive: ReferenceIsolatedArchive
  appliedStyleState: { draft: string; mode: WritingStyleApplyMode; committedValue: string } | null
  onStyleCommitted: (committed: { draft: string; mode: WritingStyleApplyMode; committedValue: string }) => void
  busy: boolean
  error: string
  show: (value: string | number) => string
  onCopy: (item: ImportFillSuggestion, onWritten?: () => void) => void
}) {
  const text = useLocaleStore(s => s.text)
  const hasContent = archive.fields.length > 0 || archive.characters.length > 0 || archive.blueprints.length > 0
  if (!hasContent && !error) return null
  const emptyText = text('（未填）', '(empty)', '（未入力）')
  const styleItem = archive.fields.find(item => item.field === 'writingStyle')
  const otherFields = archive.fields.filter(item => item.field !== 'writingStyle')
  return (
    <section
      className="run-suggestions"
      data-testid="run-reference-isolated-archive"
      aria-label={text('参考书拆解档案', 'Reference book archive', '参考書の分析アーカイブ')}
    >
      <p className="run-confirm-summary">
        {text('参考书拆解档案', 'Reference book archive', '参考書の分析アーカイブ')}
      </p>
      {hasContent && (
        <p className="run-note">
          {archive.fields.length > 0
            ? text('拆解结果不会自动写入本书。', 'Analysis results are not added to this book automatically.', '分析結果はこの作品に自動では反映されません。')
            : text('以下样本仅供查阅。', 'These samples are for reference only.', '以下のサンプルは閲覧専用です。')}
        </p>
      )}
      {(styleItem || otherFields.length > 0) && (
        <ul className="run-suggestion-list">
          {styleItem && (
            <WritingStyleIsolatedCard
              item={styleItem}
              appliedState={appliedStyleState}
              onStyleCommitted={onStyleCommitted}
              leakSource={archive.leakCheckSource ?? {}}
              busy={busy}
              onApply={onCopy}
            />
          )}
          {otherFields.map(item => {
            const label = text(...FIELD_NAMES[item.field])
            const currentDisplay = String(item.current).trim() ? show(item.current) : emptyText
            const cleanedInferred = typeof item.inferred === 'string' && !CHOICE_NAMES.has(item.inferred)
              ? cleanArchiveDisplayValue(item.inferred)
              : item.inferred
            const inferredDisplay = show(cleanedInferred)
            const matched = item.current === cleanedInferred || item.current === item.inferred
            return (
              <SuggestionCard
                key={item.field}
                name={label}
                currentLabel={text('本书', 'This book', 'この作品')}
                current={currentDisplay}
                inferred={inferredDisplay}
                inferredLabel={text('参考书', 'Reference', '参考書')}
                actionLabel={matched
                  ? text('已复制到本书', 'Copied to book', 'コピー済み')
                  : text('复制到本书设定', 'Copy to this book', 'この作品の設定にコピー')}
                actionAria={matched
                  ? text(`已将「${label}」复制到本书`, `Copied ${label} to this book`, `「${label}」をこの作品にコピー済み`)
                  : text(`把「${label}」复制到本书设定`, `Copy ${label} to this book`, `「${label}」をこの作品の設定にコピー`)}
                busy={busy || matched}
                onAdopt={() => onCopy({ ...item, inferred: cleanedInferred })}
              />
            )
          })}
        </ul>
      )}
      {archive.characters.length > 0 && (
        <details className="run-isolated-details" data-testid="run-isolated-characters">
          <summary>
            <ChevronRight size={14} aria-hidden />
            <span>{text(`参考角色样本（${archive.characters.length} 位）`, `Reference characters (${archive.characters.length})`, `参考キャラクター（${archive.characters.length}人）`)}</span>
          </summary>
          <p className="run-note">{text('仅供查阅借鉴，未写入本书角色与蓝图', 'Read-only reference preview; not written to this book’s cast or blueprints', '閲覧・参考専用です。この作品の登場人物やブループリントには書き込みません')}</p>
          <ul className="run-isolated-preview-list">
            {archive.characters.map((character, index) => (
              <li key={`${character.name}-${index}`}>
                <strong>{character.name}</strong>
                {character.personality ? <span>{character.personality}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      )}
      {archive.blueprints.length > 0 && (
        <details className="run-isolated-details" data-testid="run-isolated-blueprints">
          <summary>
            <ChevronRight size={14} aria-hidden />
            <span>{text(`逐章细纲样本（${archive.blueprints.length} 章）`, `Chapter outline samples (${archive.blueprints.length})`, `章別プロット見本（${archive.blueprints.length}章）`)}</span>
          </summary>
          <p className="run-note">{text('仅供查阅借鉴，未写入本书角色与蓝图', 'Read-only reference preview; not written to this book’s cast or blueprints', '閲覧・参考専用です。この作品の登場人物やブループリントには書き込みません')}</p>
          <ul className="run-isolated-preview-list">
            {archive.blueprints.map(blueprint => (
              <li key={blueprint.chapterNumber}>
                <strong>{text(`第 ${blueprint.chapterNumber} 章 ${blueprint.title}`, `Chapter ${blueprint.chapterNumber} ${blueprint.title}`, `第${blueprint.chapterNumber}章 ${blueprint.title}`)}</strong>
                {blueprint.keyEvents ? <span>{blueprint.keyEvents}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      )}
      {error && <p className="run-note" data-tone="danger" role="alert">{error}</p>}
    </section>
  )
}

function WritingStyleIsolatedCard({ item, appliedState, onStyleCommitted, leakSource, busy, onApply }: {
  item: ImportFillSuggestion
  appliedState: { draft: string; mode: WritingStyleApplyMode; committedValue: string } | null
  onStyleCommitted: (committed: { draft: string; mode: WritingStyleApplyMode; committedValue: string }) => void
  leakSource: StyleLeakCheckSource
  busy: boolean
  onApply: (next: ImportFillSuggestion, onWritten?: () => void) => void
}) {
  const text = useLocaleStore(s => s.text)
  const currentStyle = String(item.current)
  const initialDraft = cleanArchiveDisplayValue(String(item.inferred))
  const [draft, setDraft] = useState(initialDraft)
  const [applyMode, setApplyMode] = useState<WritingStyleApplyMode>('replace')
  const prevInitialRef = useRef(initialDraft)
  useEffect(() => {
    if (prevInitialRef.current !== initialDraft) {
      prevInitialRef.current = initialDraft
      setDraft(initialDraft)
    }
  }, [initialDraft])

  const effectiveApplyMode: WritingStyleApplyMode = currentStyle.trim() ? applyMode : 'replace'
  const composed = composeWritingStyleApplication(
    currentStyle,
    draft,
    effectiveApplyMode,
  )
  const matched = composed === currentStyle.trim() || (
    appliedState !== null
    && appliedState.draft === draft.trim()
    && appliedState.mode === effectiveApplyMode
  )
  const label = text(...FIELD_NAMES.writingStyle)
  const emptyText = text('（未填）', '(empty)', '（未入力）')

  return (
    <li className="run-suggestion" data-testid="run-isolated-style-card">
      <div className="run-suggestion-head">
        <span className="run-suggestion-name">{label}</span>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || !draft.trim() || matched}
          onClick={() => onApply(
            { field: 'writingStyle', current: currentStyle, inferred: composed },
            () => onStyleCommitted({
              draft: draft.trim(),
              mode: effectiveApplyMode,
              committedValue: composed.trim(),
            }),
          )}
        >
          {matched
            ? text('已应用到本书', 'Applied to book', '適用済み')
            : text('应用到本书文风', 'Apply to writing style', 'この作品の文体に適用')}
        </Button>
      </div>
      <dl className="run-suggestion-values" data-expanded>
        <dt>{text('本书', 'This book', 'この作品')}</dt>
        <dd>{currentStyle.trim() || emptyText}</dd>
      </dl>
      <div style={{ marginTop: 8 }}>
        <StyleDraftReview
          currentValue={currentStyle}
          draft={draft}
          onDraftChange={setDraft}
          applyMode={applyMode}
          onApplyModeChange={setApplyMode}
          leakSource={leakSource}
          disabled={busy}
          compact
        />
      </div>
    </li>
  )
}

function SuggestionCard({ name, currentLabel, current, inferred, inferredLabel, actionLabel, actionAria, busy, onAdopt }: {
  name: string
  currentLabel?: string
  current: string
  inferred: string
  inferredLabel: string
  actionLabel: string
  actionAria: string
  busy: boolean
  onAdopt: () => void
}) {
  const text = useLocaleStore(s => s.text)
  const valuesId = useId()
  const values = useRef<HTMLDListElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [truncated, setTruncated] = useState(false)

  useLayoutEffect(() => {
    const list = values.current
    if (!list || expanded) return
    const measure = () => setTruncated([...list.querySelectorAll('dd')].some(value => value.scrollHeight > value.clientHeight))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [expanded, current, inferred])

  return (
    <li className="run-suggestion">
      <div className="run-suggestion-head">
        <span className="run-suggestion-name">{name}</span>
        <Button variant="secondary" size="sm" disabled={busy} aria-label={actionAria} onClick={onAdopt}>
          {actionLabel}
        </Button>
      </div>
      <dl ref={values} id={valuesId} className="run-suggestion-values" data-expanded={expanded || undefined}>
        <dt>{currentLabel ?? text('现在', 'Now', '現在')}</dt>
        <dd>{current}</dd>
        <dt>{inferredLabel}</dt>
        <dd>{inferred}</dd>
      </dl>
      {(expanded || truncated) && (
        <Button variant="text" size="sm" className="run-suggestion-toggle" aria-expanded={expanded} aria-controls={valuesId}
          onClick={() => setExpanded(value => !value)}>
          {expanded ? text('收起', 'Show less', '折りたたむ') : text('展开全文', 'Show all', '全文を表示')}
          {expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
        </Button>
      )}
    </li>
  )
}
