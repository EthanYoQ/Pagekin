import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import { actionToast } from '../ui/ActionToast'
import { Button } from '../ui/Button'
import { confirm as confirmAction } from '../ui/Confirm'
import { Notice } from '../ui/Notice'
import { toast } from '../ui/Toast'
import { useUnsavedSettings } from './unsaved-settings'
import {
  authorError,
  caughtFailure,
  displayedErrorMessage,
  failureText,
  reasonOf,
  resultFailure,
  titledFailure,
  titledFallback,
} from '../../i18n/app-errors'
import { note, type Failure } from '../../shared/failure'
import { SkillEditorDialog, SkillViewerDialog } from './SkillDialogs'
import { SkillImportDialog } from './SkillImportSection'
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

export default function SkillSettings({ header }: { header?: (action: ReactNode) => ReactNode } = {}) {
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
  const [importOpen, setImportOpen] = useState(false)
  const [sourceUrl, setSourceUrl] = useState('')
  const [candidate, setCandidate] = useState<SkillCandidate | null>(null)
  const [installScope, setInstallScope] = useState<CustomWritingSkillScope>('user')
  const [importError, setImportError] = useState<string | null>(null)
  const [viewedSkill, setViewedSkill] = useState<LoadedSkill | null>(null)
  const [editor, setEditor] = useState<SkillEditorState | null>(null)
  const [editorSaving, setEditorSaving] = useState(false)
  const [editorError, setEditorError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const confirmingSaveRef = useRef(false)
  const importTriggerRef = useRef<HTMLButtonElement>(null)
  const createTriggerRef = useRef<HTMLButtonElement>(null)
  const dialogOpenerRef = useRef<HTMLElement | null>(null)
  const pendingFocusReturnRef = useRef<HTMLElement | null>(null)
  const mountedRef = useRef(true)
  const pendingOperationsRef = useRef(0)
  const deferredRetriesRef = useRef<Array<() => Promise<void>>>([])
  const drainingRetriesRef = useRef(false)
  const retryToastDismissersRef = useRef<Set<() => void>>(new Set())
  const updateBindingRef = useRef<(stage: WritingSkillStage, skillId: string) => Promise<void>>(async () => {})
  const removeCustomSkillRef = useRef<(skill: LoadedSkill) => Promise<void>>(async () => {})

  const isOperationBusy = () => pendingOperationsRef.current > 0
  const drainDeferredRetries = async () => {
    if (drainingRetriesRef.current) return
    drainingRetriesRef.current = true
    try {
      while (mountedRef.current && !isOperationBusy() && deferredRetriesRef.current.length > 0) {
        const queuedRetry = deferredRetriesRef.current.shift()
        if (queuedRetry) await queuedRetry()
      }
    } finally {
      drainingRetriesRef.current = false
      if (mountedRef.current && !isOperationBusy() && deferredRetriesRef.current.length > 0) {
        queueMicrotask(() => { void drainDeferredRetries() })
      }
    }
  }
  const beginBusy = () => {
    pendingOperationsRef.current += 1
    if (mountedRef.current) setBusy(true)
  }
  const endBusy = () => {
    pendingOperationsRef.current = Math.max(0, pendingOperationsRef.current - 1)
    if (mountedRef.current) setBusy(pendingOperationsRef.current > 0)
    if (pendingOperationsRef.current === 0 && mountedRef.current && deferredRetriesRef.current.length > 0) {
      queueMicrotask(() => { void drainDeferredRetries() })
    }
  }

  useEffect(() => {
    mountedRef.current = true
    const dismissers = retryToastDismissersRef.current
    return () => {
      mountedRef.current = false
      deferredRetriesRef.current = []
      for (const dismiss of dismissers) dismiss()
      dismissers.clear()
    }
  }, [])

  const showRetryToast = (message: string, onRetry: () => Promise<void>) => {
    if (!mountedRef.current) {
      toast.error(message)
      return
    }
    const holder: { dismiss?: () => void } = {}
    const dismiss = actionToast.show({
      type: 'error',
      message,
      actions: [{
        label: text('重试', 'Retry', '再試行'),
        onClick: () => {
          if (!mountedRef.current) return
          if (isOperationBusy() || drainingRetriesRef.current) {
            deferredRetriesRef.current.push(onRetry)
            return
          }
          void onRetry()
        },
      }],
      onDismiss: () => {
        if (holder.dismiss) retryToastDismissersRef.current.delete(holder.dismiss)
      },
    })
    if (typeof dismiss === 'function') {
      if (!mountedRef.current) {
        dismiss()
        return
      }
      holder.dismiss = dismiss
      retryToastDismissersRef.current.add(dismiss)
    }
  }

  const activeViewedSkill = isStaleProjectViewer(viewedSkill, projectSession) ? null : viewedSkill
  const activeEditor = isStaleCleanProjectEditor(editor, projectSession) ? null : editor
  const activeEditorError = activeEditor ? editorError : null
  const editorDirty = activeEditor !== null && activeEditor.markdown !== activeEditor.initialMarkdown
  useUnsavedSettings((importOpen && (sourceUrl.trim() !== '' || candidate !== null)) || editorDirty)

  const rememberDialogOpener = (fallback?: HTMLElement | null) => {
    const active = document.activeElement
    if (
      active instanceof HTMLElement
      && active !== document.body
      && !active.closest('[role="dialog"], [role="menu"]')
    ) {
      dialogOpenerRef.current = active
      return
    }
    if (fallback) dialogOpenerRef.current = fallback
  }

  const cardControlFor = (skill: LoadedSkill, selector: string): HTMLElement | null => {
    for (const card of document.querySelectorAll<HTMLElement>('li[data-skill-card]')) {
      if (card.dataset.skillCard === skill.skillId) {
        return card.querySelector<HTMLElement>(selector)
      }
    }
    return null
  }

  const cardMenuTriggerFor = (skill: LoadedSkill): HTMLElement | null =>
    cardControlFor(skill, 'button[aria-haspopup="menu"], .skills-card-actions button')

  const cardViewButtonFor = (skill: LoadedSkill): HTMLElement | null =>
    cardControlFor(skill, '.skills-card-actions button:not([aria-haspopup="menu"])')

  const scheduleFocusReturn = (explicitTarget?: HTMLElement | null) => {
    const target = explicitTarget ?? dialogOpenerRef.current
    if (target) pendingFocusReturnRef.current = target
  }

  useEffect(() => {
    if (busy || importOpen || activeViewedSkill !== null || activeEditor !== null) return
    const target = pendingFocusReturnRef.current
    if (!target) return
    pendingFocusReturnRef.current = null
    dialogOpenerRef.current = null
    const restore = () => {
      if (document.querySelector('[role="dialog"]')) return
      const active = document.activeElement
      if (active && active !== document.body && active !== document.documentElement) return
      if (!target.isConnected) return
      if (target instanceof HTMLButtonElement && target.disabled) return
      target.focus()
    }
    restore()
    const timer = window.setTimeout(restore, 0)
    return () => window.clearTimeout(timer)
  }, [busy, importOpen, activeViewedSkill, activeEditor])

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
    setLoadError(null)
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
        if (!disposed) setLoadError(null)
      } catch (cause) {
        if (!disposed) {
          setSkills(skillRegistry.listAll())
          setLoadError(displayedErrorMessage(currentInterfaceLocale(), cause))
        }
      }
    })()
    return () => { disposed = true }
  }, [projectSession])

  const retryLoad = async () => {
    if (isOperationBusy()) return
    beginBusy()
    try {
      await reload(liveProjectSession())
    } catch (cause) {
      setLoadError(failureText(currentInterfaceLocale(), caughtFailure(cause)))
    } finally {
      endBusy()
    }
  }

  const openImportDialog = () => {
    if (isOperationBusy()) return
    rememberDialogOpener(importTriggerRef.current)
    setImportError(null)
    setImportOpen(true)
  }

  const closeImportDialog = () => {
    if (isOperationBusy()) return
    setImportOpen(false)
    setCandidate(null)
    setSourceUrl('')
    setImportError(null)
    scheduleFocusReturn(importTriggerRef.current)
  }

  const handleSourceUrlChange = (nextUrl: string) => {
    setSourceUrl(nextUrl)
    setImportError(null)
    setCandidate(current => (current?.origin === 'github' ? null : current))
  }

  const inspectSource = async () => {
    if (isOperationBusy()) return
    beginBusy()
    setImportError(null)
    setCandidate(null)
    try {
      const result = await ipc.invoke('skills:inspect-github', sourceUrl.trim())
      if (!result.success || !result.inspection) {
        throw authorError(currentInterfaceLocale(), titledFallback(INSPECT_FAILED_NOTE, resultFailure(result)))
      }
      setCandidate({ origin: 'github', inspection: result.inspection })
    } catch (cause) {
      setImportError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      endBusy()
    }
  }

  const runLocalInspection = async (load: () => Promise<LocalInspectResult>) => {
    if (isOperationBusy()) return
    beginBusy()
    setImportError(null)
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
      setImportError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      endBusy()
    }
  }

  const handleDroppedFiles = (files: readonly File[]) => {
    if (files.length > 1) {
      setCandidate(null)
      setImportError(text(
        '请一次拖入一个文件、压缩包或文件夹。',
        'Drop one file, archive, or folder at a time.',
        '一度にドロップできるのは1つのファイル、ZIP、またはフォルダーです。',
      ))
      return
    }
    void runLocalInspection(() => ipc.inspectDroppedWritingSkill(files[0]))
  }

  const installCandidate = async () => {
    if (isOperationBusy() || !candidate?.inspection.compatible) return
    const targetProject = effectiveInstallScope === 'project' ? projectSession : null
    const copy = installSkillConfirmCopy(candidate.inspection.metadata.name, targetProject !== null, text)
    if (!await confirmAction(copy.message, { title: copy.title })) return
    if (isOperationBusy()) return
    if (targetProject && !sameProjectSessionContext(targetProject, liveProjectSession())) {
      setImportError(failureText(currentInterfaceLocale(), {
        note: note('当前作品已切换，未安装该 Skill。', 'The open book changed, so the skill was not installed.', '開いている作品が切り替わったためインストールしませんでした。'),
      }))
      return
    }
    beginBusy()
    setImportError(null)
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
      const installedName = candidate.inspection.metadata.name
      setCandidate(null)
      setSourceUrl('')
      setImportOpen(false)
      scheduleFocusReturn(importTriggerRef.current)
      try {
        await reload(liveProjectSession())
        toast.success(text(`已安装「${installedName}」`, `Installed “${installedName}”.`, `「${installedName}」をインストールしました。`))
      } catch (refreshCause) {
        toast.error(failureText(
          currentInterfaceLocale(),
          titledFailure(
            note('Skill 已安装，但刷新列表失败', 'Skill installed, but refreshing the list failed.', 'Skill はインストールされましたが一覧の更新に失敗しました。'),
            reasonOf(refreshCause),
          ),
        ))
      }
    } catch (cause) {
      setCandidate(null)
      setImportError(displayedErrorMessage(currentInterfaceLocale(), cause))
    } finally {
      endBusy()
    }
  }

  const updateBinding = async (stage: WritingSkillStage, skillId: string) => {
    if (!projectSession || isOperationBusy()) return
    beginBusy()
    try {
      await saveWritingSkillBinding(projectSession, stage, skillId || null, undefined, undefined, writingLanguage)
      setBindings(projectSession, previous => {
        const next = { ...previous }
        if (skillId) next[stage] = skillId
        else delete next[stage]
        return next
      })
    } catch (cause) {
      const failedSession = projectSession
      showRetryToast(displayedErrorMessage(currentInterfaceLocale(), cause), async () => {
        if (!sameProjectSessionContext(failedSession, liveProjectSession())) {
          toast.error(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
          return
        }
        await updateBindingRef.current(stage, skillId)
      })
    } finally {
      endBusy()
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

  const executeConfirmedRemoval = async (
    skill: LoadedSkill,
    isProjectSkill: boolean,
    targetProject: ProjectSessionContext | null,
  ) => {
    const activeSession = liveProjectSession()
    if (isProjectSkill && (!targetProject || !sameProjectSessionContext(targetProject, activeSession))) {
      toast.error(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }

    beginBusy()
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
        showRetryToast(displayedErrorMessage(currentInterfaceLocale(), cause), () => removeCustomSkillRef.current(skill))
        return
      }

      const unbindWarning = unbindSession ? await clearCurrentProjectBindingsForSkill(skill, unbindSession, isProjectSkill) : null
      try {
        await reload(liveProjectSession())
        if (unbindWarning) toast.error(failureText(currentInterfaceLocale(), unbindWarning))
      } catch (refreshCause) {
        const refreshFailedTitle = isProjectSkill
          ? note('Skill 已删除，但刷新列表失败', 'Skill deleted, but refreshing the list failed.', 'Skill は削除されましたが一覧の更新に失敗しました。')
          : note('Skill 已卸载，但刷新列表失败', 'Skill uninstalled, but refreshing the list failed.', 'Skill はアンインストールされましたが一覧の更新に失敗しました。')
        toast.error(failureText(currentInterfaceLocale(), unbindWarning ?? titledFailure(refreshFailedTitle, reasonOf(refreshCause))))
      }
    } finally {
      endBusy()
    }
  }

  const removeCustomSkill = async (skill: LoadedSkill) => {
    if (isOperationBusy() || skill.source === 'builtin') return
    const isProjectSkill = skill.source === 'project'
    const targetProject = isProjectSkill ? skill.projectSession ?? null : projectSession
    if (isProjectSkill && (!targetProject || !sameProjectSessionContext(targetProject, liveProjectSession()))) {
      toast.error(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }
    const copy = removeSkillConfirmCopy(skill, isProjectSkill, text)
    if (!await confirmAction(copy.message, { title: copy.title, danger: true })) return
    if (isOperationBusy() && mountedRef.current) {
      deferredRetriesRef.current.push(() => executeConfirmedRemoval(skill, isProjectSkill, targetProject))
      return
    }
    await executeConfirmedRemoval(skill, isProjectSkill, targetProject)
  }

  useEffect(() => {
    updateBindingRef.current = updateBinding
    removeCustomSkillRef.current = removeCustomSkill
  })

  const preferredSkillLanguage = resolvePreferredSkillLanguage(writingLanguage, !projectLocked, interfaceLocale)

  const openViewer = (skill: LoadedSkill) => {
    if (busy) return
    rememberDialogOpener(cardViewButtonFor(skill))
    setViewedSkill(skill)
  }

  const closeViewer = () => {
    setViewedSkill(null)
    scheduleFocusReturn()
  }

  const openCreateEditor = () => {
    if (busy) return
    rememberDialogOpener(createTriggerRef.current)
    const initialMarkdown = buildNewSkillTemplate(resolvePreferredSkillLanguage(writingLanguage, !projectLocked, currentInterfaceLocale()))
    setViewedSkill(null)
    setEditorError(null)
    setEditor({ kind: 'create', scope: 'user', targetProjectSession: projectSession, initialMarkdown, markdown: initialMarkdown, bundledFiles: [] })
  }

  const openForkEditor = (skill: LoadedSkill) => {
    if (busy) return
    if (skill.source === 'project' && !sameProjectSessionContext(skill.projectSession, liveProjectSession())) {
      toast.error(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }
    if (activeViewedSkill === null) rememberDialogOpener(cardMenuTriggerFor(skill))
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
      toast.error(failureText(currentInterfaceLocale(), { note: BOOK_CHANGED_CANCEL_NOTE }))
      return
    }
    if (activeViewedSkill === null) rememberDialogOpener(cardMenuTriggerFor(skill))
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
    scheduleFocusReturn()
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
    beginBusy()
    setEditor(null)
    setEditorError(null)
    scheduleFocusReturn()

    try {
      const postSaveSession = liveProjectSession()
      if (editedSkill && postSaveSession && sameProjectSessionContext(activeSession, postSaveSession) && Object.keys(legacyBoundByStage).length > 0) {
        const migrated = await migrateLegacyStageBindings(postSaveSession, legacyBoundByStage, editedSkill.skillId)
        if (migrated) setBindings(postSaveSession, migrated)
      }
      await reload(liveProjectSession())
    } catch (refreshCause) {
      toast.error(failureText(
        currentInterfaceLocale(),
        titledFailure(
          note('Skill 已保存，但刷新列表失败', 'Skill saved, but refreshing the list failed.', 'Skill は保存されましたが一覧の更新に失敗しました。'),
          reasonOf(refreshCause),
        ),
      ))
    } finally {
      endBusy()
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

  const headerActions = (
    <div className="skills-head-actions">
      <Button ref={importTriggerRef} variant="secondary" onClick={openImportDialog} disabled={busy}>
        {text('导入 Skill…', 'Import skill…', 'Skill をインポート…')}
      </Button>
      <Button ref={createTriggerRef} variant="secondary" onClick={openCreateEditor} disabled={busy}>
        {text('新建 Skill…', 'New skill…', 'Skill を新規作成…')}
      </Button>
    </div>
  )

  return (
    <>
      {header ? header(headerActions) : <div className="skills-standalone-head">{headerActions}</div>}

      <div className="skills-page">
        {loadError && (
          <div role="alert">
            <Notice
              tone="danger"
              title={loadError}
              actions={(
                <Button variant="secondary" size="sm" onClick={() => void retryLoad()} disabled={busy}>
                  {text('重试', 'Retry', '再試行')}
                </Button>
              )}
            />
          </div>
        )}

        <SkillLibrarySections
          busy={busy}
          hasOpenProject={projectSession !== null}
          writingLanguage={writingLanguage}
          visibleSkills={visibleSkills}
          selectableSkills={selectableSkills}
          stageDiagnoses={stageDiagnoses}
          onUpdateBinding={(stage, skillId) => void updateBinding(stage, skillId)}
          onViewSkill={openViewer}
          onForkSkill={openForkEditor}
          onEditSkill={openEditInPlaceEditor}
          onRemoveSkill={skill => void removeCustomSkill(skill)}
        />
      </div>

      <SkillImportDialog
        open={importOpen}
        busy={busy}
        sourceUrl={sourceUrl}
        candidate={candidate}
        installScope={effectiveInstallScope}
        hasOpenProject={projectSession !== null}
        error={importError}
        onClose={closeImportDialog}
        onChangeSourceUrl={handleSourceUrlChange}
        onInspectSource={() => void inspectSource()}
        onPickLocal={kind => void runLocalInspection(() => ipc.invoke('skills:pick-local', kind))}
        onDropFiles={handleDroppedFiles}
        onChangeInstallScope={setInstallScope}
        onInstallCandidate={() => void installCandidate()}
      />

      <SkillViewerDialog
        skill={activeViewedSkill}
        preferredLanguage={preferredSkillLanguage}
        onClose={closeViewer}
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
    </>
  )
}
