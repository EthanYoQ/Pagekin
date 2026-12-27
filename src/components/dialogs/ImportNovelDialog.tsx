import type { ProjectDirectoryGrant } from '../../shared/ipc-channels'
import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { Check, FileUp, FolderOpen, BookOpen, AlertTriangle, RotateCcw } from 'lucide-react'
import { useProjectStore } from '../../stores/project-store'
import { useLayoutStore, type ImportNovelResumeRequest } from '../../stores/layout-store'
import { useWorkflowStore } from '../../stores/workflow-store'
import { ipc } from '../../services/ipc-client'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import {
  IMPORT_RUN_MODULE_OPTION_KEYS,
  type ImportInspectionSummary,
  type ImportRunModuleOptions,
  type ImportRunPreparationResult,
  type ImportRunPrepareFromInspectionRequest,
  type ImportRunSnapshot,
} from '../../shared/import-run'
import type { AuthorManuscriptImportPreview } from '../../shared/author-manuscript-import'
import {
  createImportWorkflow,
  estimateImportCost,
  loadAuthorImportChapterNumbers,
} from '../../services/workflows/import-workflow'
import {
  Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription,
} from '../ui/Dialog'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Label } from '../ui/Label'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { authorError, caughtFailure, displayedErrorMessage, failureText, resultFailure, titledFallback, wireFailure } from '../../i18n/app-errors'
import { errorLocaleForRun } from '../../i18n/core'
import type { Locale } from '../../i18n/types'
import { note, type AuthorNote } from '../../shared/failure'
import { captureProjectSession, isProjectSessionCurrent } from '../project-session-gate'
import { randomUUID } from '../../utils/id'
import { pluralEn } from '../../shared/plural-en'
import { importStageName } from '../../shared/run-step-names'
import { useDraftUnits } from '../../hooks/useDraftUnits'
import { resolveWritingLanguage, type WritingLanguage } from '../../shared/writing-language'
import { ImportCostSummary, ImportIntentPicker } from './ImportIntentPicker'
import {
  authorModulesFromRun,
  authorOptionsForSelection,
  describeAuthorConfirmation,
  formatAuthorInferenceLabels,
  formatImportPrimaryAction,
  hasSelectedAuthorModules,
  hasSelectedReferenceModules,
  moduleOptionsForSelection,
  persistedReferenceOptionsOf,
  purposeForIntent,
  referenceModulesFromOptions,
  type AuthorModuleSelection,
  type ImportIntent,
  type ReferenceModuleSelection,
} from './import-intent-model'

interface ImportNovelDialogProps {
  open: boolean
  onClose: () => void
}

const importFailureText = (runLocale: Locale, error: unknown) =>
  failureText(errorLocaleForRun(runLocale, currentInterfaceLocale()), caughtFailure(error))

function optionsDiffer(run: ImportRunSnapshot, desired: ImportRunModuleOptions): boolean {
  return IMPORT_RUN_MODULE_OPTION_KEYS.some(key => Boolean(run[key]) !== Boolean(desired[key]))
}

function moduleOptionsDiffer(left: ImportRunModuleOptions, right: ImportRunModuleOptions): boolean {
  return IMPORT_RUN_MODULE_OPTION_KEYS.some(key => Boolean(left[key]) !== Boolean(right[key]))
}

function canApplyModuleEditsOnResume(run: ImportRunSnapshot): boolean {
  if (run.stage === 'parsing') return true
  return run.stage === 'prepared' && run.status === 'ready'
}

function authorOptionsDiffer(run: ImportRunSnapshot, selection: AuthorModuleSelection): boolean {
  const current = authorModulesFromRun(run)
  return current.style !== selection.style
    || current.global !== selection.global
    || current.blueprints !== selection.blueprints
}

function canApplyAuthorModuleEditsOnResume(run: ImportRunSnapshot): boolean {
  if (run.purpose !== 'author-manuscript' || run.status === 'running') return false
  return run.stage === 'author-commit'
    || run.stage === 'author-publish'
    || run.stage === 'author-postprocess'
}

function authorResumeConflictNote(
  run: ImportRunSnapshot | null | undefined,
  userEditedModules: boolean,
  optionsChanged: boolean,
): AuthorNote | null {
  if (
    run?.purpose === 'author-manuscript'
    && userEditedModules
    && optionsChanged
    && !canApplyAuthorModuleEditsOnResume(run)
  ) {
    return note(
      '已进入反推阶段，无法修改模块；请恢复原勾选再继续。',
      'Inference has started and modules are locked. Restore the original selection to continue.',
      '推定工程に入っているため項目を変更できません。元の選択に戻して再開してください。',
    )
  }
  return null
}

function referenceOptionConflictNote(
  run: ImportRunSnapshot | null | undefined,
  intent: ImportIntent,
  referenceModulesValid: boolean,
  userEditedModules: boolean,
  optionsChanged: boolean,
  action: 'select' | 'restart' | 'resume',
): AuthorNote | null {
  if (!referenceModulesValid) {
    if (action === 'select') {
      return note(
        '请至少勾选一个拆解模块。',
        'Select at least one analysis module.',
        '少なくとも1つの分析モジュールを選択してください。',
      )
    }
    return note(
      '请至少勾选一个拆解模块，再继续或重新开始。',
      'Select at least one analysis module before continuing or starting over.',
      '再開またはやり直す前に、少なくとも1つの分析モジュールを選択してください。',
    )
  }
  if (
    run?.purpose === 'reference'
    && (action === 'select' || userEditedModules)
    && Boolean(run.referenceIsolated)
    && intent === 'style-only'
  ) {
    return note(
      '参考书拆解不能改为仅学文风，请选参考书拆解或新建导入。',
      'An isolated reference run cannot restart as style-only. Choose reference analysis or start a new import.',
      '隔離された参考書の分析は「文体のみ」として再開できません。参考書の分析を選ぶか、新しい取り込みを作成してください。',
    )
  }
  if (
    action === 'resume'
    && run?.purpose === 'reference'
    && userEditedModules
    && !canApplyModuleEditsOnResume(run)
    && optionsChanged
  ) {
    return note(
      '修改模块后请点「重新开始」，继续仅沿用原配置。',
      'Start over to apply module edits; Continue keeps saved options.',
      'モジュール変更を反映するには「最初からやり直す」を選んでください。再開は元の設定のまま続行します。',
    )
  }
  return null
}

function intentForResumeRequest(request: ImportNovelResumeRequest): ImportIntent {
  if (request.purpose === 'author-manuscript') return 'author-manuscript'
  return request.styleOnly ? 'style-only' : 'reference-decompose'
}

function resumableRunLabel(run: ImportRunSnapshot): string {
  if (run.stage === 'parsing' && run.unfinishedSourceDisplay?.[0]?.displayName) {
    return run.unfinishedSourceDisplay[0].displayName
  }
  return run.sourceDisplay[0]?.displayName ?? run.id
}

