import { useEffect, useMemo, useRef, useState } from 'react'
import type { InstallWritingSkillOptions, ProjectSessionContext } from '../../shared/ipc-channels'
import { projectSessionContextFromProject, sameProjectSessionContext } from '../../shared/project-session-context'
import { resolveWritingLanguage } from '../../shared/writing-language'
import {
  WRITING_SKILL_STAGES,
  writingSkillSupportsLanguage,
  type CustomWritingSkillScope,
  type LocalWritingSkillInspection,
  type WritingSkillStage,
} from '../../shared/writing-skills'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { useProjectStore } from '../../stores/project-store'
import { ipc } from '../../services/ipc-client'
import { skillRegistry, type LoadedSkill } from '../../services/agent/skill-registry'
import {
  clearWritingSkillStageBindings,
  diagnoseStageBinding,
  loadWritingSkillBindings,
  migrateLegacyStageBindings,
  saveWritingSkillBinding,
  type StageBindingDiagnosis,
} from '../../services/agent/writing-skill-bindings'
import { confirm as confirmAction } from '../ui/Confirm'
import { useUnsavedSettings } from './unsaved-settings'
import {
  authorError,
  displayedErrorMessage,
  failureText,
  reasonOf,
  resultFailure,
  titledFailure,
  titledFallback,
} from '../../i18n/app-errors'
import { note, type Failure } from '../../shared/failure'
import { SkillEditorDialog, SkillViewerDialog } from './SkillDialogs'
import { SkillImportSection } from './SkillImportSection'
import { SkillLibrarySections } from './SkillLibrarySections'
import {
  buildForkedSkillMarkdown,
  buildNewSkillTemplate,
  buildSaveCustomSkillRequest,
  collectLegacyBoundStages,
  collectSkillBoundStages,
  evaluateEditorDraft,
  installSkillConfirmCopy,
  isEditableCustomSkill,
  isStaleCleanProjectEditor,
  isStaleProjectViewer,
  languageMismatchBoundSaveConfirmCopy,
  removeSkillConfirmCopy,
  resolveEditorSaveTarget,
  resolvePreferredSkillLanguage,
  type SkillCandidate,
  type SkillEditorState,
} from './skill-settings-model'
import './skill-settings.css'

type Bindings = Partial<Record<WritingSkillStage, string>>
const EMPTY_STAGE_BINDINGS: Bindings = {}

interface LocalInspectResult {
  success: boolean
  cancelled?: boolean
  inspection?: LocalWritingSkillInspection
  failure?: Failure
  error?: string
  errorCode?: string
}

const BOOK_CHANGED_CANCEL_NOTE = note(
  '当前作品已切换，未执行该操作。',
  'The open book changed, so the action was cancelled.',
  '開いている作品が切り替わったため操作を中止しました。',
)
const INSPECT_FAILED_NOTE = note('Skill 检查失败', 'Skill inspection failed.', 'Skill のチェックに失敗しました。')

function liveProjectSession(): ProjectSessionContext | null {
  return projectSessionContextFromProject(useProjectStore.getState().currentProject)
}

