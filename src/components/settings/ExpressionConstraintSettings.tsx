import { useState, useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, ChevronRight, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react'
import {
  getBuiltinPromptTemplate,
  promptCatalog,
  saveCustomPrompt,
  saveProjectCustomPrompt,
  deleteCustomPrompt,
  deleteProjectCustomPrompt,
  type PromptTemplate,
} from '../../services/prompt-templates'
import type { PromptSource, ResolvedPrompt } from '../../services/prompt-catalog'
import { BUILTIN_EXPRESSION_CONSTRAINT_KEYS, isExpressionConstraintKey } from '../../shared/expression-constraints'
import { resolveWritingLanguage, type WritingLanguage } from '../../shared/writing-language'
import { useProjectStore } from '../../stores/project-store'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { captureProjectSession, isProjectSessionCurrent } from '../project-session-gate'
import { Button } from '../ui/Button'
import { DangerConfirm } from '../ui/DangerConfirm'
import { cn } from '../../lib/utils'
import { useLocaleStore } from '../../stores/locale-store'
import { leaveSettings, useUnsavedSettings } from './unsaved-settings'
import { PromptScopeSaveButtons, PromptSourceBadge } from './PromptScopeControls'
import { SETTINGS_AREA, SETTINGS_FIELD } from './settings-field'

type ConstraintDraft = { name: string; description: string; content: string; enabled: boolean }
type NewDraft = { scope: string; key: string; name: string; description: string; content: string }
type SaveNotice = { type: 'success' | 'error'; msg: string; scope?: string }
type ConstraintEdits = {
  scope: string
  expanded: string | null
  drafts: ReadonlyMap<string, ConstraintDraft>
  notice: SaveNotice | null
}

const sameDraft = (a: ConstraintDraft, b: ConstraintDraft) =>
  a.name === b.name && a.description === b.description && a.content === b.content && a.enabled === b.enabled

const draftOf = (template: PromptTemplate): ConstraintDraft => ({
  name: typeof template.name === 'string' ? template.name : '',
  description: typeof template.description === 'string' ? template.description : '',
  content: template.content,
  enabled: template.enabled !== false,
})

const constraintFieldsValid = (draft: Pick<ConstraintDraft, 'name' | 'content'>) =>
  draft.name.trim().length > 0 && draft.content.trim().length > 0

const templateOf = (key: string, draft: ConstraintDraft, writingLanguage: WritingLanguage): PromptTemplate => ({
  key,
  writingLanguage,
  name: draft.name,
  description: draft.description,
  content: draft.content,
  variables: {},
  enabled: draft.enabled,
})

function ConstraintNotice({ notice }: { notice: SaveNotice }) {
  return (
    <div
      className={cn(
        'text-xs px-3 py-1.5 rounded-lg',
        notice.type === 'success'
          ? 'bg-green-500/10 text-[var(--ok)] border border-green-500/20'
          : 'bg-red-500/10 text-[var(--danger)] border border-red-500/20',
      )}
    >
      {notice.type === 'success'
        ? <CheckCircle2 size={13} className="inline mr-1" />
        : <XCircle size={13} className="inline mr-1" />}
      {notice.msg}
    </div>
  )
}

export default function ExpressionConstraintSettings() {
  const text = useLocaleStore(s => s.text)
  const project = useProjectStore((s) => s.currentProject)
  const projectId = project?.id ?? null
  const projectPath = project?.path ?? null
  const projectLease = project?.sessionLease ?? null
  const projectSession = projectId && projectPath && projectLease
    ? captureProjectSession({ id: projectId, path: projectPath, sessionLease: projectLease })
    : null
  const projectWritingLanguage = resolveWritingLanguage(project?.novelConfig.writingLanguage)
  const [languageSelection, setLanguageSelection] = useState<{
    projectId: string | null
    writingLanguage: WritingLanguage
  }>({ projectId: projectId ?? null, writingLanguage: projectWritingLanguage })
  const editingLanguage = languageSelection.projectId === (projectId ?? null)
    ? languageSelection.writingLanguage
    : projectWritingLanguage
  const scope = `${projectSession?.projectId ?? 'no-project'}:${projectSession?.leaseId ?? 'no-lease'}:${editingLanguage}`
  const noticeScope = `${projectId ?? 'no-project'}:${projectPath ?? 'no-project'}:${editingLanguage}`
  const [edits, setEdits] = useState<ConstraintEdits>({ scope, expanded: null, drafts: new Map(), notice: null })
  if (edits.scope !== scope) setEdits((prev) => ({ scope, expanded: prev.expanded, drafts: new Map(), notice: null }))
  const settledDrafts = useRef<ConstraintDraft[]>([])
  const [newDraft, setNewDraft] = useState<NewDraft | null>(null)
  const [newNotice, setNewNotice] = useState<SaveNotice | null>(null)
  if (newDraft && newDraft.scope !== scope) {
    setNewDraft(null)
    setNewNotice(null)
  }
  const [globalLoadError, setGlobalLoadError] = useState<string | null>(null)
  const [projectLoadError, setProjectLoadError] = useState<{
    projectId: string
    leaseId: string
    message: string
  } | null>(null)

  const [reloads, setReloads] = useState(0)
  const [view, setView] = useState<{
    projectId: string | null
    leaseId: string | null
    writingLanguage: WritingLanguage
    constraints: ReadonlyMap<string, ResolvedPrompt>
  } | null>(null)

  useLayoutEffect(() => {
    const session = projectId && projectPath && projectLease
      ? captureProjectSession({ id: projectId, path: projectPath, sessionLease: projectLease })
      : null
    let disposed = false
    void promptCatalog.list(session ?? undefined, editingLanguage).then((listing) => {
      if (disposed || (session && !isProjectSessionCurrent(session))) return
      flushSync(() => {
        setGlobalLoadError(listing.globalError === undefined
          ? null
          : text('全局提示词加载失败，创作流程已停止使用未确认的配置', 'Global prompts could not be loaded; generation will not use an unverified configuration', '全体のプロンプトを読み込めませんでした。執筆工程では未確認の設定の使用を停止しました。'))
        setProjectLoadError(session && listing.projectError !== undefined
          ? {
              projectId: session.projectId,
              leaseId: session.leaseId,
              message: text('项目提示词加载失败，创作流程已停止使用未确认的配置', 'Project prompts could not be loaded; generation will not use an unverified configuration', 'プロジェクトのプロンプトを読み込めませんでした。執筆工程では未確認の設定の使用を停止しました。'),
            }
          : null)
        setView({
          projectId,
          leaseId: projectLease,
          writingLanguage: editingLanguage,
          constraints: new Map(listing.prompts
            .filter((resolved) => isExpressionConstraintKey(resolved.template.key))
            .map((resolved) => [resolved.template.key, resolved])),
        })
        const settled = settledDrafts.current
        settledDrafts.current = []
        if (settled.length > 0) {
          setEdits((prev) => {
            const kept = [...prev.drafts].filter(([, draft]) => !settled.includes(draft))
            return kept.length === prev.drafts.size ? prev : { ...prev, drafts: new Map(kept) }
          })
        }
      })
    })
    return () => { disposed = true }
  }, [editingLanguage, projectId, projectLease, projectPath, reloads, text])

  const constraints = view?.projectId === projectId && view.leaseId === projectLease && view.writingLanguage === editingLanguage
    ? view.constraints
    : null

  const builtinTemplates = BUILTIN_EXPRESSION_CONSTRAINT_KEYS
    .map((key) => getBuiltinPromptTemplate(key, editingLanguage))
    .filter((template): template is PromptTemplate => !!template)
  const customEntries = constraints
    ? [...constraints.entries()]
        .filter(([key]) => !BUILTIN_EXPRESSION_CONSTRAINT_KEYS.includes(key))
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    : []
  const rows = [
    ...builtinTemplates.map((template) => ({ key: template.key, base: template, builtin: true })),
    ...customEntries.map(([key, resolved]) => ({ key, base: resolved.template, builtin: false })),
  ].map(({ key, base, builtin }) => {
    const resolved = constraints?.get(key)
    const source = resolved?.source
    const effective = draftOf(resolved && resolved.source !== 'builtin' ? resolved.template : base)
    return { key, builtin, source, effective, draft: edits.drafts.get(key) ?? null }
  })

  useUnsavedSettings(
    rows.some(({ draft, effective }) => draft !== null && !sameDraft(draft, effective))
    || (newDraft !== null && Boolean(newDraft.name.trim() || newDraft.description.trim() || newDraft.content.trim())),
  )

  const handleToggle = (key: string) => {
    setEdits((prev) => ({ ...prev, expanded: prev.expanded === key ? null : key, notice: null }))
  }

  const settle = (submitted: ConstraintDraft | null) => {
    if (submitted) settledDrafts.current.push(submitted)
    setReloads((count) => count + 1)
  }

  return (
    <div className="space-y-2">
      {globalLoadError && (
        <div className="px-3 py-2 rounded-lg text-xs bg-red-500/10 text-[var(--danger)] border border-red-500/20">
          <AlertTriangle size={13} className="inline mr-1" />
          {globalLoadError}
        </div>
      )}
      {projectLoadError
        && projectLoadError.projectId === projectSession?.projectId
        && projectLoadError.leaseId === projectSession.leaseId && (
        <div className="px-3 py-2 rounded-lg text-xs bg-red-500/10 text-[var(--danger)] border border-red-500/20">
          <AlertTriangle size={13} className="inline mr-1" />
          {projectLoadError.message}
        </div>
      )}
      <div
        className="flex items-start gap-2 px-3 py-2.5 rounded-lg text-xs mb-4"
        style={{ backgroundColor: 'var(--sunken)', color: 'var(--ink-3)' }}
      >
        <span className="flex-shrink-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>{text('提示', 'Note', 'ヒント')}</span>
        <span>
          {text('集中维护正文中应避开的句式、表达和文风，让 AI 更贴合你的写作习惯。', 'Define the phrasing, expressions, and style patterns that generated prose should avoid.', '生成する本文で避けたい言い回し、表現、文体をまとめて管理します。')}
        </span>
      </div>

      <label className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg border border-[var(--rule)]">
        <span>
          <span className="block text-xs font-medium text-[var(--ink)]">
            {text('编辑的写作语言', 'Writing language to edit', '編集対象の執筆言語')}
          </span>
          <span className="block text-[0.68rem] text-[var(--ink-3)]">
            {text('中英文覆盖独立保存，不会互相串用。', 'Chinese and English overrides are stored independently.', '中国語と英語のカスタム設定は言語ごとに保存し、それぞれの言語にだけ適用します。')}
          </span>
        </span>
        <select
          value={editingLanguage}
          onChange={(event) => {
            const writingLanguage = event.target.value as WritingLanguage
            leaveSettings(() => {
              setNewDraft(null)
              setNewNotice(null)
              setLanguageSelection({ projectId: projectId ?? null, writingLanguage })
            }, undefined, 'switch-language')
          }}
          className={cn("rounded-md px-2.5 py-1.5 text-xs bg-[var(--paper)] text-[var(--ink)] border border-[var(--rule)]", SETTINGS_FIELD)}
          aria-label={text('编辑的写作语言', 'Writing language to edit', '編集対象の執筆言語')}
        >
          <option value="zh-CN">{text('简体中文', 'Chinese (Simplified)', '中国語（簡体字）')}</option>
          <option value="en-US">English</option>
        </select>
      </label>

      {newDraft === null ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setEdits((prev) => ({ ...prev, expanded: null }))
            setNewNotice(null)
            setNewDraft({ scope, key: `expression_constraint_user_${crypto.randomUUID()}`, name: '', description: '', content: '' })
          }}
        >
          {text('新建约束', 'New constraint', '新しい制約')}
        </Button>
      ) : (
        <ConstraintForm
          key={scope}
          draft={newDraft}
          notice={newNotice?.scope === noticeScope ? newNotice : null}
          projectSession={projectSession}
          writingLanguage={editingLanguage}
          onEdit={(change) => setNewDraft((prev) => prev && { ...prev, ...change })}
          setNotice={(notice) => setNewNotice(notice ? { ...notice, scope: noticeScope } : null)}
          onCancel={() => { setNewDraft(null); setNewNotice(null) }}
          onSaved={(submitted) => {
            setNewDraft((prev) => (prev === submitted ? null : prev))
            const notice: SaveNotice = { type: 'success', msg: text('已保存约束', 'Constraint saved', '制約を保存しました。'), scope: noticeScope }
            setNewNotice(notice)
            setTimeout(() => setNewNotice((prev) => (prev === notice ? null : prev)), 3000)
            settle(null)
          }}
        />
      )}
      {newDraft === null && newNotice?.scope === noticeScope && <ConstraintNotice notice={newNotice} />}

      {rows.map(({ key, builtin, source, effective, draft }) => {
        const isExpanded = edits.expanded === key
        const notify = (notice: SaveNotice | null) => {
          setEdits((prev) => (prev.scope === scope && prev.expanded === key ? { ...prev, notice } : prev))
          if (notice) setTimeout(() => setEdits((prev) => (prev.notice === notice ? { ...prev, notice: null } : prev)), 3000)
        }

        return (
          <ConstraintItem
            key={`${scope}:${key}`}
            constraintKey={key}
            builtin={builtin}
            source={source}
            effective={effective}
            draft={draft}
            isExpanded={isExpanded}
            saveResult={isExpanded ? edits.notice : null}
            onEdit={(change) => setEdits((prev) => (prev.scope === scope
              ? { ...prev, drafts: new Map(prev.drafts).set(key, { ...(prev.drafts.get(key) ?? effective), ...change }) }
              : prev))}
            setSaveResult={notify}
            onToggle={() => handleToggle(key)}
            projectSession={projectSession}
            writingLanguage={editingLanguage}
            onSaved={settle}
            onDeleteResult={(ok) => setNewNotice(ok ? null : { type: 'error', msg: text('删除失败', 'Delete failed', '削除できませんでした。'), scope: noticeScope })}
          />
        )
      })}
    </div>
  )
}