export default function ImportNovelDialog({ open, onClose }: ImportNovelDialogProps) {
  const createProject = useProjectStore((s) => s.createProject)
  const currentProject = useProjectStore((s) => s.currentProject)
  const importNovelResumeRequest = useLayoutStore((s) => s.importNovelResumeRequest)
  const startWorkflow = useWorkflowStore((s) => s.startWorkflow)
  const activeWorkflows = useWorkflowStore((s) => s.activeRuns)
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.locale)
  const [inspectedLanguage, setInspectedLanguage] = useState<WritingLanguage>()
  const draftUnits = useDraftUnits(inspectedLanguage)

  const [name, setName] = useState('')
  const [savePath, setSavePath] = useState<ProjectDirectoryGrant | null>(null)
  const [targetMode, setTargetMode] = useState<'new' | 'current'>('new')
  const [intent, setIntent] = useState<ImportIntent>('style-only')
  const [referenceModules, setReferenceModules] = useState<ReferenceModuleSelection>({
    style: true,
    knowledge: false,
    global: false,
    blueprints: false,
  })
  const [authorModules, setAuthorModules] = useState<AuthorModuleSelection>({
    style: true,
    global: true,
    blueprints: true,
  })

  const purpose = purposeForIntent(intent)
  const authorInference = hasSelectedAuthorModules(authorModules)
  const moduleOptions = useMemo(
    () => moduleOptionsForSelection(intent, referenceModules, authorModules),
    [authorModules, intent, referenceModules],
  )
  const referenceModulesValid = useMemo(
    () => intent !== 'reference-decompose' || hasSelectedReferenceModules(referenceModules),
    [intent, referenceModules],
  )

  const [inspection, setInspection] = useState<ImportInspectionSummary | null>(null)
  const [splitting, setSplitting] = useState(false)
  const [splitDone, setSplitDone] = useState(false)
  const [splitError, setSplitError] = useState('')
  const [authorPreview, setAuthorPreview] = useState<AuthorManuscriptImportPreview | null>(null)
  const [authorPreviewLoading, setAuthorPreviewLoading] = useState(false)
  const [selectionPreparation, setSelectionPreparation] = useState<ImportRunPreparationResult | null>(null)
  const [selectionPreparedOptions, setSelectionPreparedOptions] = useState<ImportRunModuleOptions | null>(null)
  const [selectionInspectionId, setSelectionInspectionId] = useState('')
  const [selectionProjectLeaseId, setSelectionProjectLeaseId] = useState('')
  const selectionSeqRef = useRef(0)

  const [importing, setImporting] = useState(false)
  const [importNotice, setImportNotice] = useState('')
  const [resumableState, setResumableState] = useState<{
    projectLeaseId: string
    runs: ImportRunSnapshot[]
  } | null>(null)
  const [selectedResumableRunId, setSelectedResumableRunId] = useState('')
  const [userEditedModules, setUserEditedModules] = useState(false)
  const syncedResumableRunIdRef = useRef('')
  const userEditedModulesRef = useRef(false)
  const targetModeRef = useRef(targetMode)
  const purposeRef = useRef(purpose)
  const selectedResumableRunIdRef = useRef(selectedResumableRunId)

  const markUserEditedModules = useCallback((edited: boolean) => {
    userEditedModulesRef.current = edited
    setUserEditedModules(edited)
  }, [])

  const [previousOpen, setPreviousOpen] = useState(open)
  const [appliedResumeRequest, setAppliedResumeRequest] = useState<ImportNovelResumeRequest | null>(null)
  if (previousOpen !== open) {
    setPreviousOpen(open)
    if (open) {
      setSavePath(null)
    } else {
      setSplitting(false)
      setAppliedResumeRequest(null)
      setUserEditedModules(false)
    }
  }
  if (open && importNovelResumeRequest && appliedResumeRequest !== importNovelResumeRequest) {
    setAppliedResumeRequest(importNovelResumeRequest)
    setUserEditedModules(false)
    setSplitting(false)
    setTargetMode('current')
    setIntent(intentForResumeRequest(importNovelResumeRequest))
    if (importNovelResumeRequest.purpose === 'reference' && importNovelResumeRequest.moduleOptions) {
      setReferenceModules(referenceModulesFromOptions(importNovelResumeRequest.moduleOptions))
    }
    if (importNovelResumeRequest.purpose === 'author-manuscript' && importNovelResumeRequest.moduleOptions) {
      setAuthorModules(authorModulesFromRun(importNovelResumeRequest.moduleOptions))
    }
    setSelectedResumableRunId(importNovelResumeRequest.runId)
    setInspection(null)
    setAuthorPreview(null)
    setAuthorPreviewLoading(false)
    setSelectionPreparation(null)
    setSelectionPreparedOptions(null)
    setSelectionInspectionId('')
    setSelectionProjectLeaseId('')
    setSplitDone(false)
    setSplitError('')
    setImportNotice('')
  }

  const resetSelection = useCallback(() => {
    setInspection(null)
    setAuthorPreview(null)
    setAuthorPreviewLoading(false)
    setSelectionPreparation(null)
    setSelectionPreparedOptions(null)
    setSelectionInspectionId('')
    setSelectionProjectLeaseId('')
    setSplitDone(false)
    setSplitError('')
    setImportNotice('')
  }, [])

  const syncFromResumableRun = useCallback((run: ImportRunSnapshot) => {
    selectionSeqRef.current += 1
    setSplitting(false)
    resetSelection()
    syncedResumableRunIdRef.current = run.id
    markUserEditedModules(false)
    if (run.purpose === 'author-manuscript') {
      setIntent('author-manuscript')
      setAuthorModules(authorModulesFromRun(run))
      return
    }
    if (run.styleOnly) {
      setIntent('style-only')
      setReferenceModules(referenceModulesFromOptions(run))
      return
    }
    setIntent('reference-decompose')
    setReferenceModules(referenceModulesFromOptions(run))
  }, [markUserEditedModules, resetSelection])

  const selectResumableRun = useCallback((run: ImportRunSnapshot) => {
    setSelectedResumableRunId(run.id)
    syncFromResumableRun(run)
  }, [syncFromResumableRun])

  const changeReferenceModules = useCallback((next: ReferenceModuleSelection) => {
    markUserEditedModules(true)
    setReferenceModules(next)
  }, [markUserEditedModules])

  const changeAuthorModules = useCallback((next: AuthorModuleSelection) => {
    markUserEditedModules(true)
    setAuthorModules(next)
  }, [markUserEditedModules])

  useEffect(() => {
    targetModeRef.current = targetMode
    purposeRef.current = purpose
    selectedResumableRunIdRef.current = selectedResumableRunId
  }, [purpose, selectedResumableRunId, targetMode])

  useEffect(() => {
    if (!open) {
      syncedResumableRunIdRef.current = ''
      userEditedModulesRef.current = false
      return
    }
    if (importNovelResumeRequest) {
      syncedResumableRunIdRef.current = ''
      userEditedModulesRef.current = false
    }
  }, [importNovelResumeRequest, open])
  const resumableRuns = resumableState && currentProject?.sessionLease === resumableState.projectLeaseId
    ? resumableState.runs.filter(run => run.purpose === purpose)
    : []
  const resumableRun = resumableRuns.find(run => run.id === selectedResumableRunId)
    ?? resumableRuns[0]
    ?? null
  const resumableStage = resumableRun ? importStageName(currentInterfaceLocale(), resumableRun.stage) : ''
  const resumableFailure = resumableRun?.status === 'failed' ? failureText(currentInterfaceLocale(), wireFailure(resumableRun.lastFailure)) : ''
  const resumableRunIsActive = resumableRun
    ? activeWorkflows.some(workflow => workflow.id === resumableRun.id)
    : false
  const resumableRunCanRestart = resumableRun
    ? resumableRun.purpose !== 'author-manuscript'
      && ['failed', 'cancelled', 'running'].includes(resumableRun.status)
    : false
  const isLegacyReferenceRun = Boolean(
    resumableRun
    && resumableRun.purpose === 'reference'
    && !resumableRun.styleOnly
    && !resumableRun.referenceIsolated,
  )
  const resumableOptionsChanged = Boolean(resumableRun && optionsDiffer(resumableRun, moduleOptions))
  const resumableAuthorOptionsChanged = Boolean(
    resumableRun
    && resumableRun.purpose === 'author-manuscript'
    && authorOptionsDiffer(resumableRun, authorModules),
  )
  let resumableResumeConflictNote: AuthorNote | null = null
  if (resumableRun?.purpose === 'reference') {
    resumableResumeConflictNote = referenceOptionConflictNote(
      resumableRun,
      intent,
      referenceModulesValid,
      userEditedModules,
      resumableOptionsChanged,
      'resume',
    )
  } else if (resumableRun?.purpose === 'author-manuscript') {
    resumableResumeConflictNote = authorResumeConflictNote(
      resumableRun,
      userEditedModules,
      resumableAuthorOptionsChanged,
    )
  }
  const resumableRestartConflictNote = resumableRun?.purpose === 'reference'
    ? referenceOptionConflictNote(
        resumableRun,
        intent,
        referenceModulesValid,
        userEditedModules,
        resumableOptionsChanged,
        'restart',
      )
    : null
  const resumableResumeConflictReason = resumableResumeConflictNote
    ? failureText(currentInterfaceLocale(), { note: resumableResumeConflictNote })
    : ''
  const resumableRestartConflictReason = resumableRestartConflictNote
    ? failureText(currentInterfaceLocale(), { note: resumableRestartConflictNote })
    : ''
  const runProgress = (run: ImportRunSnapshot) => ({
    completed: run.progressCompleted ?? run.completedChapters,
    total: run.progressTotal ?? run.totalChapters,
  })

  useEffect(() => {
    if (!open || !currentProject) return
    const session = captureProjectSession(currentProject)
    if (!session) return
    let active = true
    const requestedRunId = importNovelResumeRequest?.runId
    void ipc.invokeWithProjectSession(session, 'db:import-run-list-resumable', currentProject.path)
      .then(runs => {
        if (!active || !isProjectSessionCurrent(session)) return
        setResumableState(runs.length > 0 ? { projectLeaseId: session.leaseId, runs } : null)
        let resolvedRun: ImportRunSnapshot | undefined
        if (requestedRunId) {
          resolvedRun = runs.find(run => run.id === requestedRunId)
        }
        if (!resolvedRun && selectedResumableRunIdRef.current) {
          resolvedRun = runs.find(run => run.id === selectedResumableRunIdRef.current)
        }
        if (!resolvedRun) {
          resolvedRun = runs.find(run => run.purpose === purposeRef.current) ?? runs[0]
        }
        setSelectedResumableRunId(resolvedRun?.id ?? '')
        if (
          resolvedRun
          && (Boolean(requestedRunId) || targetModeRef.current === 'current')
          && !userEditedModulesRef.current
          && syncedResumableRunIdRef.current !== resolvedRun.id
        ) {
          syncFromResumableRun(resolvedRun)
        }
      })
      .catch(() => {
        if (active && isProjectSessionCurrent(session)) setResumableState(null)
      })
    return () => { active = false }
  }, [open, currentProject, importNovelResumeRequest, syncFromResumableRun])

  useEffect(() => {
    if (purpose !== 'author-manuscript' || !inspection || targetMode !== 'current' || !currentProject) {
      return
    }
    const session = captureProjectSession(currentProject)
    if (!session) return
    let active = true
    void ipc.invokeWithProjectSession(
      session,
      'db:import-run-author-preview',
      inspection.inspectionId,
      currentProject.path,
    ).then(preview => {
      if (!active || !isProjectSessionCurrent(session)) return
      setAuthorPreview(preview)
      if (preview.classification === 'conflict') {
        if (preview.authorityInvalid) {
          setSplitError(text(
            '现有正文里有章节存在重复定稿，请先修复重复定稿再导入。',
            'Some existing chapters have more than one finalized version. Repair the duplicate finalized chapters before importing.',
            '既存の本文に定稿が重複している章があります。重複を解消してから取り込んでください。',
          ))
        } else if (preview.conflictChapterNumbers.length > 0) {
          setSplitError(text(
            `第 ${preview.conflictChapterNumbers.join(', ')} 章已有定稿。请改章号或内容再选。`,
            `Already finalized with different text: ${pluralEn(preview.conflictChapterNumbers.length, 'chapter')} ${preview.conflictChapterNumbers.join(', ')}. Change the number or text, then choose the files again.`,
            `第 ${preview.conflictChapterNumbers.join(', ')} 章は別の内容で定稿済みです。章番号か内容を直して選び直してください。`,
          ))
        } else {
          setSplitError(text(
            `导入不能从当前下一章连续追加；请从第 ${preview.firstGapChapterNumber ?? '?'} 章开始。`,
            `The import is not a continuous append. Start with Chapter ${preview.firstGapChapterNumber ?? '?'}.`,
            `次の章から連続して追加できません。第${preview.firstGapChapterNumber ?? '?'}章から取り込んでください。`,
          ))
        }
      }
    }).catch(error => {
      if (active && isProjectSessionCurrent(session)) {
        setAuthorPreview(null)
        setSplitError(failureText(currentInterfaceLocale(), caughtFailure(error)))
      }
    }).finally(() => {
      if (active && isProjectSessionCurrent(session)) setAuthorPreviewLoading(false)
    })
    return () => { active = false }
  }, [currentProject, inspection, locale, purpose, targetMode, text])

  useEffect(() => {
    if (!open || importNovelResumeRequest) {
      selectionSeqRef.current += 1
    }
    return () => {
      selectionSeqRef.current += 1
    }
  }, [importNovelResumeRequest, open])

  const changeIntent = useCallback((nextIntent: ImportIntent) => {
    if (nextIntent === intent) return
    selectionSeqRef.current += 1
    setSplitting(false)
    if (nextIntent === 'author-manuscript') {
      setTargetMode('current')
      const authorRuns = resumableState && currentProject?.sessionLease === resumableState.projectLeaseId
        ? resumableState.runs.filter(run => run.purpose === 'author-manuscript')
        : []
      const nextAuthorRun = authorRuns.find(run => run.id === selectedResumableRunIdRef.current)
        ?? authorRuns[0]
      if (nextAuthorRun) {
        selectResumableRun(nextAuthorRun)
        return
      }
      markUserEditedModules(false)
      setIntent(nextIntent)
      resetSelection()
      return
    }
    markUserEditedModules(true)
    setIntent(nextIntent)
    resetSelection()
  }, [currentProject?.sessionLease, intent, markUserEditedModules, resetSelection, resumableState, selectResumableRun])

  const handleSelectFiles = useCallback(async (
    explicitRun?: ImportRunSnapshot,
  ) => {
    const seq = ++selectionSeqRef.current
    setSplitting(true)
    setSplitError('')
    let operationSession: ReturnType<typeof captureProjectSession> = null
    try {
      let project = useProjectStore.getState().currentProject
      let projectSession = captureProjectSession(project)
      if (targetMode === 'new' && !explicitRun) {
        if (!name.trim() || !savePath) throw authorError(currentInterfaceLocale(), { note: note('请先填写新项目名称和保存位置，再选择小说文件。', 'Enter the new project name and save location before choosing novel files.', '先に新しい作品の名前と保存場所を入力してから、小説ファイルを選んでください。') })
        const success = await createProject({
          name: name.trim(),
          parentGrantId: savePath.grantId,
          genre: '',
          targetAudience: '',
          writingLanguage: locale,
        })
        setSavePath(null)
        if (!success || selectionSeqRef.current !== seq) return
        project = useProjectStore.getState().currentProject
        projectSession = captureProjectSession(project)
        setTargetMode('current')
      }
      if (!project || !projectSession) throw authorError(currentInterfaceLocale(), { note: note('目标项目缺少有效会话，已拒绝读取小说文件。', 'The target project has no valid session, so the novel files were not read.', 'プロジェクトのセッションが無効なため、小説ファイルを読み込みませんでした。') })
      operationSession = projectSession
      const runId = explicitRun?.id ?? randomUUID()
      const runLocale = explicitRun?.locale ?? locale
      let selectionOptions: ImportRunModuleOptions = {}
      if (purpose === 'reference') {
        if (explicitRun && explicitRun.purpose === 'reference' && !userEditedModulesRef.current) {
          selectionOptions = persistedReferenceOptionsOf(explicitRun)
        } else {
          const selectConflictNote = referenceOptionConflictNote(
            explicitRun,
            intent,
            referenceModulesValid,
            userEditedModulesRef.current,
            false,
            'select',
          )
          if (selectConflictNote) {
            throw authorError(currentInterfaceLocale(), { note: selectConflictNote })
          }
          selectionOptions = moduleOptions
        }
      }
      const result = await ipc.invoke('dialog:select-novel-files', {
        runId,
        purpose,
        locale: runLocale,
        expectedProjectPath: project.path,
        ...selectionOptions,
      }, projectSession)
      if (selectionSeqRef.current !== seq || !isProjectSessionCurrent(projectSession)) return
      if (!result) return
      setInspectedLanguage(resolveWritingLanguage(project.novelConfig.writingLanguage))
      setSplitDone(false)
      setSplitError('')
      setImportNotice('')
      setInspection(null)
      setAuthorPreview(null)
      setAuthorPreviewLoading(false)
      setSelectionPreparation(null)
      setSelectionPreparedOptions(null)
      setSelectionInspectionId('')
      setSelectionProjectLeaseId('')
      if (purpose === 'author-manuscript' && result.success && result.inspection) {
        setAuthorPreviewLoading(true)
        setInspection(result.inspection)
        setSplitDone(true)
      } else if (purpose === 'reference' && result.success && result.preparation) {
        const prepared = result.preparation
        setSelectionPreparation(prepared)
        setSelectionPreparedOptions(selectionOptions)
        setSelectionInspectionId(result.inspection?.inspectionId ?? '')
        setSelectionProjectLeaseId(projectSession.leaseId)
        const preparedRun = prepared.run
        const chapterCount = preparedRun?.totalChapters
          ?? prepared.newChapterNumbers.length
          + prepared.duplicateChapterNumbers.length
          + prepared.conflictChapterNumbers.length
        const baseInspection = prepared.inspection ?? {
          inspectionId: runId,
          purpose,
          sourceCount: preparedRun?.sourceDisplay.length ?? 0,
          sourceDisplayNames: preparedRun?.sourceDisplay.map(source => source.displayName) ?? [],
          chapterCount,
          totalWords: preparedRun?.manifestWordCount ?? 0,
          totalBytes: preparedRun?.totalContentSize ?? 0,
          preview: [],
          previewRemaining: chapterCount,
        }
        const hasFilteredChapters = prepared.duplicateChapterNumbers.length > 0
          || prepared.conflictChapterNumbers.length > 0
        setInspection(
          prepared.inspection?.styleSample
            ? prepared.inspection
            : (!hasFilteredChapters && result.inspection?.styleSample
              ? { ...baseInspection, styleSample: result.inspection.styleSample }
              : baseInspection),
        )
        setSplitDone(true)
      } else {
        setSplitError(failureText(errorLocaleForRun(result.locale ?? runLocale, currentInterfaceLocale()), titledFallback(note('拆章失败', 'Could not split chapters.', '章の分割に失敗しました。'), resultFailure(result))))
      }
    } catch (e) {
      if (selectionSeqRef.current !== seq) return
      if (operationSession && !isProjectSessionCurrent(operationSession)) return
      setSplitError(displayedErrorMessage(currentInterfaceLocale(), e))
    } finally {
      if (selectionSeqRef.current === seq) setSplitting(false)
    }
  }, [createProject, intent, locale, moduleOptions, name, purpose, referenceModulesValid, savePath, targetMode])

  const handleSelectFolder = useCallback(async () => {
    const selected = await ipc.invoke('dialog:select-folder', 'project-create')
    if (selected) setSavePath(selected)
  }, [])

  const launchRun = useCallback(async (run: ImportRunSnapshot) => {
    const project = useProjectStore.getState().currentProject
    const projectSession = captureProjectSession(project)
    if (!project || !projectSession) {
      throw authorError(currentInterfaceLocale(), { note: note('当前项目会话已失效，无法启动导入', 'The project session expired, so the import cannot start.', 'プロジェクトのセッションが無効になったため、取り込みを開始できません。') })
    }
    const authorChapterNumbers = run.purpose === 'author-manuscript'
      ? await loadAuthorImportChapterNumbers(run, projectSession, project.path)
      : undefined
    if (!isProjectSessionCurrent(projectSession)) return
    const workflow = createImportWorkflow({
      run,
      projectPath: project.path,
      projectSession,
      executionOwner: randomUUID(),
      authorChapterNumbers,
    })
    void startWorkflow(workflow, false).catch(error => {
      console.error('[ImportNovel] 导入工作流失败:', error)
    })
    if (isProjectSessionCurrent(projectSession)) onClose()
  }, [onClose, startWorkflow])

  const handleNonNewPreparation = useCallback((
    preparation: ImportRunPreparationResult,
    projectSession: ProjectSessionContext,
  ): boolean => {
    if (preparation.classification === 'exact-duplicate') {
      setImportNotice(text(
        '该来源与已完成导入完全一致；未创建任务，也未调用模型。',
        'This source exactly matches a completed import. No task or model call was created.',
        '取り込み済みの内容と完全に一致します。タスクは作成せず、モデルも呼び出していません。',
      ))
      return true
    }
    if (preparation.classification === 'conflict') {
      const chaptersText = preparation.conflictChapterNumbers.join(', ')
      setSplitError(text(
        `以下章节号已有不同参照内容，请先调整编号或拆分文件：${chaptersText}`,
        `These chapter numbers already contain different reference content. Renumber or split them before importing: ${chaptersText}`,
        `次の章番号には別の参考資料があります：${chaptersText}。章番号を直すかファイルを分けてください。`,
      ))
      return true
    }
    if (preparation.classification === 'resumable' && preparation.run) {
      setResumableState(previous => {
        const previousRuns = previous?.projectLeaseId === projectSession.leaseId ? previous.runs : []
        return {
          projectLeaseId: projectSession.leaseId,
          runs: [preparation.run!, ...previousRuns.filter(run => run.id !== preparation.run!.id)],
        }
      })
      setSelectedResumableRunId(preparation.run.id)
      setImportNotice(text(
        '发现同一来源的未完成导入，请选择继续或重新开始。',
        'An unfinished import for this source is available. Continue it or start over.',
        '同じ取り込み元の未完了の取り込みがあります。再開するか、最初からやり直すかを選んでください。',
      ))
      return true
    }
    return false
  }, [text])

  const applyPreparedRunOptionChange = useCallback(async (
    run: ImportRunSnapshot,
    projectSession: ProjectSessionContext,
    desiredOptions: ImportRunModuleOptions,
  ) => {
    const configured = await ipc.invokeWithProjectSession(
      projectSession,
      'db:import-run-configure-options',
      run.id,
      desiredOptions,
      projectSession.projectPath,
    )
    if (!isProjectSessionCurrent(projectSession)) return
    if (!configured.success) {
      throw authorError(currentInterfaceLocale(), resultFailure(configured) ?? { note: note('无法更新导入模块选项', 'Could not update import modules.', '取り込みモジュールの設定を更新できませんでした。') })
    }
    if (configured.preparation && handleNonNewPreparation(configured.preparation, projectSession)) {
      return
    }
    if (!configured.run) {
      throw authorError(currentInterfaceLocale(), resultFailure(configured) ?? { note: note('无法更新导入模块选项', 'Could not update import modules.', '取り込みモジュールの設定を更新できませんでした。') })
    }
    const configuredRun = configured.run
    setResumableState(previous => {
      if (previous?.projectLeaseId !== projectSession.leaseId) return previous
      return {
        ...previous,
        runs: previous.runs.map(item => (item.id === configuredRun.id ? configuredRun : item)),
      }
    })
    await launchRun(configuredRun)
  }, [handleNonNewPreparation, launchRun])

  const applyPreparation = useCallback(async (
    preparation: ImportRunPreparationResult,
    projectSession: ProjectSessionContext,
    consumedRunId?: string,
    desiredOptions?: ImportRunModuleOptions,
  ) => {
    if (consumedRunId) {
      setResumableState(previous => {
        if (previous?.projectLeaseId !== projectSession.leaseId) return previous
        const runs = previous.runs.filter(run => run.id !== consumedRunId)
        return runs.length > 0 ? { ...previous, runs } : null
      })
    }
    if (handleNonNewPreparation(preparation, projectSession)) return
    if (!preparation.run) throw authorError(currentInterfaceLocale(), { note: note('导入运行缺少持久化记录', 'The import run has no persisted record.', '取り込みの実行記録が保存されていません。') })
    const runToLaunch = preparation.run
    if (
      desiredOptions
      && runToLaunch.purpose === 'reference'
      && runToLaunch.stage === 'prepared'
      && optionsDiffer(runToLaunch, desiredOptions)
    ) {
      await applyPreparedRunOptionChange(runToLaunch, projectSession, desiredOptions)
      return
    }
    await launchRun(runToLaunch)
  }, [applyPreparedRunOptionChange, handleNonNewPreparation, launchRun])

  const handleImport = useCallback(async () => {
    if (
      !inspection
      || !referenceModulesValid
      || (purpose === 'author-manuscript' && (!authorPreview || authorPreview.classification === 'conflict'))
      || (purpose === 'reference' && (
        !selectionPreparation
        || currentProject?.sessionLease !== selectionProjectLeaseId
      ))
      || !currentProject
    ) return

    setImporting(true)
    setSplitError('')
    setImportNotice('')
    let operationSession: ProjectSessionContext | null = null
    try {
      const project = useProjectStore.getState().currentProject
      const projectSession = captureProjectSession(project)
      if (!project || !projectSession) throw authorError(currentInterfaceLocale(), { note: note('目标项目缺少有效会话，已拒绝导入', 'The target project has no valid session, so the import was rejected.', 'プロジェクトのセッションが無効なため、取り込みを拒否しました。') })
      operationSession = projectSession

      if (purpose === 'reference') {
        const preparation = selectionPreparation!
        const preparedOptions = selectionPreparedOptions
        const reprepareInspectionId = selectionInspectionId
        setInspection(null)
        setSplitDone(false)
        setSelectionPreparation(null)
        setSelectionPreparedOptions(null)
        setSelectionInspectionId('')
        setSelectionProjectLeaseId('')
        const desiredOptions = userEditedModulesRef.current ? moduleOptions : (preparedOptions ?? moduleOptions)
        const changedModules = preparedOptions !== null && moduleOptionsDiffer(preparedOptions, desiredOptions)
        if (changedModules && preparation.classification === 'resumable' && preparation.run?.stage === 'prepared') {
          await applyPreparedRunOptionChange(preparation.run, projectSession, desiredOptions)
          return
        }
        if (changedModules && preparation.classification !== 'new' && reprepareInspectionId) {
          const reprepared = await ipc.invokeWithProjectSession(
            projectSession,
            'db:import-run-prepare-inspection',
            {
              runId: randomUUID(),
              inspectionId: reprepareInspectionId,
              purpose: 'reference',
              locale,
              ...desiredOptions,
            },
            project.path,
          )
          if (!isProjectSessionCurrent(projectSession)) return
          if (!reprepared.success) {
            throw authorError(currentInterfaceLocale(), resultFailure(reprepared) ?? { note: note('无法创建导入运行', 'Could not create the import run.', '取り込みを作成できませんでした。') })
          }
          await applyPreparation(reprepared.preparation, projectSession)
          return
        }
        await applyPreparation(preparation, projectSession, undefined, desiredOptions)
        return
      }

      const prepareRequest: ImportRunPrepareFromInspectionRequest = {
        runId: randomUUID(),
        inspectionId: inspection.inspectionId,
        purpose,
        locale,
        authorityFingerprint: authorPreview!.authorityFingerprint,
        manifestFingerprint: authorPreview!.manifestFingerprint,
        authorInference,
        skipStyle: !authorModules.style,
        skipGlobal: !authorModules.global,
        skipBlueprints: !authorModules.blueprints,
      }
      const prepared = await ipc.invokeWithProjectSession(
        projectSession,
        'db:import-run-prepare-inspection',
        prepareRequest,
        project.path,
      )
      if (!isProjectSessionCurrent(projectSession)) return
      if (!prepared.success) {
        throw authorError(currentInterfaceLocale(), resultFailure(prepared) ?? { note: note('无法创建导入运行', 'Could not create the import run.', '取り込みを作成できませんでした。') })
      }
      setInspection(null)
      setSplitDone(false)
      const preparation = prepared.preparation
      if (preparation.classification === 'exact-duplicate') {
        setImportNotice(text(
          '这些章节已是相同的权威定稿；未重复发布，也未创建任务。',
          'These chapters already exist as identical authoritative finalized text. Nothing was republished and no task was created.',
          'これらの章は同じ内容で定稿として確定済みです。再公開もタスクの作成も行っていません。',
        ))
        return
      }
      if (preparation.classification === 'conflict') {
        const chaptersText = preparation.conflictChapterNumbers.join(', ')
        setSplitError(text(
          `原稿预览已过期或章节与权威正文冲突：${chaptersText || '请重新预览'}。`,
          `The manuscript preview is stale or conflicts with authoritative text: ${chaptersText || 'preview again'}.`,
          `原稿のプレビューが古いか、章の内容が正式な本文と一致しません（${chaptersText || 'もう一度プレビューしてください'}）。`,
        ))
        return
      }
      if (preparation.classification === 'resumable' && preparation.run) {
        setResumableState(previous => {
          const previousRuns = previous?.projectLeaseId === projectSession.leaseId ? previous.runs : []
          return {
            projectLeaseId: projectSession.leaseId,
            runs: [preparation.run!, ...previousRuns.filter(run => run.id !== preparation.run!.id)],
          }
        })
        setSelectedResumableRunId(preparation.run.id)
        syncedResumableRunIdRef.current = preparation.run.id
        markUserEditedModules(false)
        setAuthorModules(authorModulesFromRun(preparation.run))
        setImportNotice(text(
          '发现同一来源的未完成导入，请选择继续或重新开始。',
          'An unfinished import for this source is available. Continue it or start over.',
          '同じ取り込み元の未完了の取り込みがあります。再開するか、最初からやり直すかを選んでください。',
        ))
        return
      }
      if (!preparation.run) throw authorError(currentInterfaceLocale(), { note: note('导入运行缺少持久化记录', 'The import run has no persisted record.', '取り込みの実行記録が保存されていません。') })
      await launchRun(preparation.run)
    } catch (e) {
      if (operationSession && !isProjectSessionCurrent(operationSession)) return
      console.error('[ImportNovel] 导入失败:', e)
      if (purpose === 'author-manuscript') {
        setInspection(null)
        setAuthorPreview(null)
        setSplitDone(false)
      }
      setSplitError(importFailureText(locale, e))
    } finally {
      setImporting(false)
    }
  }, [
    applyPreparation, applyPreparedRunOptionChange, authorInference, authorModules.blueprints, authorModules.global, authorModules.style,
    authorPreview, currentProject, inspection, launchRun, locale, markUserEditedModules, moduleOptions,
    purpose, referenceModulesValid, selectionInspectionId, selectionPreparation,
    selectionPreparedOptions, selectionProjectLeaseId, text,
  ])

  const handleResume = async () => {
    if (!resumableRun) return
    let resumeConflictNote: AuthorNote | null = null
    if (resumableRun.purpose === 'reference') {
      resumeConflictNote = referenceOptionConflictNote(
        resumableRun,
        intent,
        referenceModulesValid,
        userEditedModulesRef.current,
        optionsDiffer(resumableRun, moduleOptions),
        'resume',
      )
    } else if (resumableRun.purpose === 'author-manuscript') {
      resumeConflictNote = authorResumeConflictNote(
        resumableRun,
        userEditedModulesRef.current,
        authorOptionsDiffer(resumableRun, authorModules),
      )
    }
    if (resumeConflictNote) {
      setSplitError(failureText(currentInterfaceLocale(), { note: resumeConflictNote }))
      return
    }
    if (
      resumableRun.purpose === 'author-manuscript'
      && userEditedModulesRef.current
      && authorOptionsDiffer(resumableRun, authorModules)
      && canApplyAuthorModuleEditsOnResume(resumableRun)
    ) {
      const project = useProjectStore.getState().currentProject
      const projectSession = captureProjectSession(project)
      if (!project || !projectSession) return
      setImporting(true)
      setSplitError('')
      setImportNotice('')
      try {
        await applyPreparedRunOptionChange(
          resumableRun,
          projectSession,
          authorOptionsForSelection(authorModules),
        )
      } catch (error) {
        if (!isProjectSessionCurrent(projectSession)) return
        setSplitError(importFailureText(resumableRun.locale, error))
      } finally {
        setImporting(false)
      }
      return
    }
    const desiredOptions = resumableRun.purpose === 'reference' && userEditedModulesRef.current
      ? moduleOptions
      : undefined
    if (resumableRun.stage === 'parsing') {
      const completed = resumableRun.progressCompleted ?? resumableRun.completedSources ?? 0
      const total = resumableRun.progressTotal ?? resumableRun.totalSources ?? 0
      if (total < 1 || completed !== total) {
        void handleSelectFiles(resumableRun)
        return
      }
      const project = useProjectStore.getState().currentProject
      const projectSession = captureProjectSession(project)
      if (!project || !projectSession) return
      setImporting(true)
      setSplitError('')
      setImportNotice('')
      try {
        const finalizeOptions = desiredOptions && optionsDiffer(resumableRun, desiredOptions)
          ? desiredOptions
          : undefined
        const result = finalizeOptions
          ? await ipc.invokeWithProjectSession(
              projectSession,
              'db:import-run-finalize-parsing',
              resumableRun.id,
              project.path,
              finalizeOptions,
            )
          : await ipc.invokeWithProjectSession(
              projectSession,
              'db:import-run-finalize-parsing',
              resumableRun.id,
              project.path,
            )
        if (!isProjectSessionCurrent(projectSession)) return
        if (!result.success || !result.preparation) throw authorError(currentInterfaceLocale(), resultFailure(result) ?? { note: note('无法完成已解析的导入，请重试。', 'Could not finalize the parsed import. Please try again.', '解析済みの取り込みを完了できませんでした。もう一度お試しください。') })
        await applyPreparation(result.preparation, projectSession, resumableRun.id, desiredOptions)
      } catch (error) {
        if (!isProjectSessionCurrent(projectSession)) return
        setSplitError(importFailureText(resumableRun.locale, error))
      } finally {
        setImporting(false)
      }
      return
    }
    if (
      desiredOptions
      && resumableRun.stage === 'prepared'
      && resumableRun.status === 'ready'
      && optionsDiffer(resumableRun, desiredOptions)
    ) {
      const project = useProjectStore.getState().currentProject
      const projectSession = captureProjectSession(project)
      if (!project || !projectSession) return
      setImporting(true)
      setSplitError('')
      setImportNotice('')
      try {
        await applyPreparedRunOptionChange(resumableRun, projectSession, desiredOptions)
      } catch (error) {
        if (!isProjectSessionCurrent(projectSession)) return
        setSplitError(importFailureText(resumableRun.locale, error))
      } finally {
        setImporting(false)
      }
      return
    }
    await launchRun(resumableRun)
  }

  const handleRestart = async () => {
    if (!resumableRun) return
    const restartConflictNote = resumableRun.purpose === 'reference'
      ? referenceOptionConflictNote(
          resumableRun,
          intent,
          referenceModulesValid,
          userEditedModulesRef.current,
          false,
          'restart',
        )
      : null
    if (restartConflictNote) {
      setSplitError(failureText(currentInterfaceLocale(), { note: restartConflictNote }))
      return
    }
    const project = useProjectStore.getState().currentProject
    const session = captureProjectSession(project)
    if (!project || !session) return
    setImporting(true)
    setSplitError('')
    try {
      let restartOptions: ImportRunModuleOptions | undefined
      if (resumableRun.purpose === 'reference') {
        if (userEditedModulesRef.current) {
          restartOptions = moduleOptions
        } else if (resumableRun.styleOnly || resumableRun.referenceIsolated) {
          restartOptions = persistedReferenceOptionsOf(resumableRun)
        }
      }
      const result = restartOptions
        ? await ipc.invokeWithProjectSession(
            session,
            'db:import-run-restart',
            resumableRun.id,
            randomUUID(),
            project.path,
            restartOptions,
          )
        : await ipc.invokeWithProjectSession(
            session,
            'db:import-run-restart',
            resumableRun.id,
            randomUUID(),
            project.path,
          )
      if (!isProjectSessionCurrent(session)) return
      if (!result.success || !result.run) throw authorError(currentInterfaceLocale(), resultFailure(result) ?? { note: note('无法重新开始导入', 'Could not restart the import.', '取り込みをやり直せませんでした。') })
      if (result.run.stage === 'parsing') {
        const restartedRun = result.run
        syncedResumableRunIdRef.current = restartedRun.id
        markUserEditedModules(false)
        setResumableState(previous => {
          const previousRuns = previous?.projectLeaseId === session.leaseId ? previous.runs : []
          return {
            projectLeaseId: session.leaseId,
            runs: [restartedRun, ...previousRuns.filter(run => (
              run.id !== resumableRun.id && run.id !== restartedRun.id
            ))],
          }
        })
        setSelectedResumableRunId(restartedRun.id)
        await handleSelectFiles(restartedRun)
        if (!isProjectSessionCurrent(session)) return
        return
      }
      await launchRun(result.run)
    } catch (error) {
      if (!isProjectSessionCurrent(session)) return
      setSplitError(importFailureText(resumableRun.locale, error))
    } finally {
      setImporting(false)
    }
  }

  const authorNewChapters = purpose === 'author-manuscript' && splitDone && !authorPreviewLoading && authorPreview?.classification === 'ready'
    ? authorPreview.newChapterNumbers.length
    : null
  const styleSampleActive = purpose === 'reference' && (moduleOptions.styleOnly === true || moduleOptions.skipStyle !== true)
  const preparedModulesChanged = Boolean(
    selectionPreparedOptions && moduleOptionsDiffer(selectionPreparedOptions, moduleOptions),
  )
  const effectiveStyleSample = styleSampleActive
    && !(preparedModulesChanged && (selectionPreparation?.duplicateChapterNumbers.length ?? 0) > 0)
    ? inspection?.styleSample
    : undefined
  const writingLanguage = resolveWritingLanguage(currentProject?.novelConfig.writingLanguage)
  const costEstimate = purpose === 'reference' && splitDone && inspection && referenceModulesValid
    ? estimateImportCost(inspection.totalWords, inspection.chapterCount, {
      ...moduleOptions,
      writingLanguage,
      ...(effectiveStyleSample ? { styleSample: effectiveStyleSample } : {}),
    })
    : null

  let dialogDescription: string
  if (intent === 'style-only') {
    dialogDescription = text(
      '按分位抽取最多 5 个有效样章提取可迁移文风与节奏，仅调用 1 次模型，提取后先预览确认再写入本书文风，不写知识库、大纲或蓝图。',
      'Samples up to 5 qualified chapters in 1 model call to extract transferable craft. Preview and confirm before applying to writing style.',
      '有効な章を最大5章まで抽出して1回だけ文体を分析します。確認後に適用でき、ナレッジベース・設定・ブループリントには書き込みません。',
    )
  } else if (intent === 'reference-decompose') {
    dialogDescription = text(
      '选择参考小说文件，按需勾选结构拆解、文风提取、蓝图反推或知识查阅；结果隔离保存在档案中，确认前不写入本书。',
      'Select reference novel files and choose structure analysis, style extraction, blueprint samples, or knowledge indexing. Results stay isolated until copied.',
      '参考小説のファイルを選び、構成分析・文体抽出・ブループリント見本・検索索引を必要に応じて選択できます。結果は隔離保存されます。',
    )
  } else {
    dialogDescription = text(
      '选择我的原稿文件，按章节号导入为当前项目的不可变权威定稿；不会进入参考语料或触发仿写拆解。',
      'Select manuscript files to import by chapter number as immutable authoritative finalized text in the current project. They are not added to the reference corpus or imitation analysis.',
      '自分の原稿ファイルを選ぶと、章番号順に現在のプロジェクトの変更できない正式な定稿として取り込みます。参考資料には加えず、模倣のための分析も行いません。',
    )
  }
  const primaryActionLabel = formatImportPrimaryAction({
    importing,
    purpose,
    targetMode,
    intent,
    chapterCount: inspection?.chapterCount ?? 0,
    text,
  })
  const authorConfirmationSummary = describeAuthorConfirmation(authorPreviewLoading, authorPreview, text)
  const authorInferenceLabels = formatAuthorInferenceLabels(authorModules, text)

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent style={{ width: 'calc(100vw - 48px)', maxWidth: 600, maxHeight: 'calc(100vh - 32px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <DialogHeader style={{ flexDirection: 'column', gap: 2, paddingRight: 56, flexShrink: 0 }}>
          <DialogTitle className="flex items-center gap-2">
            <FileUp size={18} className="text-[var(--accent)]" />
            {purpose === 'reference'
              ? text('小说拆解与仿写', 'Novel analysis and style study', '小説の分析と模倣')
              : text('导入作者原稿', 'Import author manuscript', '作者原稿を取り込む')}
          </DialogTitle>
          <DialogDescription>{dialogDescription}</DialogDescription>
        </DialogHeader>

        <div className="px-5 py-4 space-y-4 flex-1 min-h-0 overflow-y-auto">
          <ImportIntentPicker
            intent={intent}
            referenceModules={referenceModules}
            authorModules={authorModules}
            inspectedChapterCount={inspection?.chapterCount}
            onChangeIntent={changeIntent}
            onChangeReferenceModules={changeReferenceModules}
            onChangeAuthorModules={changeAuthorModules}
          />

          <div>
            <Label>{text('导入目标', 'Import destination', '取り込み先')}</Label>
            <div className="grid grid-cols-2 gap-2" role="group" aria-label={text('导入目标', 'Import destination', '取り込み先')}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-pressed={targetMode === 'new'}
                data-testid="import-target-new"
                disabled={purpose === 'author-manuscript'}
                onClick={() => {
                  selectionSeqRef.current += 1
                  setSplitting(false)
                  setTargetMode('new')
                  setInspection(null)
                  setAuthorPreview(null)
                  setAuthorPreviewLoading(false)
                  setSelectionPreparation(null)
                  setSelectionPreparedOptions(null)
                  setSelectionInspectionId('')
                  setSelectionProjectLeaseId('')
                  setSplitDone(false)
                }}
              >
                {targetMode === 'new' && <Check aria-hidden />}
                {text('创建新项目', 'Create new project', 'プロジェクトを新規作成')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-pressed={targetMode === 'current'}
                data-testid="import-target-current"
                disabled={!currentProject}
                onClick={() => {
                  selectionSeqRef.current += 1
                  setSplitting(false)
                  setTargetMode('current')
                  setInspection(null)
                  setAuthorPreview(null)
                  setAuthorPreviewLoading(false)
                  setSelectionPreparation(null)
                  setSelectionPreparedOptions(null)
                  setSelectionInspectionId('')
                  setSelectionProjectLeaseId('')
                  setSplitDone(false)
                  if (resumableRun && !userEditedModulesRef.current && syncedResumableRunIdRef.current !== resumableRun.id) {
                    syncFromResumableRun(resumableRun)
                  }
                }}
              >
                {targetMode === 'current' && <Check aria-hidden />}
                {text('导入当前项目', 'Import into current project', '現在のプロジェクトに取り込む')}
              </Button>
            </div>
            {targetMode === 'current' && currentProject && (
              <div className="mt-2 text-xs" style={{ color: 'var(--ink-2)' }} data-testid="import-current-project-name">
                {text(`当前项目：${currentProject.name}`, `Current project: ${currentProject.name}`, `現在のプロジェクト：${currentProject.name}`)}
              </div>
            )}
            {purpose === 'author-manuscript' && !currentProject && (
              <div className="mt-2 text-xs" style={{ color: 'var(--danger)' }}>
                {text('请先打开或创建项目，再导入我的原稿。', 'Open or create a project before importing your manuscript.', '自分の原稿を取り込むには、先にプロジェクトを開くか、新規作成してください。')}
              </div>
            )}
          </div>

          {targetMode === 'current' && resumableRun && (
            <div className="import-resumable-box" data-testid="import-resumable-run">
              <div className="flex items-center gap-2 text-xs font-medium">
                <RotateCcw size={14} />
                {text('可继续的导入', 'Resumable imports', '再開できる取り込み')}
              </div>
              <div className="space-y-1" data-testid="import-resumable-runs">
                {resumableRuns.map(run => (
                  <Button
                    key={run.id}
                    type="button"
                    size="sm"
                    variant="secondary"
                    aria-pressed={run.id === resumableRun.id}
                    className="w-full"
                    data-testid={`import-resumable-choice-${run.id}`}
                    onClick={() => selectResumableRun(run)}
                  >
                    {run.id === resumableRun.id && <Check aria-hidden />}
                    <span className="min-w-0 flex-1 truncate text-left">{resumableRunLabel(run)}</span>
                    <span>{runProgress(run).completed}/{runProgress(run).total}</span>
                  </Button>
                ))}
              </div>
              <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
                {text(
                  `阶段：${resumableStage}；进度：${runProgress(resumableRun).completed}/${runProgress(resumableRun).total}${resumableFailure ? `；上次失败：${resumableFailure}` : ''}`,
                  `Stage: ${resumableStage}; progress: ${runProgress(resumableRun).completed}/${runProgress(resumableRun).total}${resumableFailure ? ` — ${resumableFailure}` : ''}`,
                  `工程：${resumableStage}、進捗：${runProgress(resumableRun).completed}/${runProgress(resumableRun).total}${resumableFailure ? `、前回のエラー：${resumableFailure}` : ''}`,
                )}
              </div>
              {resumableRun.stage === 'parsing' && (resumableRun.unfinishedSourceDisplay?.length ?? 0) > 0 && (
                <div className="text-xs" style={{ color: 'var(--ink-2)' }} data-testid="import-unfinished-sources">
                  {text(
                    `需要重新选择：${resumableRun.unfinishedSourceDisplay!.map(source => source.displayName).join('、')}`,
                    `Re-select required: ${resumableRun.unfinishedSourceDisplay!.map(source => source.displayName).join(', ')}`,
                    `選び直すファイル：${resumableRun.unfinishedSourceDisplay!.map(source => source.displayName).join('、')}`,
                  )}
                </div>
              )}
              {resumableRun.purpose === 'author-manuscript' && (
                <div className="text-xs" style={{ color: 'var(--ink-2)' }} data-testid="author-import-continue-guidance">
                  {text(
                    '权威定稿已绑定当前运行，请继续同一导入完成发布与连续性更新。',
                    'The finalized manuscript is bound to this run. Continue the same import to finish publication and continuity updates.',
                    '正式な定稿は現在の実行に紐付いています。同じ取り込みを再開して、公開と整合性情報の更新を完了してください。',
                  )}
                </div>
              )}
              {isLegacyReferenceRun && (
                <div className="text-xs" style={{ color: 'var(--ink-2)' }} data-testid="import-legacy-checkpoint-note">
                  {text(
                    '该历史任务创建于旧版本，将继续按原方式补全空设定。',
                    'Legacy checkpoint: resumes with its original fill-empty behavior.',
                    '旧バージョンで作成された履歴タスクです。元の空欄補完方式のまま再開します。',
                  )}
                </div>
              )}
              {resumableResumeConflictReason && (
                <div className="text-xs" role="alert" style={{ color: 'var(--danger)' }} data-testid="import-resumable-option-conflict">
                  {resumableResumeConflictReason}
                </div>
              )}
              <div className="flex gap-2">
                <Button variant="primary" type="button" size="sm" onClick={handleResume} disabled={importing || resumableRunIsActive || Boolean(resumableResumeConflictReason)}>
                  {text('继续导入', 'Continue import', '取り込みを再開')}
                </Button>
                {resumableRunCanRestart && (
                  <Button type="button" size="sm" variant="secondary" onClick={handleRestart} disabled={importing || resumableRunIsActive || Boolean(resumableRestartConflictReason)}>
                    <RotateCcw size={13} />
                    {text('重新开始', 'Start over', '最初からやり直す')}
                  </Button>
                )}
              </div>
            </div>
          )}

          <div>
            <Label>{purpose === 'reference'
              ? text('选择参考小说文件', 'Reference novel files', '参考小説のファイルを選択')
              : text('选择我的原稿文件', 'My manuscript files', '自分の原稿ファイルを選択')}</Label>
            <div className="flex gap-2">
              <div
                className="flex-1 flex items-center gap-2 px-3 py-2 rounded-lg text-xs truncate"
                style={{
                  backgroundColor: 'var(--sunken)',
                  border: '1px solid var(--rule-strong)',
                  color: inspection ? 'var(--ink)' : 'var(--ink-3)',
                }}
              >
                <BookOpen size={14} style={{ flexShrink: 0 }} />
                {inspection
                  ? text(`${inspection.sourceCount} 个文件已选择`, `${inspection.sourceCount} ${pluralEn(inspection.sourceCount, 'file')} selected`, `${inspection.sourceCount}件のファイルを選択済み`)
                  : text('支持 .txt / .md / .epub 文件（单个或多个）', 'Supports one or more .txt / .md / .epub files', '.txt / .md / .epub ファイルに対応（複数選択可）')}
              </div>
              <Button
                data-testid="import-source-choose"
                variant="secondary"
                size="sm"
                onClick={() => { void handleSelectFiles() }}
                disabled={splitting || (purpose === 'reference' && !referenceModulesValid)}
              >
                <FolderOpen size={14} />
                {text('选择', 'Choose', '選択')}
              </Button>
            </div>
          </div>

          {splitting && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs"
              style={{ backgroundColor: 'var(--sunken)', color: 'var(--ink-2)' }}>
              <div className="animate-spin w-3 h-3 border-2 border-current border-t-transparent rounded-full" />
              {purpose === 'reference'
                ? text('正在拆章并准备结构拆解...', 'Splitting chapters and preparing analysis...', '章に分割し、構成の分析を準備しています。')
                : text('正在拆章并核对权威正文连续性...', 'Splitting chapters and checking authoritative continuity...', '章に分割し、正式な本文との連続性を確認しています。')}
            </div>
          )}

          {splitError && (
            <div className="import-error-box">
              <AlertTriangle size={14} />
              {splitError}
            </div>
          )}

          {importNotice && (
            <div
              className="px-3 py-2 rounded-lg text-xs"
              style={{ backgroundColor: 'var(--sunken)', color: 'var(--ink-2)' }}
              data-testid="import-classification-notice"
            >
              {importNotice}
            </div>
          )}

          {splitDone && inspection && (
            <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--rule-strong)' }}>
              <div className="flex items-center gap-4 px-3 py-2" style={{ backgroundColor: 'var(--sunken)' }}>
                <span className="text-xs font-medium" style={{ color: 'var(--ink)' }}>
                  {text(`共 ${inspection.chapterCount} 章`, `${inspection.chapterCount} ${pluralEn(inspection.chapterCount, 'chapter')}`, `全${inspection.chapterCount}章`)}
                </span>
                <span className="text-xs" style={{ color: 'var(--ink-3)' }}>
                  {draftUnits.amount(inspection.totalWords)}
                </span>
                <span className="text-xs" style={{ color: 'var(--ink-3)' }}>
                  {text(
                    `平均每章 ${draftUnits.amount(Math.round(inspection.totalWords / inspection.chapterCount))}`,
                    `Average ${draftUnits.amount(Math.round(inspection.totalWords / inspection.chapterCount))}/chapter`,
                    `平均${draftUnits.amount(Math.round(inspection.totalWords / inspection.chapterCount))}/章`,
                  )}
                </span>
              </div>
              <div className="px-3 py-2 space-y-1" style={{ maxHeight: '160px', overflowY: 'auto' }}>
                {(purpose === 'author-manuscript' && authorPreview
                  ? authorPreview.chapters
                  : inspection.preview).map((ch) => {
                  let authorLabel = ''
                  if (purpose === 'author-manuscript' && 'disposition' in ch) {
                    if (ch.disposition === 'new') authorLabel = text('目标：权威正文章节 / 定稿', 'Target: authoritative manuscript / finalized', '取り込み先：正式な本文（定稿）')
                    else if (ch.disposition === 'duplicate') authorLabel = text('相同定稿（跳过）', 'Identical finalized text (skip)', '同じ定稿（スキップ）')
                    else authorLabel = text('冲突（阻止）', 'Conflict (blocked)', '競合（取り込み不可）')
                  }
                  let refLabel = ''
                  if (purpose === 'reference' && 'targetStatus' in ch && ch.targetStatus) {
                    if (ch.targetStatus === 'new') refLabel = text('新增', 'New', '新規')
                    else if (ch.targetStatus === 'duplicate') refLabel = text('重复', 'Duplicate', '重複')
                    else refLabel = text('冲突', 'Conflict', '競合')
                  }
                  return (
                    <div key={ch.number} className="flex items-center justify-between text-xs">
                      <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink-2)' }}>
                        {text(`第${ch.number}章 ${ch.title}`, `Chapter ${ch.number} ${ch.title}`, `第${ch.number}章 ${ch.title}`)}
                      </span>
                      <span className="flex items-center gap-2" style={{ color: 'var(--ink-3)' }}>
                        <span>{draftUnits.amount(ch.wordCount)}</span>
                        {authorLabel && <span data-testid={`author-preview-target-${ch.number}`}>{authorLabel}</span>}
                        {refLabel && (
                          <span style={{ color: 'var(--ink-2)' }} data-testid={`import-preview-status-${ch.number}`}>
                            {refLabel}
                          </span>
                        )}
                      </span>
                    </div>
                  )
                })}
                {purpose === 'reference' && inspection.previewRemaining > 0 && (
                  <div className="text-xs text-center py-1" style={{ color: 'var(--ink-3)' }} data-testid="import-preview-summary">
                    {text(
                      `已显示 ${inspection.preview.length}/${inspection.chapterCount}；剩余 ${inspection.previewRemaining} 章`,
                      `Showing ${inspection.preview.length} of ${inspection.chapterCount}; ${inspection.previewRemaining} remaining`,
                      `${inspection.preview.length}/${inspection.chapterCount}章を表示、残り${inspection.previewRemaining}章`,
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {purpose === 'author-manuscript' && splitDone && inspection && (
            <div className="rounded-lg px-3 py-2 text-xs" style={{ backgroundColor: 'var(--sunken)' }} data-testid="author-import-confirmation-summary">
              {authorConfirmationSummary}
            </div>
          )}

          {targetMode === 'new' && (
            <>
              <div>
                <Label>{text('新项目名称', 'New project name', '新しいプロジェクト名')}</Label>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={text('拆解后创建的新项目名称', 'Name for the analyzed project', '分析後に作成するプロジェクトの名前')}
                />
              </div>

              <div>
                <Label>{text('保存位置', 'Save location', '保存先')}</Label>
                <div className="flex gap-2">
                  <Input
                    value={savePath?.displayName ?? ''}
                    readOnly
                    placeholder={text('选择项目保存目录', 'Choose a project folder', 'プロジェクトの保存先フォルダーを選択')}
                    className="flex-1"
                  />
                  <Button variant="secondary" size="sm" onClick={handleSelectFolder}>
                    <FolderOpen size={14} />
                    {text('选择', 'Choose', '選択')}
                  </Button>
                </div>
              </div>
            </>
          )}

          <ImportCostSummary
            authorNewChapters={authorNewChapters}
            authorInference={authorInference}
            authorInferenceLabels={authorInferenceLabels}
            costEstimate={costEstimate}
            styleSample={effectiveStyleSample}
          />
        </div>

        <DialogFooter style={{ justifyContent: 'space-between' }}>
          <Button variant="text" size="sm" onClick={onClose}>{text('取消', 'Cancel', 'キャンセル')}</Button>
          <Button
            variant="primary"
            size="sm"
            onClick={handleImport}
            disabled={
              importing
              || !inspection
              || !referenceModulesValid
              || authorPreviewLoading
              || (purpose === 'author-manuscript' && (!authorPreview || authorPreview.classification === 'conflict'))
              || (purpose === 'reference' && (
                !selectionPreparation
                || currentProject?.sessionLease !== selectionProjectLeaseId
              ))
              || !currentProject
            }
          >
            <FileUp size={14} />
            {primaryActionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
