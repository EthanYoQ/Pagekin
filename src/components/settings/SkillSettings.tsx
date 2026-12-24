import { useEffect, useMemo, useState, type DragEvent } from 'react'
import {
  AlertTriangle,
  Copy,
  Download,
  Eye,
  FilePlus2,
  FileText,
  FolderOpen,
  Link2,
  OctagonAlert,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react'
import type { InstallWritingSkillOptions, ProjectSessionContext, SaveCustomWritingSkillRequest } from '../../shared/ipc-channels'
import { projectSessionContextFromProject, sameProjectSessionContext } from '../../shared/project-session-context'
import { resolveWritingLanguage, type WritingLanguage } from '../../shared/writing-language'
import {
  isValidWritingSkillDirectoryName,
  MAX_WRITING_SKILL_BYTES,
  parseWritingSkillId,
  WRITING_SKILL_STAGES,
  writingSkillSupportsLanguage,
  type CustomWritingSkillScope,
  type LocalWritingSkillInspection,
  type LocalWritingSkillSourceKind,
  type RemoteWritingSkillInspection,
  type WritingSkillStage,
} from '../../shared/writing-skills'
import type { LocalizedText } from '../../i18n/core'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { useProjectStore } from '../../stores/project-store'
import { ipc } from '../../services/ipc-client'
import { skillRegistry, type LoadedSkill } from '../../services/agent/skill-registry'
import {
  evaluateWritingSkillBinding,
  loadWritingSkillBindings,
  saveWritingSkillBinding,
  writingSkillCompatibilityReasons,
  type WritingSkillBindingEvaluation,
} from '../../services/agent/writing-skill-bindings'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { NativeSelect } from '../ui/NativeSelect'
import { confirm as confirmAction } from '../ui/Confirm'
import ProjectSettingsLock from './ProjectSettingsLock'
import { useUnsavedSettings } from './unsaved-settings'
import {
  authorError,
  caughtFailure,
  displayedErrorMessage,
  failureText,
  resultFailure,
  titledFallback,
} from '../../i18n/app-errors'
import { note } from '../../shared/failure'
import { SETTINGS_FIELD } from './settings-field'
import { cn } from '../../lib/utils'
import { SkillEditorDialog, SkillScopeSwitch, SkillViewerDialog } from './SkillDialogs'
import {
  buildForkedSkillMarkdown,
  buildNewSkillTemplate,
  formatBytes,
  formatCompatibilityReasons,
  LOCAL_SOURCE_COPY,
  localizedSkillDescription,
  localizedSkillLabel,
  resolvePreferredSkillLanguage,
  skillLabel,
  SOURCE_COPY,
  STAGE_COPY,
  stageCopy,
  type SkillEditorState,
} from './skill-settings-model'
import './skill-settings.css'

type Bindings = Partial<Record<WritingSkillStage, string>>

type StageBindingDiagnosis = { readonly status: 'unbound' } | WritingSkillBindingEvaluation
type BrokenStageBindingDiagnosis = Exclude<StageBindingDiagnosis, { status: 'unbound' | 'valid' }>

type SkillCandidate =
  | { origin: 'github'; inspection: RemoteWritingSkillInspection }
  | { origin: 'local'; inspection: LocalWritingSkillInspection }

function diagnoseStageBinding(
  boundId: string | undefined,
  writingLanguage: WritingLanguage,
  skills: readonly LoadedSkill[],
): StageBindingDiagnosis {
  if (!boundId) return { status: 'unbound' }
  const evaluation = evaluateWritingSkillBinding(boundId, writingLanguage, skills)
  if (evaluation.status !== 'missing') return evaluation
  const parsed = parseWritingSkillId(boundId)
  if (parsed && parsed.source !== 'builtin') {
    const invalidDirectoryMatches = skills.filter(
      candidate => candidate.source === parsed.source
        && !isValidWritingSkillDirectoryName(candidate.directoryName)
        && candidate.metadata.name === parsed.name,
    )
    if (invalidDirectoryMatches.length === 1) {
      const skill = invalidDirectoryMatches[0]
      return {
        status: 'incompatible',
        boundId,
        skill,
        reasons: writingSkillCompatibilityReasons(skill, writingLanguage),
        resolvedViaLegacyFrontmatter: true,
      }
    }
    if (invalidDirectoryMatches.length > 1) {
      return { status: 'ambiguous', boundId, candidates: invalidDirectoryMatches }
    }
  }
  return evaluation
}

function stageSelectValue(diagnosis: StageBindingDiagnosis): string {
  if (diagnosis.status === 'valid') return diagnosis.skill.skillId
  if (diagnosis.status === 'unbound') return ''
  return diagnosis.boundId
}

function brokenBindingLabel(diagnosis: BrokenStageBindingDiagnosis, text: LocalizedText): string {
  const name = diagnosis.status === 'incompatible'
    ? localizedSkillLabel(diagnosis.skill, text)
    : diagnosis.boundId
  return text(`${name}（已失效）`, `${name} (Invalid)`, `${name}（無効）`)
}

function brokenBindingReason(diagnosis: BrokenStageBindingDiagnosis, text: LocalizedText): string {
  if (diagnosis.status === 'missing') {
    return text(
      `未找到已绑定的 Skill「${diagnosis.boundId}」，可能已被删除或卸载。`,
      `Bound skill “${diagnosis.boundId}” was not found. It may have been deleted or uninstalled.`,
      `割り当てられた Skill「${diagnosis.boundId}」が見つかりません。削除またはアンインストールされた可能性があります。`,
    )
  }
  if (diagnosis.status === 'ambiguous') {
    const directories = diagnosis.candidates.map(candidate => candidate.directoryName).join(text('、', ', ', '、'))
    return text(
      `旧绑定「${diagnosis.boundId}」同时匹配到多个目录（${directories}），无法确定使用哪一个。`,
      `Legacy binding “${diagnosis.boundId}” matches multiple folders (${directories}) and cannot be resolved.`,
      `旧割り当て「${diagnosis.boundId}」が複数のフォルダー（${directories}）に一致するため特定できません。`,
    )
  }
  return formatCompatibilityReasons(diagnosis.reasons, text)
}

function hasDroppedFilePayload(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  if (dataTransfer.files && dataTransfer.files.length > 0) return true
  return Array.from(dataTransfer.types ?? []).includes('Files')
}

function CandidateCard({
  candidate,
  busy,
  installScope,
  hasOpenProject,
  onChangeScope,
  onInstall,
}: {
  candidate: SkillCandidate
  busy: boolean
  installScope: CustomWritingSkillScope
  hasOpenProject: boolean
  onChangeScope: (scope: CustomWritingSkillScope) => void
  onInstall: () => void
}) {
  const text = useLocaleStore(state => state.text)
  const { inspection } = candidate
  const local = candidate.origin === 'local' ? candidate.inspection : null
  const sourceLabel = local
    ? text(`${LOCAL_SOURCE_COPY[local.sourceKind][0]} ${local.sourceName}`, `${LOCAL_SOURCE_COPY[local.sourceKind][1]} ${local.sourceName}`, `${LOCAL_SOURCE_COPY[local.sourceKind][2]} ${local.sourceName}`)
    : 'GitHub'
  return (
    <div role="group" aria-label={text('待安装的 Skill', 'Skill to install', 'インストール予定の Skill')} className="rounded-[var(--radius-panel)] border border-[var(--rule)] bg-[var(--paper)] px-4 py-3">
      <div className="flex flex-wrap items-start gap-3">
        {inspection.compatible
          ? <ShieldCheck size={17} aria-hidden className="mt-0.5 shrink-0 text-[var(--ok)]" />
          : <AlertTriangle size={17} aria-hidden className="mt-0.5 shrink-0 text-[var(--warn)]" />}
        <div className="min-w-0 flex-1 basis-56">
          <div className="break-words text-sm font-medium text-[var(--ink)]">{inspection.metadata.name}</div>
          <p className="mt-0.5 break-words text-xs leading-5 text-[var(--ink-3)]">{inspection.metadata.description}</p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--ink-2)]">
            <span>{text('来源', 'Source', '提供元')}: {sourceLabel}</span>
            <span>{text('建议阶段', 'Suggested stage', '推奨工程')}: {stageCopy(text, inspection.suggestedStage)}</span>
            <span>{text('语言', 'Language', '言語')}: {inspection.metadata.language}</span>
            <span>{text('大小', 'Size', 'サイズ')}: {formatBytes(inspection.utf8Bytes)}</span>
          </div>
          {local && local.bundledFiles.length > 0 && (
            <p className="mt-2 break-words text-xs leading-5 text-[var(--ink-2)]">
              {text('并入提示词', 'Merged into the prompt', 'プロンプトに含めるファイル')}: {local.bundledFiles.join(text('、', ', ', '、'))}
            </p>
          )}
          {local && local.unbundledReferences.length > 0 && (
            <p className="mt-1 break-words text-xs leading-5 text-[var(--ink-3)]">
              {text(
                `SKILL.md 引用了这些文件，但它们不会随 Skill 安装，模型看不到：${local.unbundledReferences.join('、')}`,
                `SKILL.md links to these files, but they are not installed with the skill and the model cannot see them: ${local.unbundledReferences.join(', ')}`,
                `${local.unbundledReferences.join('、')}は SKILL.md の参照先ですが、インストールされないためモデルからは見えません。`,
              )}
            </p>
          )}
          {local && local.skippedFiles.length > 0 && (
            <p className="mt-1 break-words text-xs leading-5 text-[var(--ink-3)]">
              {text(
                `不会安装（写作流程只读取提示词，用不到这些文件）：${local.skippedFiles.join('、')}`,
                `Not installed (writing workflows only read the prompt and cannot use these files): ${local.skippedFiles.join(', ')}`,
                `執筆工程ではプロンプトだけを読み取るため、${local.skippedFiles.join('、')}はインストールしません。`,
              )}
            </p>
          )}
          {!inspection.compatible && (
            <p role="alert" className="mt-2 text-xs leading-5 text-[var(--warn)]">
              {formatCompatibilityReasons(inspection.reasons, text)}
              {local?.sourceKind === 'file' && inspection.reasons.includes('relative-reference') && text(
                '。含附带文件请导入文件夹或 .zip。',
                '. If it comes with other files, import a folder or .zip archive.',
                '。付属ファイルがある場合は、フォルダーまたは .zip でインポートしてください。',
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SkillScopeSwitch
            label={text('安装目标作用域', 'Install target scope', 'インストール先の範囲')}
            value={installScope}
            hasOpenProject={hasOpenProject}
            disabled={busy}
            onChange={onChangeScope}
          />
          <Button variant="primary" size="sm" onClick={onInstall} disabled={busy || !inspection.compatible}>
            <Download size={13} aria-hidden />
            {text('确认安装', 'Confirm install', 'インストールを確定')}
          </Button>
        </div>
      </div>
    </div>
  )
}

export default function SkillSettings() {
  const text = useLocaleStore(state => state.text)
  const project = useProjectStore(state => state.currentProject)
  const projectLocked = !project
  const projectSession = useMemo(() => projectSessionContextFromProject(project), [project])
  const writingLanguage = resolveWritingLanguage(project?.novelConfig?.writingLanguage)
  const [skills, setSkills] = useState<LoadedSkill[]>([])
  const [stored, setStored] = useState<{ session: ProjectSessionContext | null; bindings: Bindings }>({ session: null, bindings: {} })
  const bindings = sameProjectSessionContext(stored.session, projectSession) ? stored.bindings : {}
  const setBindings = (session: ProjectSessionContext, next: Bindings | ((previous: Bindings) => Bindings)) => {
    if (!sameProjectSessionContext(session, projectSessionContextFromProject(useProjectStore.getState().currentProject))) return
    setStored(previous => ({
      session,
      bindings: typeof next === 'function' ? next(sameProjectSessionContext(previous.session, session) ? previous.bindings : {}) : next,
    }))
  }
  const [sourceUrl, setSourceUrl] = useState('')
  const [candidate, setCandidate] = useState<SkillCandidate | null>(null)
  const [installScope, setInstallScope] = useState<CustomWritingSkillScope>('user')
  const [dragOver, setDragOver] = useState(false)
  const [viewedSkill, setViewedSkill] = useState<LoadedSkill | null>(null)
  const [editor, setEditor] = useState<SkillEditorState | null>(null)
  const [editorSaving, setEditorSaving] = useState(false)
  const [editorError, setEditorError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const editorDirty = editor !== null && editor.markdown !== editor.initialMarkdown
  useUnsavedSettings(sourceUrl.trim() !== '' || candidate !== null || editorDirty)

  const effectiveInstallScope: CustomWritingSkillScope = projectSession ? installScope : 'user'

  const reload = async (session: ProjectSessionContext | null = projectSession) => {
    try {
      await skillRegistry.loadAll()
    } finally {
      setSkills(skillRegistry.listAll())
    }
    if (session) {
      const loaded = await loadWritingSkillBindings(session)
      setBindings(session, loaded.bindings)
    }
  }

  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        await skillRegistry.loadAll()
        if (disposed) return
        setSkills(skillRegistry.listAll())
        if (projectSession) {
          const loaded = await loadWritingSkillBindings(projectSession)
          if (!disposed) setBindings(projectSession, loaded.bindings)
        }
      } catch (cause) {
        if (!disposed) {
          setSkills(skillRegistry.listAll())
          setError(displayedErrorMessage(currentInterfaceLocale(), cause))
        }
      }
    })()
    return () => { disposed = true }
  }, [projectSession])

  const inspectSource = async () => {
    setBusy(true)
    setError(null)
    setCandidate(null)
    try {
      const result = await ipc.invoke('skills:inspect-github', sourceUrl.trim())
      if (!result.success || !result.inspection) throw authorError(currentInterfaceLocale(), titledFallback(note('Skill 检查失败', 'Skill inspection failed.', 'Skill のチェックに失敗しました。'), resultFailure(result)))
      setCandidate({ origin: 'github', inspection: result.inspection })
    } catch (cause) {
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const pickLocal = async (kind: LocalWritingSkillSourceKind) => {
    setBusy(true)
    setError(null)
    try {
      const result = await ipc.invoke('skills:pick-local', kind)
      if (result.success && result.cancelled) return
      setCandidate(null)
      if (!result.success || !result.inspection) throw authorError(currentInterfaceLocale(), titledFallback(note('Skill 检查失败', 'Skill inspection failed.', 'Skill のチェックに失敗しました。'), resultFailure(result)))
      setCandidate({ origin: 'local', inspection: result.inspection })
    } catch (cause) {
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const inspectDropped = async (file: File) => {
    setBusy(true)
    setError(null)
    try {
      const result = await ipc.inspectDroppedWritingSkill(file)
      if (result.success && result.cancelled) return
      setCandidate(null)
      if (!result.success || !result.inspection) {
        setError(failureText(
          currentInterfaceLocale(),
          titledFallback(note('Skill 检查失败', 'Skill inspection failed.', 'Skill のチェックに失敗しました。'), resultFailure(result)),
        ))
        return
      }
      setCandidate({ origin: 'local', inspection: result.inspection })
    } catch (cause) {
      setCandidate(null)
      setError(failureText(
        currentInterfaceLocale(),
        titledFallback(note('Skill 检查失败', 'Skill inspection failed.', 'Skill のチェックに失敗しました。'), caughtFailure(cause)),
      ))
    } finally {
      setBusy(false)
    }
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDroppedFilePayload(event.dataTransfer)) return
    event.preventDefault()
    if (busy) return
    event.dataTransfer.dropEffect = 'copy'
    if (!dragOver) setDragOver(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOver(false)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDroppedFilePayload(event.dataTransfer)) return
    event.preventDefault()
    setDragOver(false)
    if (busy) return
    const files = Array.from(event.dataTransfer.files ?? [])
    if (files.length === 0) return
    if (files.length > 1) {
      setCandidate(null)
      setError(text(
        '请一次拖入一个文件、压缩包或文件夹。',
        'Drop one file, archive, or folder at a time.',
        '一度にドロップできるのは1つのファイル、ZIP、またはフォルダーです。',
      ))
      return
    }
    void inspectDropped(files[0])
  }

  const installCandidate = async () => {
    if (!candidate?.inspection.compatible) return
    const { inspection } = candidate
    const targetProject = effectiveInstallScope === 'project' ? projectSession : null
    const confirmCopy = targetProject
      ? text(
          `确认把“${inspection.metadata.name}”安装到当前作品（随项目存档携带）？安装时会重新读取并核对内容。`,
          `Install “${inspection.metadata.name}” in the current book (carried with project backups)? Its content will be read again and verified.`,
          `「${inspection.metadata.name}」をこの作品（プロジェクトのバックアップに同梱）にインストールしますか？インストール時に内容を再読み込みして照合します。`,
        )
      : text(
          `确认把“${inspection.metadata.name}”安装到全局写作 Skill 库？安装时会重新读取并核对内容。`,
          `Install “${inspection.metadata.name}” in the global writing skill library? Its content will be read again and verified.`,
          `「${inspection.metadata.name}」を全体の執筆 Skill ライブラリにインストールしますか？インストール時に内容を再読み込みして照合します。`,
        )
    if (!await confirmAction(confirmCopy, { title: text('安装写作 Skill', 'Install writing skill', '執筆 Skill をインストール') })) return
    setBusy(true)
    setError(null)
    try {
      const options: InstallWritingSkillOptions | undefined = targetProject
        ? { scope: 'project', projectPath: targetProject.projectPath, projectSession: targetProject }
        : undefined
      const result = candidate.origin === 'local'
        ? await ipc.installLocalWritingSkill(candidate.inspection.candidateId, options)
        : await ipc.installGitHubWritingSkill(candidate.inspection.sourceUrl, options)
      if (!result.success) throw authorError(currentInterfaceLocale(), titledFallback(note('Skill 安装失败', 'Skill installation failed.', 'Skill をインストールできませんでした。'), resultFailure(result)))
      await reload()
      setCandidate(null)
      if (candidate.origin === 'github') setSourceUrl('')
    } catch (cause) {
      setCandidate(null)
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const updateBinding = async (stage: WritingSkillStage, skillId: string) => {
    if (!projectSession) return
    setBusy(true)
    setError(null)
    try {
      await saveWritingSkillBinding(projectSession, stage, skillId || null, undefined, undefined, writingLanguage)
      setBindings(projectSession, previous => {
        const next = { ...previous }
        if (skillId) next[stage] = skillId
        else delete next[stage]
        return next
      })
    } catch (cause) {
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const clearCurrentProjectBindingsForSkill = async (skill: LoadedSkill, session: ProjectSessionContext) => {
    const { bindings: current } = await loadWritingSkillBindings(session)
    for (const stage of WRITING_SKILL_STAGES) {
      const boundId = current[stage]
      if (!boundId) continue
      const diagnosed = diagnoseStageBinding(boundId, writingLanguage, skills)
      const resolvesToSkill = boundId === skill.skillId
        || ((diagnosed.status === 'valid' || diagnosed.status === 'incompatible') && diagnosed.skill.skillId === skill.skillId)
      if (resolvesToSkill) await saveWritingSkillBinding(session, stage, null)
    }
  }

  const uninstallUserSkill = async (skill: LoadedSkill) => {
    if (skill.source !== 'user') return
    if (!await confirmAction(text(
      `卸载“${skillLabel(skill)}”？当前项目中的绑定也会解除。`,
      `Uninstall “${skillLabel(skill)}”? Its bindings in the current project will also be removed.`,
      `「${skillLabel(skill)}」をアンインストールしますか？このプロジェクトの割り当ても解除されます。`,
    ), { title: text('卸载写作 Skill', 'Uninstall writing skill', '執筆 Skill をアンインストール'), danger: true })) return
    setBusy(true)
    setError(null)
    try {
      if (projectSession) {
        await clearCurrentProjectBindingsForSkill(skill, projectSession)
      }
      const result = await ipc.invoke('skills:uninstall-user', skill.directoryName)
      if (!result.success) throw authorError(currentInterfaceLocale(), titledFallback(note('Skill 卸载失败', 'Skill uninstall failed.', 'Skill をアンインストールできませんでした。'), resultFailure(result)))
      await reload()
    } catch (cause) {
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const removeProjectSkill = async (skill: LoadedSkill) => {
    if (skill.source !== 'project' || !projectSession) return
    if (!await confirmAction(text(
      `从当前作品删除“${skillLabel(skill)}”？当前项目中的绑定也会解除。`,
      `Delete “${skillLabel(skill)}” from the current book? Its bindings in the current project will also be removed.`,
      `この作品から「${skillLabel(skill)}」を削除しますか？このプロジェクトの割り当ても解除されます。`,
    ), { title: text('删除项目写作 Skill', 'Delete project writing skill', 'プロジェクトの執筆 Skill を削除'), danger: true })) return
    setBusy(true)
    setError(null)
    try {
      await clearCurrentProjectBindingsForSkill(skill, projectSession)
      const result = await ipc.uninstallProjectWritingSkill({
        name: skill.directoryName,
        projectPath: projectSession.projectPath,
        projectSession,
      })
      if (!result.success) {
        setError(failureText(
          currentInterfaceLocale(),
          titledFallback(note('Skill 删除失败', 'Skill deletion failed.', 'Skill を削除できませんでした。'), resultFailure(result)),
        ))
        return
      }
      await reload(projectSession)
    } catch (cause) {
      setError(failureText(
        currentInterfaceLocale(),
        titledFallback(note('Skill 删除失败', 'Skill deletion failed.', 'Skill を削除できませんでした。'), caughtFailure(cause)),
      ))
    } finally {
      setBusy(false)
    }
  }

  const openCreateEditor = () => {
    const initialMarkdown = buildNewSkillTemplate(resolvePreferredSkillLanguage(writingLanguage, !projectLocked, currentInterfaceLocale()))
    setViewedSkill(null)
    setEditorError(null)
    setEditor({
      kind: 'create',
      scope: 'user',
      initialMarkdown,
      markdown: initialMarkdown,
      bundledFiles: [],
    })
  }

  const openForkEditor = (skill: LoadedSkill) => {
    const activeLocale = currentInterfaceLocale()
    const preferredLanguage = resolvePreferredSkillLanguage(writingLanguage, !projectLocked, activeLocale)
    const initialMarkdown = buildForkedSkillMarkdown(skill, skills, activeLocale, preferredLanguage, text)
    const defaultScope: CustomWritingSkillScope = skill.source === 'project' && projectSession ? 'project' : 'user'
    setViewedSkill(null)
    setEditorError(null)
    setEditor({
      kind: 'fork',
      sourceSkillId: skill.skillId,
      scope: defaultScope,
      initialMarkdown,
      markdown: initialMarkdown,
      bundledFiles: [...skill.bundledFiles],
    })
  }

  const openEditInPlaceEditor = (skill: LoadedSkill) => {
    if (skill.source === 'builtin' || !isValidWritingSkillDirectoryName(skill.directoryName)) return
    setViewedSkill(null)
    setEditorError(null)
    setEditor({
      kind: 'edit',
      skill,
      scope: skill.source,
      initialMarkdown: skill.rawMarkdown,
      markdown: skill.rawMarkdown,
      bundledFiles: [...skill.bundledFiles],
    })
  }

  const requestCloseEditor = async () => {
    if (!editor || editorSaving) return
    if (editor.markdown !== editor.initialMarkdown) {
      const discard = await confirmAction(
        text(
          '放弃当前未保存的 Skill 编辑内容？丢弃后无法恢复。',
          'Discard your unsaved skill edits? This cannot be undone.',
          '未保存の Skill 編集内容を破棄しますか？元に戻せません。',
        ),
        {
          title: text('放弃未保存的修改', 'Discard unsaved edits', '未保存の変更を破棄'),
          confirmText: text('放弃修改', 'Discard', '破棄する'),
          cancelText: text('继续编辑', 'Keep editing', '編集を続ける'),
          danger: true,
        },
      )
      if (!discard) return
    }
    setEditor(null)
    setEditorError(null)
  }

  const saveEditor = async () => {
    if (!editor || editorSaving) return
    const targetScope: CustomWritingSkillScope = editor.kind === 'edit'
      ? editor.scope
      : (projectSession ? editor.scope : 'user')

    if (targetScope === 'project' && !projectSession) {
      setEditorError(failureText(
        currentInterfaceLocale(),
        { note: note('请先打开作品再保存到当前作品。', 'Open a book before saving to it.', '先に作品を開いてから保存してください。') },
      ))
      return
    }

    const scopeTarget = targetScope === 'project' && projectSession
      ? { scope: 'project' as const, projectPath: projectSession.projectPath, projectSession }
      : { scope: 'user' as const }

    const request: SaveCustomWritingSkillRequest = editor.kind === 'edit'
      ? {
          ...scopeTarget,
          overwrite: true,
          directoryName: editor.skill.directoryName,
          markdown: editor.markdown,
          bundledFiles: [...editor.bundledFiles],
        }
      : {
          ...scopeTarget,
          overwrite: false,
          deduplicateDirectoryName: true,
          markdown: editor.markdown,
          ...(editor.bundledFiles.length > 0 ? { bundledFiles: [...editor.bundledFiles] } : {}),
        }

    setEditorSaving(true)
    setEditorError(null)
    try {
      const result = await ipc.saveCustomWritingSkill(request)
      if (!result.success) {
        setEditorError(failureText(
          currentInterfaceLocale(),
          titledFallback(note('Skill 保存失败', 'Skill save failed.', 'Skill を保存できませんでした。'), resultFailure(result)),
        ))
        return
      }
      await reload(projectSession)
      setEditor(null)
    } catch (cause) {
      setEditorError(failureText(
        currentInterfaceLocale(),
        titledFallback(note('Skill 保存失败', 'Skill save failed.', 'Skill を保存できませんでした。'), caughtFailure(cause)),
      ))
    } finally {
      setEditorSaving(false)
    }
  }

  const selectableSkills = skills.filter(
    skill => skill.writingSkill.compatible && writingSkillSupportsLanguage(skill.writingSkill.metadata.language, writingLanguage),
  )
  const stageDiagnoses = Object.fromEntries(
    WRITING_SKILL_STAGES.map(stage => [stage, diagnoseStageBinding(bindings[stage], writingLanguage, skills)]),
  ) as Record<WritingSkillStage, StageBindingDiagnosis>

  return (
    <div className="flex flex-col gap-5">
      <section className="space-y-3" aria-labelledby="writing-skill-source-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <h3 id="writing-skill-source-title" className="text-sm font-semibold text-[var(--ink)]">
              {text('导入与创建写作 Skill', 'Import or create a writing skill', '執筆 Skill のインポートと作成')}
            </h3>
            <p className="mt-1 text-xs leading-5 text-[var(--ink-3)]">
              {text(
                '支持拖入或选择 .md、.markdown、.txt、.zip 与文件夹（支持中文名称与附带参考文本）。只并入纯文本指导，脚本、hook、子代理和工具调用不会安装。',
                'Drop or choose a .md, .markdown, .txt, .zip archive, or folder (Unicode names and referenced text included). Scripts, hooks, subagents, and tool calls are never installed.',
                '.md、.markdown、.txt、.zip、またはフォルダーをドロップ・選択できます。プロンプトテキストと参照テキストのみを取り込み、スクリプト、hook、サブエージェント、ツール呼び出しはインストールしません。',
              )}
            </p>
          </div>
          <Button variant="secondary" size="sm" onClick={openCreateEditor} disabled={busy}>
            <FilePlus2 size={13} aria-hidden />
            {text('新建 Skill…', 'New skill…', 'Skill を新規作成…')}
          </Button>
        </div>

        <div className="overflow-hidden rounded-[var(--radius-panel)] border border-[var(--rule)] bg-[var(--paper)]">
          <div className="p-3">
            <div
              data-testid="skill-dropzone"
              data-drag-over={dragOver ? 'true' : undefined}
              data-disabled={busy ? 'true' : undefined}
              onDragEnter={handleDragOver}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={event => {
                if (busy || (event.target as HTMLElement).closest('button')) return
                void pickLocal('file')
              }}
              className="skill-dropzone flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
            >
              <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
                <Upload size={18} aria-hidden className="mt-0.5 shrink-0 text-[var(--ink-2)]" />
                <div className="min-w-0">
                  <div className="text-sm font-medium text-[var(--ink)]">
                    {dragOver
                      ? text('松开以只读检查该 Skill', 'Release to inspect this skill', 'ドロップしてこの Skill を確認')
                      : text('拖拽文件、.zip 或文件夹到这里，或点击选择', 'Drop a file, .zip, or folder here, or click to choose', 'ファイル、.zip、またはフォルダーをここにドロップするか選択')}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--ink-3)]">
                    {text(
                      `支持 SKILL.md、单文件 .md/.txt、.zip 压缩包或文件夹，合并后不超过 ${MAX_WRITING_SKILL_BYTES / 1024} KiB`,
                      `Supports SKILL.md, standalone .md/.txt, .zip archives, or folders up to ${MAX_WRITING_SKILL_BYTES / 1024} KiB merged`,
                      `SKILL.md、単体 .md/.txt、.zip、またはフォルダーに対応（結合後の上限：${MAX_WRITING_SKILL_BYTES / 1024} KiB）`,
                    )}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" size="sm" onClick={() => pickLocal('file')} disabled={busy}>
                  <FileText size={13} aria-hidden />
                  {text('选择文件/压缩包', 'Choose file / ZIP', 'ファイル／ZIPを選択')}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => pickLocal('folder')} disabled={busy}>
                  <FolderOpen size={13} aria-hidden />
                  {text('选择文件夹', 'Choose folder', 'フォルダーを選択')}
                </Button>
              </div>
            </div>
          </div>

          <div className="space-y-2 border-t border-[var(--rule)] px-4 py-3">
            <div className="flex items-center gap-2 text-xs font-medium text-[var(--ink-2)]">
              <Link2 size={13} aria-hidden />
              {text('从 GitHub 导入（支持仓库、目录或任意 .md/.txt 链接）', 'Import from GitHub (repository, folder, or any .md/.txt link)', 'GitHub からインポート（リポジトリ、フォルダー、任意の .md/.txt リンク）')}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1 basis-48">
                <Input
                  value={sourceUrl}
                  onChange={event => setSourceUrl(event.target.value)}
                  placeholder="https://github.com/owner/repository/blob/main/SKILL.md"
                  aria-label={text('GitHub Skill 地址', 'GitHub skill URL', 'GitHub の Skill のURL')}
                  className={cn('w-full', SETTINGS_FIELD)}
                />
              </div>
              <Button variant="secondary" size="sm" onClick={inspectSource} disabled={busy || !sourceUrl.trim()}>
                <RefreshCw size={13} aria-hidden className={busy ? 'animate-spin' : ''} />
                {text('只读检查', 'Inspect', '読み取り専用で確認')}
              </Button>
            </div>
          </div>
        </div>
        {candidate && (
          <CandidateCard
            candidate={candidate}
            busy={busy}
            installScope={effectiveInstallScope}
            hasOpenProject={projectSession !== null}
            onChangeScope={setInstallScope}
            onInstall={installCandidate}
          />
        )}
        {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
      </section>

      <ProjectSettingsLock>
        <section className="space-y-3" aria-labelledby="writing-skill-bindings-title">
          <div>
            <h3 id="writing-skill-bindings-title" className="text-sm font-semibold text-[var(--ink)]">
              {text('当前项目阶段绑定', 'Current project stage bindings', 'このプロジェクトの工程別割り当て')}
            </h3>
            <p className="mt-1 text-xs text-[var(--ink-3)]">
              {projectSession
                ? text('每个阶段最多启用一个 Skill；工作流启动时会冻结当次内容。', 'Each stage uses at most one skill; its content is frozen when the workflow starts.', '各工程に割り当てられる Skill は1つまでです。実行開始時の内容をその回の実行が終わるまで使います。')
                : text('请先打开项目再绑定 Skill。', 'Open a project to bind skills.', 'プロジェクトを開いてから Skill を割り当ててください。')}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {WRITING_SKILL_STAGES.map(stage => {
              const diagnosis = stageDiagnoses[stage]
              const broken = diagnosis.status !== 'unbound' && diagnosis.status !== 'valid'
              const selectValue = stageSelectValue(diagnosis)
              return (
                <div key={stage} className="space-y-1.5">
                  <label className="block space-y-1 text-xs text-[var(--ink-2)]">
                    <span>{stageCopy(text, stage)}</span>
                    <NativeSelect
                      className={cn(SETTINGS_FIELD, broken && 'border-[var(--danger-line)] text-[var(--danger)]')}
                      value={selectValue}
                      onChange={event => updateBinding(stage, event.target.value)}
                      disabled={busy || !projectSession}
                      aria-invalid={broken || undefined}
                      aria-label={text(`${STAGE_COPY[stage][0]} Skill`, `${STAGE_COPY[stage][1]} skill`, `${STAGE_COPY[stage][2]} Skill`)}
                    >
                      <option value="">{text('不启用', 'Disabled', '使用しない')}</option>
                      {broken && (
                        <option value={diagnosis.boundId} disabled>
                          {brokenBindingLabel(diagnosis, text)}
                        </option>
                      )}
                      {selectableSkills.map(skill => (
                        <option key={skill.skillId} value={skill.skillId}>{localizedSkillLabel(skill, text)}</option>
                      ))}
                    </NativeSelect>
                  </label>
                  {broken && (
                    <div
                      role="alert"
                      aria-label={text(`${STAGE_COPY[stage][0]}失效绑定`, `${STAGE_COPY[stage][1]} invalid binding`, `${STAGE_COPY[stage][2]}の無効な割り当て`)}
                      className="rounded-[var(--radius-lg)] border border-[var(--danger-line)] bg-[var(--danger-soft)] px-3 py-2.5 text-xs"
                    >
                      <div className="flex items-start gap-2">
                        <OctagonAlert size={15} aria-hidden className="mt-0.5 shrink-0 text-[var(--danger)]" />
                        <div className="min-w-0 flex-1 space-y-1">
                          <p className="font-medium text-[var(--danger)]">
                            {text('当前绑定已失效，生成将无法开始', 'This binding is invalid and blocks generation', 'この割り当ては無効なため生成を開始できません')}
                          </p>
                          <p className="break-words leading-5 text-[var(--ink)]">
                            {brokenBindingReason(diagnosis, text)}
                          </p>
                        </div>
                      </div>
                      <div className="mt-2 flex justify-end">
                        <Button variant="danger" size="sm" onClick={() => updateBinding(stage, '')} disabled={busy}>
                          <Trash2 size={13} aria-hidden />
                          {text('清除失效绑定', 'Clear invalid binding', '無効な割り当てを解除')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </section>

        <section className="space-y-2" aria-labelledby="writing-skill-library-title">
          <h3 id="writing-skill-library-title" className="text-sm font-semibold text-[var(--ink)]">
            {text('Skill 库', 'Skill library', 'Skill ライブラリ')}
          </h3>
          {skills.length === 0 ? (
            <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--rule)] py-8 text-center text-xs text-[var(--ink-3)]">
              {text('暂无可用 Skill', 'No skills available', '利用できる Skill はありません。')}
            </div>
          ) : skills.map(skill => {
            const activeStages = WRITING_SKILL_STAGES.filter(stage => {
              const diagnosis = stageDiagnoses[stage]
              return diagnosis.status === 'valid' && diagnosis.skill.skillId === skill.skillId
            })
            const compatibilityReasons = writingSkillCompatibilityReasons(
              skill,
              projectLocked ? undefined : writingLanguage,
            )
            const effectiveCompatible = skill.writingSkill.compatible && compatibilityReasons.length === 0
            const damaged = compatibilityReasons.includes('bundle-damaged')
            let statusLabel = text('不兼容', 'Incompatible', '非対応')
            if (effectiveCompatible) statusLabel = text('兼容', 'Compatible', '対応')
            else if (damaged) statusLabel = text('已损坏', 'Damaged', '破損')
            const displayLabel = localizedSkillLabel(skill, text)
            const rawLabel = skillLabel(skill)
            const canEditInPlace = skill.source !== 'builtin' && isValidWritingSkillDirectoryName(skill.directoryName)

            return (
              <div key={skill.skillId} className="flex flex-wrap items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--rule)] bg-[var(--paper)] px-4 py-3">
                <div className="min-w-0 flex-1 basis-60">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-[var(--ink)]">{displayLabel}</span>
                    <span className="rounded-full bg-[var(--sunken)] px-2 py-0.5 text-[0.68rem] text-[var(--ink-3)]">
                      {text(SOURCE_COPY[skill.source][0], SOURCE_COPY[skill.source][1], SOURCE_COPY[skill.source][2])}
                    </span>
                    <span className={`text-[0.68rem] ${effectiveCompatible ? 'text-[var(--ok)]' : 'text-[var(--warn)]'}`}>
                      {statusLabel}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-5 text-[var(--ink-3)]">{localizedSkillDescription(skill, text)}</p>
                  {!effectiveCompatible && compatibilityReasons.length > 0 && (
                    <p className="mt-1 text-xs leading-5 text-[var(--warn)]">
                      {formatCompatibilityReasons(compatibilityReasons, text)}
                    </p>
                  )}
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[0.7rem] text-[var(--ink-2)]">
                    <span>{text('版本', 'Version', 'バージョン')}: {skill.metadata.version ?? '—'}</span>
                    <span>{text('语言', 'Language', '言語')}: {skill.writingSkill.metadata.language}</span>
                    <span>{text('大小', 'Size', 'サイズ')}: {formatBytes(skill.writingSkill.utf8Bytes)}</span>
                    <span>{text('启用阶段', 'Enabled stage', '使用する工程')}: {activeStages.length ? activeStages.map(stage => stageCopy(text, stage)).join(text('、', ', ', '、')) : text('未启用', 'None', '未使用')}</span>
                  </div>
                </div>
                <Button
                  variant="text"
                  size="sm"
                  onClick={() => setViewedSkill(skill)}
                  disabled={busy}
                  aria-label={text(`查看 ${displayLabel}`, `View ${displayLabel}`, `${displayLabel}を表示`)}
                >
                  <Eye size={13} aria-hidden />
                  {text('查看', 'View', '表示')}
                </Button>
                <Button
                  variant="text"
                  size="sm"
                  onClick={() => openForkEditor(skill)}
                  disabled={busy}
                  aria-label={text(`复制并编辑 ${displayLabel}…`, `Copy & edit ${displayLabel}…`, `${displayLabel}を複製して編集…`)}
                >
                  <Copy size={13} aria-hidden />
                  {text('复制并编辑…', 'Copy & edit…', '複製して編集…')}
                </Button>
                {canEditInPlace && (
                  <Button
                    variant="text"
                    size="sm"
                    onClick={() => openEditInPlaceEditor(skill)}
                    disabled={busy}
                    aria-label={text(`编辑 ${rawLabel}`, `Edit ${rawLabel}`, `${rawLabel}を編集`)}
                  >
                    <Pencil size={13} aria-hidden />
                    {text('编辑…', 'Edit…', '編集…')}
                  </Button>
                )}
                {skill.source === 'user' && (
                  <Button
                    variant="icon"
                    size="sm"
                    onClick={() => uninstallUserSkill(skill)}
                    disabled={busy}
                    aria-label={text(`卸载 ${rawLabel}`, `Uninstall ${rawLabel}`, `${rawLabel}をアンインストール`)}
                  >
                    <Trash2 size={14} />
                  </Button>
                )}
                {skill.source === 'project' && (
                  <Button
                    variant="icon"
                    size="sm"
                    onClick={() => removeProjectSkill(skill)}
                    disabled={busy || !projectSession}
                    aria-label={text(`删除 ${rawLabel}`, `Delete ${rawLabel}`, `${rawLabel}を削除`)}
                  >
                    <Trash2 size={14} />
                  </Button>
                )}
              </div>
            )
          })}
        </section>
      </ProjectSettingsLock>

      <SkillViewerDialog
        skill={viewedSkill}
        preferredLanguage={resolvePreferredSkillLanguage(writingLanguage, !projectLocked, currentInterfaceLocale())}
        onClose={() => setViewedSkill(null)}
        onFork={openForkEditor}
        onEdit={openEditInPlaceEditor}
      />

      <SkillEditorDialog
        editor={editor}
        hasOpenProject={projectSession !== null}
        saving={editorSaving}
        errorMessage={editorError}
        onChangeMarkdown={markdown => setEditor(previous => previous ? { ...previous, markdown } : null)}
        onChangeScope={scope => setEditor(previous => previous && previous.kind !== 'edit' ? { ...previous, scope } : previous)}
        onRequestClose={() => void requestCloseEditor()}
        onSave={() => void saveEditor()}
      />
    </div>
  )
}