export default function SkillSettings() {
  const text = useLocaleStore(state => state.text)
  const interfaceLocale = useLocaleStore(state => state.interfaceLocale)
  const project = useProjectStore(state => state.currentProject)
  const projectLocked = !project
  const projectSession = useMemo(() => projectSessionContextFromProject(project), [project])
  const writingLanguage = resolveWritingLanguage(project?.novelConfig?.writingLanguage)
  const [skills, setSkills] = useState<LoadedSkill[]>([])
  const [stored, setStored] = useState<{ session: ProjectSessionContext | null; bindings: Bindings }>({ session: null, bindings: EMPTY_STAGE_BINDINGS })
  const bindings = sameProjectSessionContext(stored.session, projectSession) ? stored.bindings : EMPTY_STAGE_BINDINGS
  const setBindings = (session: ProjectSessionContext, next: Bindings | ((previous: Bindings) => Bindings)) => {
    if (!sameProjectSessionContext(session, liveProjectSession())) return
    setStored(previous => ({
      session,
      bindings: typeof next === 'function' ? next(sameProjectSessionContext(previous.session, session) ? previous.bindings : {}) : next,
    }))
  }
  const [sourceUrl, setSourceUrl] = useState('')
  const [candidate, setCandidate] = useState<SkillCandidate | null>(null)
  const [installScope, setInstallScope] = useState<CustomWritingSkillScope>('user')
  const [viewedSkill, setViewedSkill] = useState<LoadedSkill | null>(null)
  const [editor, setEditor] = useState<SkillEditorState | null>(null)
  const [editorSaving, setEditorSaving] = useState(false)
  const [editorError, setEditorError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirmingSaveRef = useRef(false)

  const activeViewedSkill = isStaleProjectViewer(viewedSkill, projectSession) ? null : viewedSkill
  const activeEditor = isStaleCleanProjectEditor(editor, projectSession) ? null : editor
  const activeEditorError = activeEditor ? editorError : null
  const editorDirty = activeEditor !== null && activeEditor.markdown !== activeEditor.initialMarkdown
  useUnsavedSettings(sourceUrl.trim() !== '' || candidate !== null || editorDirty)

  useEffect(() => useProjectStore.subscribe((state, previousState) => {
    const nextSession = projectSessionContextFromProject(state.currentProject)
    const previousSession = projectSessionContextFromProject(previousState.currentProject)
    if (sameProjectSessionContext(previousSession, nextSession)) return
    setViewedSkill(current => (isStaleProjectViewer(current, nextSession) ? null : current))
    setEditor((current) => {
      if (!isStaleCleanProjectEditor(current, nextSession)) return current
      setEditorError(null)
      return null
    })
  }), [])

  const effectiveInstallScope: CustomWritingSkillScope = projectSession ? installScope : 'user'
  const visibleSkills = useMemo(
    () => skills.filter(skill => skill.source !== 'project' || sameProjectSessionContext(skill.projectSession, projectSession)),
    [skills, projectSession],
  )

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
      if (!result.success || !result.inspection) {
        throw authorError(currentInterfaceLocale(), titledFallback(INSPECT_FAILED_NOTE, resultFailure(result)))
      }
      setCandidate({ origin: 'github', inspection: result.inspection })
    } catch (cause) {
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const runLocalInspection = async (load: () => Promise<LocalInspectResult>) => {
    setBusy(true)
    setError(null)
    try {
      const result = await load()
      if (result.success && result.cancelled) return
      setCandidate(null)
      if (!result.success || !result.inspection) {
        throw authorError(currentInterfaceLocale(), titledFallback(INSPECT_FAILED_NOTE, resultFailure(result)))
      }
      setCandidate({ origin: 'local', inspection: result.inspection })
    } catch (cause) {
      setCandidate(null)
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const handleDroppedFiles = (files: readonly File[]) => {
    if (files.length > 1) {
      setCandidate(null)
      setError(text(
        '请一次拖入一个文件、压缩包或文件夹。',
        'Drop one file, archive, or folder at a time.',
        '一度にドロップできるのは1つのファイル、ZIP、またはフォルダーです。',
      ))
      return
    }
    void runLocalInspection(() => ipc.inspectDroppedWritingSkill(files[0]))
  }

  const installCandidate = async () => {
    if (!candidate?.inspection.compatible) return
    const targetProject = effectiveInstallScope === 'project' ? projectSession : null
    const copy = installSkillConfirmCopy(candidate.inspection.metadata.name, targetProject !== null, text)
    if (!await confirmAction(copy.message, { title: copy.title })) return
    if (targetProject && !sameProjectSessionContext(targetProject, liveProjectSession())) {
      setError(failureText(currentInterfaceLocale(), {
        note: note('当前作品已切换，未安装该 Skill。', 'The open book changed, so the skill was not installed.', '開いている作品が切り替わったためインストールしませんでした。'),
      }))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const options: InstallWritingSkillOptions | undefined = targetProject
        ? { scope: 'project', projectPath: targetProject.projectPath, projectSession: targetProject }
        : undefined
      const result = candidate.origin === 'local'
        ? await ipc.installLocalWritingSkill(candidate.inspection.candidateId, options)
        : await ipc.installGitHubWritingSkill(candidate.inspection.sourceUrl, options)
      if (!result.success) {
        throw authorError(
          currentInterfaceLocale(),
          titledFallback(note('Skill 安装失败', 'Skill installation failed.', 'Skill をインストールできませんでした。'), resultFailure(result)),
        )
      }
      const installedFromGithub = candidate.origin === 'github'
      setCandidate(null)
      if (installedFromGithub) setSourceUrl('')
      try {
        await reload(liveProjectSession())
      } catch (refreshCause) {
        setError(failureText(
          currentInterfaceLocale(),
          titledFailure(
            note('Skill 已安装，但刷新列表失败', 'Skill installed, but refreshing the list failed.', 'Skill はインストールされましたが一覧の更新に失敗しました。'),
            reasonOf(refreshCause),
          ),
        ))
      }
    } catch (cause) {
      setCandidate(null)
      setError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      setBusy(false)
    }
  }

  const updateBinding = async (stage: WritingSkillStage, skillId: string) => {
    if (!projectSession || busy) return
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

  const clearCurrentProjectBindingsForSkill = async (
    skill: LoadedSkill,
    session: ProjectSessionContext,
    isProjectSkill: boolean,
  ): Promise<Failure | null> => {
    try {
      const nextBindings = await clearWritingSkillStageBindings(session, skill, writingLanguage, visibleSkills)
      setBindings(session, nextBindings)
      return null
    } catch (cause) {
      const outerTitle = isProjectSkill
        ? note('Skill 已删除，但清理阶段绑定失败', 'Skill deleted, but clearing stage bindings failed.', 'Skill は削除されましたが工程割り当ての解除に失敗しました。')
        : note('Skill 已卸载，但清理阶段绑定失败', 'Skill uninstalled, but clearing stage bindings failed.', 'Skill はアンインストールされましたが工程割り当ての解除に失敗しました。')
      return titledFailure(outerTitle, reasonOf(cause))
    }
  }

  const removeCustomSkill = async (skill: LoadedSkill) => {
    if (busy || skill.source === 'builtin') return
    const isProjectSkill = skill.source === 'project'
    const targetProject = isProjectSkill ? skill.projectSession ?? null : projectSession
    if (isProjectSkill && (!targetProject || !sameProjectSessionContext(targetProject, liveProjectSession()))) {
      setError(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }
    const copy = removeSkillConfirmCopy(skill, isProjectSkill, text)
    if (!await confirmAction(copy.message, { title: copy.title, danger: true })) return
    const activeSession = liveProjectSession()
    if (isProjectSkill && (!targetProject || !sameProjectSessionContext(targetProject, activeSession))) {
      setError(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }

    setBusy(true)
    setError(null)
    const unbindSession = isProjectSkill ? targetProject : activeSession
    try {
      try {
        const result = isProjectSkill && targetProject
          ? await ipc.uninstallProjectWritingSkill({ name: skill.directoryName, projectPath: targetProject.projectPath, projectSession: targetProject })
          : await ipc.invoke('skills:uninstall-user', skill.directoryName)
        if (!result.success) {
          const fallbackTitle = isProjectSkill
            ? note('Skill 删除失败', 'Skill deletion failed.', 'Skill を削除できませんでした。')
            : note('Skill 卸载失败', 'Skill uninstall failed.', 'Skill をアンインストールできませんでした。')
          throw authorError(currentInterfaceLocale(), titledFallback(fallbackTitle, resultFailure(result)))
        }
      } catch (cause) {
        setError(displayedErrorMessage(currentInterfaceLocale(), cause))
        return
      }

      const unbindWarning = unbindSession ? await clearCurrentProjectBindingsForSkill(skill, unbindSession, isProjectSkill) : null
      try {
        await reload(liveProjectSession())
        if (unbindWarning) setError(failureText(currentInterfaceLocale(), unbindWarning))
      } catch (refreshCause) {
        const refreshFailedTitle = isProjectSkill
          ? note('Skill 已删除，但刷新列表失败', 'Skill deleted, but refreshing the list failed.', 'Skill は削除されましたが一覧の更新に失敗しました。')
          : note('Skill 已卸载，但刷新列表失败', 'Skill uninstalled, but refreshing the list failed.', 'Skill はアンインストールされましたが一覧の更新に失敗しました。')
        setError(failureText(currentInterfaceLocale(), unbindWarning ?? titledFailure(refreshFailedTitle, reasonOf(refreshCause))))
      }
    } finally {
      setBusy(false)
    }
  }

  const preferredSkillLanguage = resolvePreferredSkillLanguage(writingLanguage, !projectLocked, interfaceLocale)

  const openCreateEditor = () => {
    if (busy) return
    const initialMarkdown = buildNewSkillTemplate(resolvePreferredSkillLanguage(writingLanguage, !projectLocked, currentInterfaceLocale()))
    setViewedSkill(null)
    setEditorError(null)
    setEditor({ kind: 'create', scope: 'user', targetProjectSession: projectSession, initialMarkdown, markdown: initialMarkdown, bundledFiles: [] })
  }

  const openForkEditor = (skill: LoadedSkill) => {
    if (busy) return
    if (skill.source === 'project' && !sameProjectSessionContext(skill.projectSession, liveProjectSession())) {
      setError(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }
    const localeNow = currentInterfaceLocale()
    const preferredNow = resolvePreferredSkillLanguage(writingLanguage, !projectLocked, localeNow)
    const initialMarkdown = buildForkedSkillMarkdown(skill, visibleSkills, localeNow, preferredNow, text)
    setViewedSkill(null)
    setEditorError(null)
    setEditor({
      kind: 'fork',
      sourceSkillId: skill.skillId,
      scope: skill.source === 'project' && projectSession ? 'project' : 'user',
      targetProjectSession: skill.source === 'project' ? (skill.projectSession ?? projectSession) : projectSession,
      initialMarkdown,
      markdown: initialMarkdown,
      bundledFiles: [...skill.bundledFiles],
    })
  }

  const openEditInPlaceEditor = (skill: LoadedSkill) => {
    if (busy || !isEditableCustomSkill(skill)) return
    if (skill.source === 'project' && !sameProjectSessionContext(skill.projectSession, liveProjectSession())) {
      setError(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }
    setViewedSkill(null)
    setEditorError(null)
    setEditor({ kind: 'edit', skill, scope: skill.source, initialMarkdown: skill.rawMarkdown, markdown: skill.rawMarkdown, bundledFiles: [...skill.bundledFiles] })
  }

  const requestCloseEditor = async () => {
    if (!activeEditor || editorSaving) return
    if (activeEditor.markdown !== activeEditor.initialMarkdown) {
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

  const stageDiagnoses = useMemo(
    () => Object.fromEntries(
      WRITING_SKILL_STAGES.map(stage => [stage, diagnoseStageBinding(bindings[stage], writingLanguage, visibleSkills)]),
    ) as Record<WritingSkillStage, StageBindingDiagnosis>,
    [bindings, writingLanguage, visibleSkills],
  )

  const saveEditor = async () => {
    if (!activeEditor || editorSaving || confirmingSaveRef.current) return
    const currentEditor = activeEditor
    const initialTarget = resolveEditorSaveTarget(currentEditor, projectSession !== null, liveProjectSession())
    if (!initialTarget.ok) {
      setEditorError(failureText(currentInterfaceLocale(), { note: initialTarget.failureNote }))
      return
    }

    const initialLiveSession = liveProjectSession()
    if (currentEditor.kind === 'edit' && initialLiveSession && sameProjectSessionContext(projectSession, initialLiveSession)) {
      const boundStages = collectSkillBoundStages(currentEditor.skill.skillId, bindings, stageDiagnoses)
      if (boundStages.length > 0) {
        const evaluation = evaluateEditorDraft(
          currentEditor.markdown,
          currentEditor.bundledFiles,
          currentEditor.skill.directoryName,
          writingLanguage,
          currentEditor.skill.bundleStatus === 'none',
        )
        if (evaluation.languageMismatch) {
          const copy = languageMismatchBoundSaveConfirmCopy(
            evaluation.inspection.metadata.name || currentEditor.skill.metadata.name,
            boundStages,
            text,
          )
          confirmingSaveRef.current = true
          let confirmed = false
          try {
            confirmed = await confirmAction(copy.message, { title: copy.title, confirmText: copy.confirmText, cancelText: copy.cancelText, danger: true })
          } finally {
            confirmingSaveRef.current = false
          }
          if (!confirmed) return
          if (!sameProjectSessionContext(initialLiveSession, liveProjectSession())) {
            setEditorError(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
            return
          }
        }
      }
    }

    const activeSession = liveProjectSession()
    const resolvedTarget = resolveEditorSaveTarget(currentEditor, projectSession !== null, activeSession)
    if (!resolvedTarget.ok) {
      setEditorError(failureText(currentInterfaceLocale(), { note: resolvedTarget.failureNote }))
      return
    }

    const legacyBoundByStage = currentEditor.kind === 'edit' && activeSession && sameProjectSessionContext(projectSession, activeSession)
      ? collectLegacyBoundStages(currentEditor.skill.skillId, bindings, stageDiagnoses)
      : {}
    const request = buildSaveCustomSkillRequest(currentEditor, resolvedTarget.scope, resolvedTarget.projectTarget)
    const saveFailedTitle = note('Skill 保存失败', 'Skill save failed.', 'Skill を保存できませんでした。')
    setEditorSaving(true)
    setEditorError(null)
    let saved = false
    try {
      const result = await ipc.saveCustomWritingSkill(request)
      if (!result.success) {
        setEditorError(failureText(currentInterfaceLocale(), titledFallback(saveFailedTitle, resultFailure(result))))
        return
      }
      saved = true
    } catch (cause) {
      setEditorError(failureText(currentInterfaceLocale(), titledFallback(saveFailedTitle, reasonOf(cause))))
      return
    } finally {
      setEditorSaving(false)
    }

    if (!saved) return
    const editedSkill = currentEditor.kind === 'edit' ? currentEditor.skill : null
    setBusy(true)
    setEditor(null)
    setEditorError(null)
    setError(null)

    try {
      const postSaveSession = liveProjectSession()
      if (editedSkill && postSaveSession && sameProjectSessionContext(activeSession, postSaveSession) && Object.keys(legacyBoundByStage).length > 0) {
        const migrated = await migrateLegacyStageBindings(postSaveSession, legacyBoundByStage, editedSkill.skillId)
        if (migrated) setBindings(postSaveSession, migrated)
      }
      await reload(liveProjectSession())
    } catch (refreshCause) {
      setError(failureText(
        currentInterfaceLocale(),
        titledFailure(
          note('Skill 已保存，但刷新列表失败', 'Skill saved, but refreshing the list failed.', 'Skill は保存されましたが一覧の更新に失敗しました。'),
          reasonOf(refreshCause),
        ),
      ))
    } finally {
      setBusy(false)
    }
  }

  const selectableSkills = visibleSkills.filter(
    skill => skill.writingSkill.compatible && writingSkillSupportsLanguage(skill.writingSkill.metadata.language, writingLanguage),
  )

  const expectedEditorWritingLanguage = useMemo(() => {
    if (!activeEditor || !projectSession) return undefined
    if (activeEditor.scope === 'project') return writingLanguage
    if (activeEditor.kind === 'edit' && collectSkillBoundStages(activeEditor.skill.skillId, bindings, stageDiagnoses).length > 0) {
      return writingLanguage
    }
    return undefined
  }, [activeEditor, bindings, projectSession, stageDiagnoses, writingLanguage])

  return (
    <div className="flex flex-col gap-5">
      <SkillImportSection
        busy={busy}
        sourceUrl={sourceUrl}
        candidate={candidate}
        installScope={effectiveInstallScope}
        hasOpenProject={projectSession !== null}
        error={error}
        onChangeSourceUrl={setSourceUrl}
        onInspectSource={() => void inspectSource()}
        onPickLocal={kind => void runLocalInspection(() => ipc.invoke('skills:pick-local', kind))}
        onDropFiles={handleDroppedFiles}
        onOpenCreate={openCreateEditor}
        onChangeInstallScope={setInstallScope}
        onInstallCandidate={() => void installCandidate()}
      />

      <SkillLibrarySections
        busy={busy}
        hasOpenProject={projectSession !== null}
        writingLanguage={writingLanguage}
        visibleSkills={visibleSkills}
        selectableSkills={selectableSkills}
        stageDiagnoses={stageDiagnoses}
        onUpdateBinding={(stage, skillId) => void updateBinding(stage, skillId)}
        onViewSkill={skill => { if (!busy) setViewedSkill(skill) }}
        onForkSkill={openForkEditor}
        onEditSkill={openEditInPlaceEditor}
        onRemoveSkill={skill => void removeCustomSkill(skill)}
      />

      <SkillViewerDialog
        skill={activeViewedSkill}
        preferredLanguage={preferredSkillLanguage}
        onClose={() => setViewedSkill(null)}
        onFork={openForkEditor}
        onEdit={openEditInPlaceEditor}
      />

      <SkillEditorDialog
        editor={activeEditor}
        hasOpenProject={projectSession !== null}
        expectedWritingLanguage={expectedEditorWritingLanguage}
        saving={editorSaving}
        errorMessage={activeEditorError}
        onChangeMarkdown={markdown => setEditor(previous => previous ? { ...previous, markdown } : null)}
        onChangeScope={scope => setEditor(previous => (
          previous && previous.kind !== 'edit'
            ? { ...previous, scope, targetProjectSession: scope === 'project' ? projectSession : previous.targetProjectSession }
            : previous
        ))}
        onRequestClose={() => void requestCloseEditor()}
        onSave={() => void saveEditor()}
      />
    </div>
  )
}