function ConstraintForm({
  draft,
  notice,
  projectSession,
  writingLanguage,
  onEdit,
  setNotice,
  onCancel,
  onSaved,
}: {
  draft: NewDraft
  notice: SaveNotice | null
  projectSession: ProjectSessionContext | null
  writingLanguage: WritingLanguage
  onEdit: (change: Partial<NewDraft>) => void
  setNotice: (notice: SaveNotice | null) => void
  onCancel: () => void
  onSaved: (submitted: NewDraft) => void
}) {
  const text = useLocaleStore(s => s.text)
  const [saving, setSaving] = useState(false)

  const handleSave = async (scope: 'global' | 'project') => {
    if (!constraintFieldsValid(draft)) {
      setNotice({ type: 'error', msg: text('请填写约束名称和约束指令', 'Enter a name and the constraint instruction.', '制約名と制約の指示を入力してください。') })
      return
    }
    const operationSession = scope === 'project' ? projectSession : null
    if (scope === 'project' && (!operationSession || !isProjectSessionCurrent(operationSession))) return
    const submitted = draft
    setSaving(true)
    setNotice(null)
    const template = templateOf(draft.key, {
      name: draft.name, description: draft.description, content: draft.content, enabled: true,
    }, writingLanguage)
    const ok = operationSession
      ? await saveProjectCustomPrompt(operationSession, template)
      : await saveCustomPrompt(template)
    if (operationSession && !isProjectSessionCurrent(operationSession)) {
      setSaving(false)
      return
    }
    setSaving(false)
    if (ok) onSaved(submitted)
    else setNotice({ type: 'error', msg: text('保存失败', 'Save failed', '保存できませんでした。') })
  }

  return (
    <div className="rounded-[var(--radius-panel)] px-4 py-3 space-y-3" style={{ border: '1px solid var(--accent)', backgroundColor: 'var(--paper)' }}>
      <p className="text-sm font-medium" style={{ color: 'var(--ink)' }}>{text('新建约束', 'New constraint', '新しい制約')}</p>
      <label className="block">
        <span className="block text-[0.68rem] font-medium mb-1.5 text-[var(--ink-3)]">{text('名称', 'Name', '名前')}</span>
        <input
          aria-label={text('约束名称', 'Constraint name', '制約名')}
          value={draft.name}
          onChange={(event) => onEdit({ name: event.target.value })}
          className={cn('w-full rounded-lg px-3 py-2.5 text-xs', SETTINGS_FIELD)}
        />
      </label>
      <label className="block">
        <span className="block text-[0.68rem] font-medium mb-1.5 text-[var(--ink-3)]">{text('说明（可选）', 'Description (optional)', '説明（任意）')}</span>
        <input
          aria-label={text('说明（可选）', 'Description (optional)', '説明（任意）')}
          value={draft.description}
          onChange={(event) => onEdit({ description: event.target.value })}
          className={cn('w-full rounded-lg px-3 py-2.5 text-xs', SETTINGS_FIELD)}
        />
      </label>
      <label className="block">
        <span className="block text-[0.68rem] font-medium mb-1.5 text-[var(--ink-3)]">{text('约束指令', 'Constraint instruction', '制約の指示')}</span>
        <textarea
          aria-label={text('约束指令', 'Constraint instruction', '制約の指示')}
          value={draft.content}
          onChange={(event) => onEdit({ content: event.target.value })}
          className={cn('w-full rounded-lg px-3 py-2.5 text-xs resize-y', SETTINGS_AREA)}
          style={{ minHeight: '96px', lineHeight: 1.6 }}
          spellCheck={false}
        />
      </label>
      <PromptScopeSaveButtons
        saving={saving}
        projectSession={!!projectSession}
        source={undefined}
        onSaveGlobal={() => void handleSave('global')}
        onSaveProject={() => void handleSave('project')}
      >
        <Button variant="text" size="sm" onClick={onCancel} disabled={saving}>
          {text('取消', 'Cancel', 'キャンセル')}
        </Button>
      </PromptScopeSaveButtons>
      {notice && <ConstraintNotice notice={notice} />}
    </div>
  )
}

