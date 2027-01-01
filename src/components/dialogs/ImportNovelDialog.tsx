import type { ProjectDirectoryGrant } from '../../shared/ipc-channels'
import { useState, useCallback, useEffect, useId, useMemo, useRef } from 'react'
import { Check, LoaderCircle, RotateCcw } from 'lucide-react'
import { useProjectStore } from '../../stores/project-store'
import { useLLMStore } from '../../stores/llm-store'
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
import type { AuthorImportChoice, AuthorImportAction, AuthorImportDecision, AuthorManuscriptImportPreview } from '../../shared/author-manuscript-import'
import { AuthorImportChoices } from './AuthorImportChoices'
import {
  createImportWorkflow,
  estimateImportCost,
  loadAuthorImportChapterNumbers,
} from '../../services/workflows/import-workflow'
import { resolveBlueprintModelBatchProfile } from '../../services/workflows/blueprint-inference-task'
import { Button } from '../ui/Button'
import { Notice } from '../ui/Notice'
import { SegmentedControl, type SegmentOption } from '../ui/SegmentedControl'
import { InkDialog } from '../stage/InkDialog'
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
import {
  AuthorModulesRow,
  ImportIntentStep,
  ImportStyleSampleNote,
  ReferenceModulesList,
} from './ImportIntentPicker'
import {
  authorModulesFromRun,
  authorOptionsForSelection,
  describeAuthorConfirmation,
  formatAuthorInferenceLabels,
  formatImportPrimaryAction,
  formatReferenceWorkloadLine,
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

type DialogStep = 'intent' | 'configure'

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
  const llmModels = useLLMStore((s) => s.models)
  const defaultModelId = useLLMStore((s) => s.defaultModelId)
  const stageModelIds = useLLMStore((s) => s.stageModelIds)
  const importNovelResumeRequest = useLayoutStore((s) => s.importNovelResumeRequest)
  const startWorkflow = useWorkflowStore((s) => s.startWorkflow)
  const activeWorkflows = useWorkflowStore((s) => s.activeRuns)
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.locale)
  const [inspectedLanguage, setInspectedLanguage] = useState<WritingLanguage>()
  const draftUnits = useDraftUnits(inspectedLanguage)
  const ids = { name: useId(), folder: useId() }

  const [step, setStep] = useState<DialogStep>('intent')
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
  const [decisions, setDecisions] = useState<AuthorImportDecision[]>([])
  const [materialError, setMaterialError] = useState<number | null>(null)
  const [savingMaterial, setSavingMaterial] = useState(false)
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
      setStep(importNovelResumeRequest ? 'configure' : 'intent')
    } else {
      setSplitting(false)
      setAppliedResumeRequest(null)
      setUserEditedModules(false)
      setStep('intent')
    }
  }
  if (selectionProjectLeaseId && purpose === 'author-manuscript' && (!open || selectionProjectLeaseId !== currentProject?.sessionLease)) {
    setSelectionProjectLeaseId('')
    setInspection(null)
    setAuthorPreview(null)
    setAuthorPreviewLoading(false)
    setSplitDone(false)
    setSplitError('')
    setImportNotice('')
  }
  if (open && importNovelResumeRequest && appliedResumeRequest !== importNovelResumeRequest) {
    setAppliedResumeRequest(importNovelResumeRequest)
    setStep('configure')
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
      decisions,
    ).then(preview => {
      if (!active || !isProjectSessionCurrent(session)) return
      setAuthorPreview(preview)
      setSplitError('')
      if (preview.classification === 'conflict' && !preview.requiresDecision) {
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
  }, [currentProject, decisions, inspection, locale, purpose, targetMode, text])

  const changeDecision = (choice: AuthorImportChoice, action?: AuthorImportAction) => {
    const starts = authorPreview?.choices?.filter(item => item.kind === 'start' && item.sourceIndex === choice.sourceIndex)
    const available = new Map(authorPreview?.choices?.map(item => [item.id, item.actions]))
    const next = decisions.filter(item => item.id !== choice.id && available.get(item.id)?.includes(item.action) && (
      choice.kind !== 'start' || !starts?.some(start => start.id === item.id)
    ))
    if (action) next.push({ id: choice.id, action })
    setAuthorPreviewLoading(true)
    setMaterialError(null)
    setAuthorPreview(preview => preview && ({
      ...preview,
      choices: preview.choices?.map(item => item.id === choice.id ? { ...item, selected: action } : item),
    }))
    setDecisions(next)
  }

  const saveMaterial = async (id: number) => {
    const session = captureProjectSession(currentProject)
    if (!currentProject || !session || !inspection || !authorPreview?.selectionToken || savingMaterial || authorPreviewLoading) return
    const seq = selectionSeqRef.current
    setSavingMaterial(true)
    let saved = false
    try {
      const result = await ipc.invokeWithProjectSession(session, 'db:import-run-save-material', {
        inspectionId: inspection.inspectionId, selectionToken: authorPreview.selectionToken, id,
      }, currentProject.path)
      saved = result.success
    } catch {
      saved = false
    } finally {
      setSavingMaterial(false)
      if (seq === selectionSeqRef.current && isProjectSessionCurrent(session)) {
        setMaterialError(saved ? null : id)
        setAuthorPreviewLoading(true)
        setDecisions([...decisions])
      }
    }
  }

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
      setTargetMode(currentProject ? 'current' : 'new')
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
    if (!currentProject) setTargetMode('new')
    if (step !== 'intent' || targetMode === 'current') {
      markUserEditedModules(true)
    }
    setIntent(nextIntent)
    resetSelection()
  }, [currentProject, intent, markUserEditedModules, resetSelection, resumableState, selectResumableRun, step, targetMode])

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
        if (!name.trim() || !savePath) throw authorError(currentInterfaceLocale(), { note: note('请先填写作品名称和保存位置，再选择小说文件。', 'Enter the new book name and save location before choosing novel files.', '先に新しい作品の名前と保存場所を入力してから、小説ファイルを選んでください。') })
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
      if (!project || !projectSession) throw authorError(currentInterfaceLocale(), { note: note('目标作品缺少有效会话，已拒绝读取小说文件。', 'The target book has no valid session, so the novel files were not read.', '作品のセッションが無効なため、小説ファイルを読み込みませんでした。') })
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
        setSelectionProjectLeaseId(projectSession.leaseId)
        setDecisions([])
        setMaterialError(null)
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
        const message = failureText(
          errorLocaleForRun(result.locale ?? runLocale, currentInterfaceLocale()),
          titledFallback(note('拆章失败', 'Could not split chapters.', '章の分割に失敗しました。'), resultFailure(result)),
        )
        setSplitError(result.displayName ? result.displayName + ' · ' + message : message)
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
      throw authorError(currentInterfaceLocale(), { note: note('当前作品会话已失效，无法启动导入', 'The book session expired, so the import cannot start.', '作品のセッションが無効になったため、取り込みを開始できません。') })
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
        `以下章节号已有不同参考资料，请先调整编号或拆分文件：${chaptersText}`,
        `These chapter numbers already contain different reference material. Renumber or split them before importing: ${chaptersText}`,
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

  const pendingMaterial = authorPreview?.choices?.some(choice => choice.selected === 'material' && !choice.savedName)
  const savedNames = authorPreview?.choices?.map(choice => choice.savedName).filter(Boolean).join('、')
  const materialReceipt = savedNames ? text(
    `已转存「${savedNames}」，可在「知识库」的「创作资料」中取回全文`,
    `Saved “${savedNames}”. Retrieve the full text in Knowledge base → Planning material.`,
    `「${savedNames}」を保存しました。「ナレッジベース」の「創作資料」で全文を確認できます`,
  ) : ''
  const authorBlocked = !authorPreview || authorPreviewLoading || savingMaterial || authorPreview.requiresDecision
    || pendingMaterial || !authorPreview.chapterCount || authorPreview.classification === 'conflict'
  const handleImport = useCallback(async () => {
    if (
      !inspection
      || !referenceModulesValid
      || (purpose === 'author-manuscript' && authorBlocked)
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
      if (!project || !projectSession) throw authorError(currentInterfaceLocale(), { note: note('目标作品缺少有效会话，已拒绝导入', 'The target book has no valid session, so the import was rejected.', '作品のセッションが無効なため、取り込みを拒否しました。') })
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
        selectionToken: authorPreview!.selectionToken,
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
          '这些章节已是相同的定稿；未重复发布，也未创建任务。',
          'These chapters already exist as identical finalized text. Nothing was republished and no task was created.',
          'これらの章は同じ内容で定稿済みです。再公開もタスクの作成も行っていません。',
        ))
        return
      }
      if (preparation.classification === 'conflict') {
        setImportNotice(materialReceipt)
        const chaptersText = preparation.conflictChapterNumbers.join(', ')
        setSplitError(text(
          `原稿预览已过期或章节与现有定稿冲突：${chaptersText || '请重新预览'}。`,
          `The manuscript preview is stale or conflicts with finalized chapters: ${chaptersText || 'preview again'}.`,
          `原稿のプレビューが古いか、章の内容が既存の定稿と一致しません（${chaptersText || 'もう一度プレビューしてください'}）。`,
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
        setImportNotice(materialReceipt)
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
    authorBlocked, authorPreview, currentProject, inspection, launchRun, locale, markUserEditedModules, materialReceipt, moduleOptions,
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

  const authorNewChapters = purpose === 'author-manuscript' && splitDone && !authorBlocked && authorPreview?.classification === 'ready'
    ? authorPreview.newChapterNumbers.length
    : null
  const styleSampleActive = purpose === 'reference' && (moduleOptions.styleOnly === true || moduleOptions.skipStyle !== true)
  const preparedModulesChanged = Boolean(
    selectionPreparedOptions && moduleOptionsDiffer(selectionPreparedOptions, moduleOptions),
  )
  const effectiveStyleSample = styleSampleActive && !preparedModulesChanged
    ? inspection?.styleSample
    : undefined
  const destinationWritingLanguage = targetMode === 'new'
    ? resolveWritingLanguage(locale)
    : resolveWritingLanguage(currentProject?.novelConfig?.writingLanguage)
  const destinationCreativeStrategy = targetMode === 'new'
    ? undefined
    : currentProject?.novelConfig?.creativeStrategy
  const blueprintBatchSize = useMemo(
    () => resolveBlueprintModelBatchProfile(undefined, {
      operation: 'import-blueprints',
      writingLanguage: destinationWritingLanguage,
      creativeStrategy: destinationCreativeStrategy,
      modelState: { models: llmModels, defaultModelId, stageModelIds },
    }).initialBatchSize,
    [defaultModelId, destinationCreativeStrategy, destinationWritingLanguage, llmModels, stageModelIds],
  )
  const costEstimate = purpose === 'reference' && splitDone && inspection && referenceModulesValid
    ? estimateImportCost(inspection.totalWords, inspection.chapterCount, {
      ...moduleOptions,
      writingLanguage: destinationWritingLanguage,
      blueprintBatchSize,
      ...(effectiveStyleSample ? { styleSample: effectiveStyleSample } : {}),
    })
    : null

  const manuscript = purpose === 'author-manuscript' && inspection ? authorPreview : null
  const chapterCount = manuscript?.chapterCount ?? inspection?.chapterCount ?? 0
  const totalWords = manuscript?.chapters.reduce((sum, ch) => sum + ch.wordCount, 0) ?? inspection?.totalWords ?? 0
  const primaryActionLabel = formatImportPrimaryAction({
    importing,
    purpose,
    intent,
    chapterCount,
    text,
  })
  const authorConfirmationSummary = describeAuthorConfirmation(authorPreviewLoading, authorPreview, text)
  const authorInferenceLabels = formatAuthorInferenceLabels(authorModules, text)
  const referenceWorkloadLine = formatReferenceWorkloadLine(costEstimate, text)

  const targetOptions: readonly SegmentOption<'new' | 'current'>[] = [
    { value: 'new', label: text('新建作品', 'New book', '新規作品'), disabled: savingMaterial || importing, testId: 'import-target-new' },
    { value: 'current', label: text('当前作品', 'Current book', '現在の作品'), disabled: !currentProject || savingMaterial || importing, testId: 'import-target-current' },
  ]

  const handleTargetChange = (nextTarget: 'new' | 'current') => {
    if (nextTarget === targetMode) return
    selectionSeqRef.current += 1
    setSplitting(false)
    setTargetMode(nextTarget)
    resetSelection()
    if (nextTarget === 'current' && resumableRun && !userEditedModulesRef.current && syncedResumableRunIdRef.current !== resumableRun.id) {
      syncFromResumableRun(resumableRun)
    }
  }

  let dialogTitle: string
  if (step === 'intent') {
    dialogTitle = text('小说拆解与仿写', 'Novel analysis and style study', '小説の分析と模倣')
  } else if (intent === 'style-only') {
    dialogTitle = text('只学文风', 'Learn writing style', '文体だけ学ぶ')
  } else if (intent === 'reference-decompose') {
    dialogTitle = text('拆解参考书', 'Decompose reference book', '参考書を分析')
  } else {
    dialogTitle = text('导入我的原稿', 'Import my manuscript', '自分の原稿を取り込む')
  }

  const dialogDescription = step === 'intent'
    ? text(
      '结构拆解、文风提取、蓝图反推，或导入你自己的原稿继续写。',
      'Study style, break down a reference novel, or import your own manuscript to keep writing.',
      '構成分析、文体抽出、ブループリント推定、または自分の原稿からの続きの執筆に対応します。',
    )
    : undefined

  const canStartImport = !(
    importing
    || !inspection
    || !referenceModulesValid
    || authorPreviewLoading
    || splitting
    || (purpose === 'author-manuscript' && authorBlocked)
    || (purpose === 'reference' && (
      !selectionPreparation
      || currentProject?.sessionLease !== selectionProjectLeaseId
    ))
    || !currentProject
  )

  const footer = step === 'intent' ? (
    <>
      <Button variant="secondary" onClick={onClose}>
        {text('取消', 'Cancel', 'キャンセル')}
      </Button>
      <Button
        variant="primary"
        data-testid="import-step-next"
        onClick={() => setStep('configure')}
      >
        {text('下一步', 'Next', '次へ')}
      </Button>
    </>
  ) : (
    <div className="import-dialog-foot">
      <div className="import-dialog-foot-left">
        <Button
          variant="text"
          size="sm"
          disabled={importing || savingMaterial}
          data-testid="import-step-back"
          onClick={() => {
            selectionSeqRef.current += 1
            setSplitting(false)
            setStep('intent')
          }}
        >
          {text('上一步', 'Back', '戻る')}
        </Button>
        {referenceWorkloadLine && (
          <span className="import-dialog-foot-note" data-testid="reference-cost-estimate">
            {referenceWorkloadLine}
          </span>
        )}
      </div>
      <div className="import-dialog-foot-right">
        <Button variant="secondary" disabled={importing || savingMaterial} onClick={onClose}>
          {text('取消', 'Cancel', 'キャンセル')}
        </Button>
        <Button
          variant="primary"
          onClick={() => void handleImport()}
          disabled={!canStartImport}
          aria-busy={importing || undefined}
        >
          {primaryActionLabel}
        </Button>
      </div>
    </div>
  )

  return (
    <InkDialog
      open={open}
      onOpenChange={nextOpen => { if (!nextOpen && !importing && !savingMaterial) onClose() }}
      className={step === 'intent' ? 'import-dialog--step1' : 'import-dialog--step2'}
      title={dialogTitle}
      description={dialogDescription}
      footer={footer}
    >
      {step === 'intent' ? (
        <ImportIntentStep intent={intent} onChangeIntent={changeIntent} />
      ) : (
        <>
          {targetMode === 'current' && resumableRun && (
            <div data-testid="import-resumable-run">
              <Notice
                tone="warn"
                title={text('可继续的导入', 'Resumable import', '再開できる取り込み')}
                actions={(
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void handleResume()}
                      disabled={importing || savingMaterial || resumableRunIsActive || Boolean(resumableResumeConflictReason)}
                    >
                      {text('继续导入', 'Continue import', '取り込みを再開')}
                    </Button>
                    {resumableRunCanRestart && (
                      <Button
                        variant="text"
                        size="sm"
                        type="button"
                        onClick={() => void handleRestart()}
                        disabled={importing || resumableRunIsActive || Boolean(resumableRestartConflictReason)}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                        {text('重新开始', 'Start over', '最初からやり直す')}
                      </Button>
                    )}
                  </>
                )}
              >
                {resumableRuns.length > 0 && (
                  <div className="import-resumable-list" data-testid="import-resumable-runs">
                    {resumableRuns.map(run => (
                      <Button
                        key={run.id}
                        type="button"
                        size="sm"
                        variant="secondary"
                        aria-pressed={run.id === resumableRun.id}
                        className="import-resumable-choice"
                        data-testid={`import-resumable-choice-${run.id}`}
                        onClick={() => selectResumableRun(run)}
                      >
                        {run.id === resumableRun.id && <Check size={14} aria-hidden="true" />}
                        <span className="import-resumable-choice-name">{resumableRunLabel(run)}</span>
                        <span>{runProgress(run).completed}/{runProgress(run).total}</span>
                      </Button>
                    ))}
                  </div>
                )}
                <p>
                  {text(
                    `阶段：${resumableStage}；进度：${runProgress(resumableRun).completed}/${runProgress(resumableRun).total}${resumableFailure ? `；上次失败：${resumableFailure}` : ''}`,
                    `Stage: ${resumableStage}; progress: ${runProgress(resumableRun).completed}/${runProgress(resumableRun).total}${resumableFailure ? ` — ${resumableFailure}` : ''}`,
                    `工程：${resumableStage}、進捗：${runProgress(resumableRun).completed}/${runProgress(resumableRun).total}${resumableFailure ? `、前回のエラー：${resumableFailure}` : ''}`,
                  )}
                </p>
                {resumableRun.stage === 'parsing' && (resumableRun.unfinishedSourceDisplay?.length ?? 0) > 0 && (
                  <p data-testid="import-unfinished-sources">
                    {text(
                      `需要重新选择：${resumableRun.unfinishedSourceDisplay!.map(source => source.displayName).join('、')}`,
                      `Re-select required: ${resumableRun.unfinishedSourceDisplay!.map(source => source.displayName).join(', ')}`,
                      `選び直すファイル：${resumableRun.unfinishedSourceDisplay!.map(source => source.displayName).join('、')}`,
                    )}
                  </p>
                )}
                {resumableRun.purpose === 'author-manuscript' && (
                  <p data-testid="author-import-continue-guidance">
                    {text(
                      '定稿已绑定当前运行，请继续同一导入完成发布与连续性更新。',
                      'The finalized manuscript is bound to this run. Continue the same import to finish publication and continuity updates.',
                      '定稿は現在の実行に紐付いています。同じ取り込みを再開して、公開と整合性情報の更新を完了してください。',
                    )}
                  </p>
                )}
                {isLegacyReferenceRun && (
                  <p data-testid="import-legacy-checkpoint-note">
                    {text(
                      '该历史任务创建于旧版本，将继续按原方式补全空设定。',
                      'Legacy checkpoint: resumes with its original fill-empty behavior.',
                      '旧バージョンで作成された履歴タスクです。元の空欄補完方式のまま再開します。',
                    )}
                  </p>
                )}
                {resumableResumeConflictReason && (
                  <p className="import-field-error" role="alert" data-testid="import-resumable-option-conflict">
                    {resumableResumeConflictReason}
                  </p>
                )}
              </Notice>
            </div>
          )}

          <div className="pi-field">
            <span>
              {purpose === 'reference'
                ? text('参考小说文件', 'Reference novel files', '参考小説ファイル')
                : text('我的原稿文件', 'My manuscript files', '自分の原稿ファイル')}
            </span>
            <div className="import-file-row">
              <div
                className="pi-input import-file-display"
                data-placeholder={inspection ? undefined : 'true'}
              >
                {inspection
                  ? text(`${inspection.sourceCount} 个文件已选择`, `${inspection.sourceCount} ${pluralEn(inspection.sourceCount, 'file')} selected`, `${inspection.sourceCount}件のファイルを選択済み`)
                  : text('支持 .txt / .md / .epub 文件（单个或多个）', 'Supports one or more .txt / .md / .epub files', '.txt / .md / .epub ファイルに対応（複数選択可）')}
              </div>
              <Button
                data-testid="import-source-choose"
                variant="secondary"
                onClick={() => { void handleSelectFiles() }}
                disabled={importing || savingMaterial || splitting || !referenceModulesValid || (targetMode === 'current' && !currentProject)}
              >
                {text('选择…', 'Choose…', '選択…')}
              </Button>
            </div>
          </div>

          {intent === 'reference-decompose' && (
            <ReferenceModulesList
              referenceModules={referenceModules}
              inspectedChapterCount={inspection?.chapterCount}
              writingLanguage={destinationWritingLanguage}
              creativeStrategy={destinationCreativeStrategy}
              onChangeReferenceModules={changeReferenceModules}
            />
          )}

          <div className="pi-field">
            <span>{text('放到哪里', 'Destination', '保存先')}</span>
            <SegmentedControl
              label={text('放到哪里', 'Destination', '保存先')}
              options={targetOptions}
              value={targetMode}
              onChange={handleTargetChange}
            />
            {targetMode === 'current' && currentProject && (
              <span className="import-section-hint" data-testid="import-current-project-name">
                {text(`当前作品：${currentProject.name}`, `Current book: ${currentProject.name}`, `現在の作品：${currentProject.name}`)}
              </span>
            )}
          </div>

          {targetMode === 'new' && (
            <>
              <div className="pi-field">
                <label htmlFor={ids.name}>{text('作品名称', 'Book title', '作品名')}</label>
                <input
                  id={ids.name}
                  className="pi-input"
                  value={name}
                  onChange={event => setName(event.target.value)}
                  placeholder={purpose === 'reference'
                    ? text('拆解后创建的新作品名称', 'Title for the new book', '分析後に作成する作品名')
                    : text('新作品名称', 'Title for the new book', '新規作品の名前')}
                />
              </div>

              <div className="pi-field">
                <label htmlFor={ids.folder}>{text('保存位置', 'Save location', '保存先')}</label>
                <div className="import-file-row">
                  <input
                    id={ids.folder}
                    className="pi-input"
                    value={savePath?.displayName ?? ''}
                    readOnly
                    placeholder={text('选择作品保存目录', 'Choose a book folder', '作品の保存先フォルダーを選択')}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <Button variant="secondary" onClick={() => void handleSelectFolder()}>
                    {text('选择…', 'Choose…', '選択…')}
                  </Button>
                </div>
              </div>
            </>
          )}

          {splitting && (
            <div className="import-splitting" role="status">
              <LoaderCircle size={14} className="stage-update-spin" aria-hidden="true" />
              <span>
                {purpose === 'reference'
                  ? text('正在拆章并准备拆解…', 'Splitting chapters and preparing analysis…', '章に分割し、分析を準備しています…')
                  : text('正在拆章并核对正文顺序…', 'Splitting chapters and checking chapter order…', '章に分割し、本文の並びを確認しています…')}
              </span>
            </div>
          )}

          {splitError && (
            <div role="alert">
              <Notice tone="danger" title={splitError} />
            </div>
          )}

          {importNotice && (
            <div data-testid="import-classification-notice">
              <Notice tone="info" title={importNotice} />
            </div>
          )}

          {inspection && manuscript?.choices && (
            <AuthorImportChoices
              key={inspection.inspectionId}
              choices={manuscript.choices}
              existingFirst={!manuscript.newChapterNumbers.includes(1)}
              sourceNames={inspection.sourceDisplayNames}
              disabled={savingMaterial || importing || splitting}
              previewLoading={authorPreviewLoading}
              onChange={changeDecision}
              onSave={saveMaterial}
              materialError={materialError}
            />
          )}

          {splitDone && inspection && chapterCount > 0 && (
            <div className="import-preview">
              <div className="import-preview-head">
                <span>
                  {text(
                    `共 ${chapterCount} 章，约 ${draftUnits.amount(totalWords)}`,
                    `${chapterCount} ${pluralEn(chapterCount, 'chapter')}, ~${draftUnits.amount(totalWords)}`,
                    `全${chapterCount}章、約${draftUnits.amount(totalWords)}`,
                  )}
                </span>
                <span className="import-preview-avg">
                  {text(
                    `平均每章 ${draftUnits.amount(Math.round(totalWords / chapterCount))}`,
                    `Average ${draftUnits.amount(Math.round(totalWords / chapterCount))}/chapter`,
                    `平均${draftUnits.amount(Math.round(totalWords / chapterCount))}/章`,
                  )}
                </span>
              </div>
              <ul className="import-preview-list">
                {(purpose === 'author-manuscript' && authorPreview
                  ? authorPreview.chapters
                  : inspection.preview).map(ch => {
                  let authorStatus = ''
                  if (purpose === 'author-manuscript' && 'disposition' in ch) {
                    if (ch.disposition === 'duplicate') authorStatus = text('已有相同定稿，将跳过', 'Identical finalized, skipped', '同じ定稿あり（スキップ）')
                    else if (ch.disposition === 'conflict') authorStatus = text('冲突', 'Conflict', '競合')
                  }
                  let refStatus = ''
                  if (purpose === 'reference' && 'targetStatus' in ch && ch.targetStatus) {
                    if (ch.targetStatus === 'new') refStatus = text('新增', 'New', '新規')
                    else if (ch.targetStatus === 'duplicate') refStatus = text('重复', 'Duplicate', '重複')
                    else refStatus = text('冲突', 'Conflict', '競合')
                  }
                  return (
                    <li key={ch.number} className="import-preview-row">
                      <span className="import-preview-no pi-num">{ch.number}</span>
                      <span className="import-preview-title">{ch.title}</span>
                      <span className="import-preview-meta">
                        <span>{draftUnits.amount(ch.wordCount)}</span>
                        {authorStatus && (
                          <span className="import-preview-status" data-testid={`author-preview-target-${ch.number}`}>
                            {authorStatus}
                          </span>
                        )}
                        {refStatus && (
                          <span className="import-preview-status" data-testid={`import-preview-status-${ch.number}`}>
                            {refStatus}
                          </span>
                        )}
                      </span>
                    </li>
                  )
                })}
              </ul>
              {purpose === 'reference' && inspection.previewRemaining > 0 && (
                <p className="import-preview-more" data-testid="import-preview-summary">
                  {text(
                    `已显示 ${inspection.preview.length}/${inspection.chapterCount}；剩余 ${inspection.previewRemaining} 章`,
                    `Showing ${inspection.preview.length} of ${inspection.chapterCount}; ${inspection.previewRemaining} remaining`,
                    `${inspection.preview.length}/${inspection.chapterCount}章を表示、残り${inspection.previewRemaining}章`,
                  )}
                </p>
              )}
            </div>
          )}

          {intent === 'author-manuscript' && (!manuscript || chapterCount > 0) && (
            <AuthorModulesRow
              authorModules={authorModules}
              onChangeAuthorModules={changeAuthorModules}
            />
          )}

          {purpose === 'author-manuscript' && splitDone && inspection && chapterCount > 0 && (
            <div data-testid="author-import-confirmation-summary">
              <Notice
                tone="info"
                title={manuscript?.requiresDecision
                  ? text('请先核对分章和各段去向', 'Check chapter breaks and decide where each passage goes.', '章の区切りと各部分の扱いを確認してください')
                  : pendingMaterial
                    ? text('请先确认转存，再导入正文', 'Save the selected material before importing chapters.', '資料の保存を確定してから本文を取り込んでください')
                    : authorConfirmationSummary}
              >
                {authorNewChapters !== null && (
                  <div data-testid="author-import-workload">
                    <p>{text(
                      `每章还会整理要点和角色状态，约 ${authorNewChapters * 2} 次 AI 调用。`,
                      `Each chapter also generates notes and character state updates, about ${authorNewChapters * 2} AI calls.`,
                      `各章の要点と人物状態の整理も行い、約${authorNewChapters * 2}回 AI を呼び出します。`,
                    )}</p>
                    {authorInference && (
                      <p>{text(
                        `同时补全：${authorInferenceLabels.join('、')}（只补空白）。`,
                        `Also filling: ${authorInferenceLabels.join(', ')} (empty fields only).`,
                        `あわせて補完：${authorInferenceLabels.join('・')}（未入力のみ）。`,
                      )}</p>
                    )}
                  </div>
                )}
              </Notice>
            </div>
          )}

          {purpose === 'reference' && (
            <ImportStyleSampleNote
              costEstimate={costEstimate}
              styleSample={effectiveStyleSample}
            />
          )}
        </>
      )}
    </InkDialog>
  )
}