function ConstraintItem({
  constraintKey,
  builtin,
  source,
  effective,
  draft,
  isExpanded,
  saveResult,
  onEdit,
  setSaveResult,
  onToggle,
  projectSession,
  writingLanguage,
  onSaved,
  onDeleteResult,
}: {
  constraintKey: string
  builtin: boolean
  source: PromptSource | undefined
  effective: ConstraintDraft
  draft: ConstraintDraft | null
  isExpanded: boolean
  saveResult: SaveNotice | null
  onEdit: (change: Partial<ConstraintDraft>) => void
  setSaveResult: (notice: SaveNotice | null) => void
  onToggle: () => void
  projectSession: ProjectSessionContext | null
  writingLanguage: WritingLanguage
  onSaved: (submitted: ConstraintDraft | null) => void
  onDeleteResult: (ok: boolean) => void
}) {
  const text = useLocaleStore(s => s.text)
  const [saving, setSaving] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const value = draft ?? effective

  const invalidFields = () => setSaveResult({ type: 'error', msg: text('请填写约束名称和约束指令', 'Enter a name and the constraint instruction.', '制約名と制約の指示を入力してください。') })

  const handleSaveGlobal = async () => {
    if (!constraintFieldsValid(value)) {
      invalidFields()
      return
    }
    const submitted = draft
    setSaving(true)
    setSaveResult(null)
    const ok = await saveCustomPrompt(templateOf(constraintKey, value, writingLanguage))
    setSaving(false)
    setSaveResult(ok
      ? { type: 'success', msg: text('已保存到全局配置', 'Saved to global settings', '全体設定に保存しました。') }
      : { type: 'error', msg: text('保存失败', 'Save failed', '保存できませんでした。') })
    if (ok) onSaved(submitted)
  }

  const handleSaveProject = async () => {
    if (!constraintFieldsValid(value)) {
      invalidFields()
      return
    }
    if (!projectSession || !isProjectSessionCurrent(projectSession)) return
    const operationSession = projectSession
    const submitted = draft
    setSaving(true)
    setSaveResult(null)
    const ok = await saveProjectCustomPrompt(operationSession, templateOf(constraintKey, value, writingLanguage))
    if (!isProjectSessionCurrent(operationSession)) {
      setSaving(false)
      return
    }
    setSaving(false)
    setSaveResult(ok
      ? { type: 'success', msg: text('已保存到当前项目', 'Saved to this project', 'このプロジェクトに保存しました。') }
      : { type: 'error', msg: text('保存失败', 'Save failed', '保存できませんでした。') })
    if (ok) onSaved(submitted)
  }

  const handleReset = async () => {
    const operationSession = projectSession
    const submitted = draft
    setSaving(true)
    setSaveResult(null)
    if (operationSession) {
      if (!isProjectSessionCurrent(operationSession)) {
        setSaving(false)
        return
      }
      const projectDeleted = await deleteProjectCustomPrompt(operationSession, constraintKey, writingLanguage)
      if (!isProjectSessionCurrent(operationSession)) {
        setSaving(false)
        return
      }
      if (!projectDeleted) {
        setSaving(false)
        setSaveResult({ type: 'error', msg: text('恢复默认失败', 'Could not restore the default', 'デフォルトに戻せませんでした。') })
        return
      }
    }
    const globalDeleted = await deleteCustomPrompt(constraintKey, writingLanguage)
    if (operationSession && !isProjectSessionCurrent(operationSession)) {
      setSaving(false)
      return
    }
    if (!globalDeleted) {
      setSaving(false)
      setSaveResult({ type: 'error', msg: text('恢复默认失败', 'Could not restore the default', 'デフォルトに戻せませんでした。') })
      if (operationSession) onSaved(null)
      return
    }
    setSaving(false)
    setSaveResult({ type: 'success', msg: text('已恢复为内置默认', 'Restored built-in default', '組み込みのデフォルト設定に戻しました。') })
    onSaved(submitted)
  }

  const handleDelete = async () => {
    const operationSession = projectSession
    setSaving(true)
    setSaveResult(null)
    const projectDeletion = !operationSession
      ? Promise.resolve(true)
      : isProjectSessionCurrent(operationSession)
        ? deleteProjectCustomPrompt(operationSession, constraintKey, writingLanguage)
        : Promise.resolve(false)
    const [projectDeleted, globalDeleted] = await Promise.all([
      projectDeletion,
      deleteCustomPrompt(constraintKey, writingLanguage),
    ])
    if (operationSession && !isProjectSessionCurrent(operationSession)) {
      setSaving(false)
      onDeleteResult(false)
      onSaved(null)
      return
    }
    setSaving(false)
    onDeleteResult(projectDeleted && globalDeleted)
    if (projectDeleted && globalDeleted) {
      setSaveResult({ type: 'success', msg: text('已删除约束', 'Constraint deleted', '制約を削除しました。') })
    }
    onSaved(null)
  }

  return (
    <div
      className="rounded-[var(--radius-panel)] overflow-hidden transition-colors"
      style={{
        border: `1px solid ${isExpanded ? 'var(--accent)' : 'var(--rule)'}`,
        backgroundColor: 'var(--paper)',
      }}
    >
      <button
        className="w-full flex items-center gap-2.5 px-4 py-3 text-left transition-colors hover:bg-[var(--sunken)] outline-none focus:outline-none"
        onClick={onToggle}
      >
        {isExpanded ? (
          <ChevronDown size={14} style={{ color: 'var(--ink-3)', flexShrink: 0 }} />
        ) : (
          <ChevronRight size={14} style={{ color: 'var(--ink-3)', flexShrink: 0 }} />
        )}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium" style={{ color: 'var(--ink)' }}>{value.name}</span>
            <PromptSourceBadge source={source} />
          </div>
          <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--ink-3)' }}>{value.description}</p>
        </div>
      </button>

      {isExpanded && source && (
        <div className="px-4 pb-4 space-y-3" style={{ borderTop: '1px solid var(--rule)' }}>
          <label className="flex items-center gap-2 pt-3">
            <input
              type="checkbox"
              aria-label={text('启用', 'Enabled', '有効')}
              checked={value.enabled}
              onChange={(event) => onEdit({ enabled: event.target.checked })}
            />
            <span className="text-xs" style={{ color: 'var(--ink-2)' }}>{text('启用', 'Enabled', '有効')}</span>
          </label>
          <label className="block">
            <span className="block text-[0.68rem] font-medium mb-1.5 text-[var(--ink-3)]">{text('名称', 'Name', '名前')}</span>
            <input
              aria-label={text('约束名称', 'Constraint name', '制約名')}
              value={value.name}
              onChange={(event) => onEdit({ name: event.target.value })}
              className={cn('w-full rounded-lg px-3 py-2.5 text-xs', SETTINGS_FIELD)}
            />
          </label>
          <label className="block">
            <span className="block text-[0.68rem] font-medium mb-1.5 text-[var(--ink-3)]">{text('说明（可选）', 'Description (optional)', '説明（任意）')}</span>
            <input
              aria-label={text('说明（可选）', 'Description (optional)', '説明（任意）')}
              value={value.description}
              onChange={(event) => onEdit({ description: event.target.value })}
              className={cn('w-full rounded-lg px-3 py-2.5 text-xs', SETTINGS_FIELD)}
            />
          </label>
          <label className="block">
            <span className="block text-[0.68rem] font-medium mb-1.5 text-[var(--ink-3)]">{text('约束指令', 'Constraint instruction', '制約の指示')}</span>
            <textarea
              aria-label={text('约束指令', 'Constraint instruction', '制約の指示')}
              value={value.content}
              onChange={(event) => onEdit({ content: event.target.value })}
              className={cn('w-full rounded-lg px-3 py-2.5 text-xs font-mono resize-y', SETTINGS_AREA)}
              style={{ minHeight: '120px', maxHeight: '400px', lineHeight: 1.6 }}
              spellCheck={false}
            />
          </label>

          <PromptScopeSaveButtons
            saving={saving}
            projectSession={!!projectSession}
            source={source}
            onSaveGlobal={() => void handleSaveGlobal()}
            onSaveProject={() => void handleSaveProject()}
            onReset={builtin ? () => void handleReset() : undefined}
          >
            {!builtin && (
              <Button variant="text" size="sm" onClick={() => setConfirming(true)} disabled={saving}>
                {text('删除约束', 'Delete constraint', '制約を削除')}
              </Button>
            )}
          </PromptScopeSaveButtons>

          {saveResult && <ConstraintNotice notice={saveResult} />}
        </div>
      )}
      {!builtin && (
        <DangerConfirm
          open={confirming}
          onOpenChange={setConfirming}
          title={text('删除自定义约束？', 'Delete this constraint?', 'この制約を削除しますか？')}
          consequence={text('只删除当前写作语言的这条约束，全局和项目记录都会清理。', 'Delete this constraint for the current writing language, clearing both global and project records.', '現在の執筆言語のこの制約だけを削除し、全体設定とプロジェクトの記録を両方整理します。')}
          recoverability={text('删除后无法恢复，其他写作语言的约束不受影响。', 'This cannot be undone. Constraints in other writing languages stay as they are.', '削除すると元に戻せません。他の執筆言語の制約には影響しません。')}
          confirmLabel={text('删除约束', 'Delete constraint', '制約を削除')}
          cancelLabel={text('取消', 'Cancel', 'キャンセル')}
          onConfirm={() => void handleDelete()}
        />
      )}
    </div>
  )
}
