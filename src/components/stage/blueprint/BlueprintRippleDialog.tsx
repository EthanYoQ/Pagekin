import { useEffect, useMemo, useRef, useState } from 'react'
import { LoaderCircle, Sparkles } from 'lucide-react'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  MAX_BLUEPRINT_RIPPLE_CHAPTERS,
  applyRipplePatchToBlueprint,
  blueprintRippleHash,
  changedFieldsOfRippleProposal,
  defaultRippleBatchRange,
  pickRippleProposalPatch,
  type BlueprintRippleApplyItem,
  type BlueprintRippleChapterProposal,
  type BlueprintRippleField,
  type BlueprintRipplePatchFields,
  type BlueprintRipplePatchResult,
} from '../../../shared/blueprint-ripple-patch'
import { globalEventBus } from '../../../shared/event-bus'
import { routeStageModel } from '../../../shared/model-stage-routing'
import { pluralEn } from '../../../shared/plural-en'
import type { ChapterBlueprint } from '../../../services/workflows/directory-workflow'
import { isGenerationModel, preferredGenerationModelId } from '../../../services/chapter-write-launch'
import { ipc } from '../../../services/ipc-client'
import {
  hasPendingRippleProposals,
  pendingRippleProposalsCount,
  useBlueprintRippleDraftStore,
  type BlueprintRippleDraftProposal,
} from '../../../stores/blueprint-ripple-draft-store'
import { useLLMStore } from '../../../stores/llm-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { sameProjectSessionContext } from '../../../shared/project-session-context'
import { caughtFailure, failureText, resultFailure } from '../../../i18n/app-errors'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { InkDialog } from '../InkDialog'
import { runBlueprintRipplePatch } from '../shared/run-targeted-patch'
import { BlueprintRippleConfig } from './BlueprintRippleConfig'
import { BlueprintRipplePreview, type ChapterApplyState } from './BlueprintRipplePreview'

export interface BlueprintRippleDialogProps {
  open: boolean
  onClose: () => void
  projectKey: string
  blueprints: readonly ChapterBlueprint[]
  initialStart: number
  initialEnd: number
  initialInstruction?: string
  initialTargetField?: BlueprintRippleField | null
  restoreSavedDraft?: boolean
  finalizedChapters: ReadonlySet<number>
  draftedChapters: ReadonlySet<number>
  unsavedChapterNumbers: ReadonlySet<number>
}

interface PreviewState {
  result: BlueprintRipplePatchResult
  checkedFieldsByChapter: Readonly<Record<number, readonly BlueprintRippleField[]>>
  chapterStatus: Readonly<Record<number, ChapterApplyState>>
  appliedFieldsByChapter: Readonly<Record<number, readonly BlueprintRippleField[]>>
  activeChapterNumber: number | null
  activeField: BlueprintRippleField | null
}

interface AppliedBlueprintOverride {
  baseHash: string
  patch: BlueprintRipplePatchFields
}

function initialCheckedFieldsFor(
  proposals: readonly BlueprintRippleChapterProposal[],
): Readonly<Record<number, readonly BlueprintRippleField[]>> {
  const checked: Record<number, readonly BlueprintRippleField[]> = {}
  for (const proposal of proposals) {
    checked[proposal.chapterNumber] = changedFieldsOfRippleProposal(proposal)
  }
  return checked
}

function applyBlueprintOverrides(
  item: ChapterBlueprint,
  overrides: readonly AppliedBlueprintOverride[] | undefined,
): ChapterBlueprint {
  if (!overrides || overrides.length === 0) return item
  let current = item
  let currentHash = blueprintRippleHash(current)
  let startIndex = -1
  for (let index = overrides.length - 1; index >= 0; index -= 1) {
    if (overrides[index]!.baseHash === currentHash) {
      startIndex = index
      break
    }
  }
  if (startIndex < 0) return item
  for (let index = startIndex; index < overrides.length; index += 1) {
    const override = overrides[index]!
    if (currentHash !== override.baseHash) break
    current = applyRipplePatchToBlueprint(current, override.patch)
    currentHash = blueprintRippleHash(current)
  }
  return current
}

function computeRippleRangeState(
  items: readonly ChapterBlueprint[],
  startChapter: number,
  endChapter: number,
  finalizedChapters: ReadonlySet<number>,
  lockedChapters: ReadonlySet<number>,
  unsavedChapterNumbers: ReadonlySet<number>,
) {
  const rangeBlueprints = items.filter(item => item.chapterNumber >= startChapter && item.chapterNumber <= endChapter)
  const seamBefore = items.find(item => item.chapterNumber === startChapter - 1) ?? null
  const seamAfter = items.find(item => item.chapterNumber === endChapter + 1) ?? null
  const rangeSpan = endChapter >= startChapter ? endChapter - startChapter + 1 : 0
  const rangeExceeded = rangeSpan > MAX_BLUEPRINT_RIPPLE_CHAPTERS || rangeBlueprints.length > MAX_BLUEPRINT_RIPPLE_CHAPTERS
  const scope = [
    ...(seamBefore ? [seamBefore.chapterNumber] : []),
    ...rangeBlueprints.map(item => item.chapterNumber),
    ...(seamAfter ? [seamAfter.chapterNumber] : []),
  ]
  const unsavedInRange = scope.filter(chapter => unsavedChapterNumbers.has(chapter))
  const finalizedInRange = rangeBlueprints.map(item => item.chapterNumber).filter(chapter => finalizedChapters.has(chapter))
  const editableInRange = rangeBlueprints.map(item => item.chapterNumber).filter(chapter => !finalizedChapters.has(chapter))
  const effectiveLockedChapters = editableInRange.length <= 1
    ? new Set<number>()
    : new Set(editableInRange.filter(chapter => lockedChapters.has(chapter)))
  const allFinalized = rangeBlueprints.length > 0 && editableInRange.length === 0
  const allChaptersLocked = editableInRange.length > 1 && editableInRange.every(chapter => effectiveLockedChapters.has(chapter))
  return {
    rangeBlueprints,
    seamBefore,
    seamAfter,
    rangeExceeded,
    unsavedInRange,
    finalizedInRange,
    editableInRange,
    effectiveLockedChapters,
    allFinalized,
    allChaptersLocked,
  }
}

export default function BlueprintRippleDialog(props: BlueprintRippleDialogProps) {
  const key = `${props.projectKey}:${props.open ? 'open' : 'closed'}:${props.restoreSavedDraft ? 'restore' : `${props.initialStart}:${props.initialEnd}:${props.initialTargetField ?? ''}:${props.initialInstruction ?? ''}`}`
  return <BlueprintRippleDialogSession key={key} {...props} />
}

function BlueprintRippleDialogSession({
  open,
  onClose,
  projectKey,
  blueprints,
  initialStart,
  initialEnd,
  initialInstruction,
  initialTargetField = null,
  restoreSavedDraft = false,
  finalizedChapters,
  draftedChapters,
  unsavedChapterNumbers,
}: BlueprintRippleDialogProps) {
  const text = useLocaleStore(s => s.text)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const planningModelId = useLLMStore(s => routeStageModel('planning', s).modelId)
  const storeDraftSession = useBlueprintRippleDraftStore(s => s.session)
  const storeDraft = useBlueprintRippleDraftStore(s => s.draft)

  const currentMatchingSession = () => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    return session && isProjectSessionPath(session, projectKey) ? session : null
  }

  const initialRestored = useMemo<BlueprintRippleDraftProposal | null>(() => {
    if (!restoreSavedDraft) return null
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session || !isProjectSessionPath(session, projectKey)) return null
    const draft = useBlueprintRippleDraftStore.getState().getDraft(session)
    return hasPendingRippleProposals(draft) ? draft : null
  }, [projectKey, restoreSavedDraft])

  const [startChapter, setStartChapter] = useState(initialRestored?.startChapter ?? initialStart)
  const [endChapter, setEndChapter] = useState(initialRestored?.endChapter ?? initialEnd)
  const [instruction, setInstruction] = useState(initialRestored?.instruction ?? initialInstruction ?? '')
  const [selectedModel, setSelectedModel] = useState<string | null>(initialRestored?.selectedModel ?? null)
  const [targetField, setTargetField] = useState<BlueprintRippleField | null>(
    initialRestored ? initialRestored.targetField : initialTargetField,
  )
  const [lockedChapters, setLockedChapters] = useState<ReadonlySet<number>>(
    () => new Set(initialRestored?.lockedChapters ?? []),
  )
  const [lockedFields, setLockedFields] = useState<ReadonlySet<BlueprintRippleField>>(
    () => new Set(initialRestored?.lockedFields ?? []),
  )
  const [busyMode, setBusyMode] = useState<'idle' | 'generating' | 'applying'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  const [focusTarget, setFocusTarget] = useState<{ chapterNumber: number; field: BlueprintRippleField } | null>(() => (
    initialRestored?.activeChapterNumber !== null
    && initialRestored?.activeChapterNumber !== undefined
    && initialRestored.activeField
      ? { chapterNumber: initialRestored.activeChapterNumber, field: initialRestored.activeField }
      : null
  ))
  const [preview, setPreview] = useState<PreviewState | null>(() => (
    initialRestored
      ? {
          result: initialRestored.result,
          checkedFieldsByChapter: initialRestored.checkedFieldsByChapter,
          chapterStatus: initialRestored.chapterStatus,
          appliedFieldsByChapter: initialRestored.appliedFieldsByChapter,
          activeChapterNumber: initialRestored.activeChapterNumber,
          activeField: initialRestored.activeField,
        }
      : null
  ))
  const [appliedOverrides, setAppliedOverrides] = useState<Readonly<Record<number, readonly AppliedBlueprintOverride[]>>>({})
  const [freshBlueprints, setFreshBlueprints] = useState<{
    propSnapshot: readonly ChapterBlueprint[]
    items: readonly ChapterBlueprint[]
  } | null>(null)
  const [staleSnapshot, setStaleSnapshot] = useState<readonly ChapterBlueprint[] | null>(null)
  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)
  const discardTriggerRef = useRef<HTMLButtonElement | null>(null)
  const previewRef = useRef<PreviewState | null>(preview)
  const ownsSavedDraftRef = useRef<boolean>(Boolean(initialRestored))

  useEffect(() => {
    previewRef.current = preview
  }, [preview])

  const liveProject = useProjectStore(s => s.currentProject)
  const existingSavedDraftSummary = useMemo(() => {
    const session = captureProjectSession(liveProject)
    if (!session || !isProjectSessionPath(session, projectKey)) return null
    if (!storeDraft || !sameProjectSessionContext(storeDraftSession, session)) return null
    const pendingCount = pendingRippleProposalsCount(storeDraft)
    if (pendingCount === 0) return null
    return {
      startChapter: storeDraft.startChapter,
      endChapter: storeDraft.endChapter,
      pendingCount,
    }
  }, [liveProject, projectKey, storeDraft, storeDraftSession])

  const baseBlueprints = freshBlueprints && freshBlueprints.propSnapshot === blueprints
    ? freshBlueprints.items
    : blueprints

  const chapterNumbers = useMemo(
    () => baseBlueprints.map(item => item.chapterNumber).sort((left, right) => left - right),
    [baseBlueprints],
  )

  const effectiveBlueprints = useMemo(
    () => baseBlueprints.map(item => applyBlueprintOverrides(item, appliedOverrides[item.chapterNumber])),
    [baseBlueprints, appliedOverrides],
  )

  const effectiveBlueprintByChapter = useMemo(
    () => new Map(effectiveBlueprints.map(item => [item.chapterNumber, item])),
    [effectiveBlueprints],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [])

  const persistDraftState = (
    nextPreview: PreviewState | null,
    meta?: {
      startChapter?: number
      endChapter?: number
      instruction?: string
      selectedModel?: string | null
      targetField?: BlueprintRippleField | null
      lockedChapters?: ReadonlySet<number>
      lockedFields?: ReadonlySet<BlueprintRippleField>
    },
  ) => {
    const session = currentMatchingSession()
    if (!session) return
    if (!nextPreview) {
      ownsSavedDraftRef.current = false
      useBlueprintRippleDraftStore.getState().clearDraft(session)
      return
    }
    const candidate: BlueprintRippleDraftProposal = {
      startChapter: meta?.startChapter ?? startChapter,
      endChapter: meta?.endChapter ?? endChapter,
      instruction: meta?.instruction ?? instruction,
      selectedModel: meta?.selectedModel !== undefined ? meta.selectedModel : selectedModel,
      targetField: meta?.targetField !== undefined ? meta.targetField : targetField,
      lockedChapters: [...(meta?.lockedChapters ?? lockedChapters)],
      lockedFields: [...(meta?.lockedFields ?? lockedFields)],
      result: nextPreview.result,
      checkedFieldsByChapter: nextPreview.checkedFieldsByChapter,
      chapterStatus: nextPreview.chapterStatus,
      appliedFieldsByChapter: nextPreview.appliedFieldsByChapter,
      activeChapterNumber: nextPreview.activeChapterNumber,
      activeField: nextPreview.activeField,
    }
    if (hasPendingRippleProposals(candidate)) {
      ownsSavedDraftRef.current = true
      useBlueprintRippleDraftStore.getState().setDraft(session, candidate)
    } else if (ownsSavedDraftRef.current) {
      ownsSavedDraftRef.current = false
      useBlueprintRippleDraftStore.getState().clearDraft(session)
    }
  }

  const commitPreview = (
    nextPreview: PreviewState | null,
    options?: {
      persist?: boolean
      meta?: Parameters<typeof persistDraftState>[1]
    },
  ) => {
    previewRef.current = nextPreview
    setPreview(nextPreview)
    if (options?.persist !== false) {
      persistDraftState(nextPreview, options?.meta)
    }
  }

  const resumeSavedDraftInDialog = () => {
    const session = currentMatchingSession()
    const draft = useBlueprintRippleDraftStore.getState().getDraft(session)
    if (!draft || !hasPendingRippleProposals(draft)) return
    setStartChapter(draft.startChapter)
    setEndChapter(draft.endChapter)
    setInstruction(draft.instruction)
    setSelectedModel(draft.selectedModel)
    setTargetField(draft.targetField)
    setLockedChapters(new Set(draft.lockedChapters))
    setLockedFields(new Set(draft.lockedFields))
    setConfirmingDiscard(false)
    setError(null)
    setFocusTarget(
      draft.activeChapterNumber !== null && draft.activeField
        ? { chapterNumber: draft.activeChapterNumber, field: draft.activeField }
        : null,
    )
    ownsSavedDraftRef.current = true
    const restoredPreview: PreviewState = {
      result: draft.result,
      checkedFieldsByChapter: draft.checkedFieldsByChapter,
      chapterStatus: draft.chapterStatus,
      appliedFieldsByChapter: draft.appliedFieldsByChapter,
      activeChapterNumber: draft.activeChapterNumber,
      activeField: draft.activeField,
    }
    previewRef.current = restoredPreview
    setPreview(restoredPreview)
  }

  const generating = busyMode === 'generating'
  const applying = busyMode === 'applying'
  const generationModels = models.filter(isGenerationModel)
  const effectiveModelId = selectedModel ?? preferredGenerationModelId(models, planningModelId)

  const {
    rangeBlueprints,
    seamBefore,
    seamAfter,
    rangeExceeded,
    unsavedInRange,
    finalizedInRange,
    editableInRange,
    effectiveLockedChapters,
    allFinalized,
    allChaptersLocked,
  } = useMemo(
    () => computeRippleRangeState(
      effectiveBlueprints,
      startChapter,
      endChapter,
      finalizedChapters,
      lockedChapters,
      unsavedChapterNumbers,
    ),
    [effectiveBlueprints, startChapter, endChapter, finalizedChapters, lockedChapters, unsavedChapterNumbers],
  )
  const allFieldsLocked = targetField === null && lockedFields.size >= BLUEPRINT_RIPPLE_FIELDS.length

  const canGenerate = busyMode === 'idle'
    && Boolean(effectiveModelId)
    && Boolean(instruction.trim())
    && rangeBlueprints.length > 0
    && !rangeExceeded
    && unsavedInRange.length === 0
    && !allFinalized
    && !allChaptersLocked
    && !allFieldsLocked

  const toggleLockedChapter = (chapterNumber: number) => {
    setLockedChapters(previous => {
      const next = new Set(previous)
      if (next.has(chapterNumber)) next.delete(chapterNumber)
      else next.add(chapterNumber)
      return next
    })
  }

  const toggleLockedField = (field: BlueprintRippleField) => {
    setLockedFields(previous => {
      const next = new Set(previous)
      if (next.has(field)) next.delete(field)
      else next.add(field)
      return next
    })
  }

  const handleRangeChange = (nextStart: number, nextEnd: number) => {
    const adjustedEnd = nextEnd < nextStart ? nextStart : nextEnd
    const nextEditable = baseBlueprints
      .filter(item => item.chapterNumber >= nextStart && item.chapterNumber <= adjustedEnd && !finalizedChapters.has(item.chapterNumber))
      .map(item => item.chapterNumber)
    setStartChapter(nextStart)
    setEndChapter(adjustedEnd)
    setLockedChapters(previous => {
      if (nextEditable.length <= 1) return new Set()
      const allowed = new Set(nextEditable)
      return new Set([...previous].filter(chapter => allowed.has(chapter)))
    })
    setError(null)
  }

  const handleGenerate = async () => {
    if (!canGenerate) return
    const session = currentMatchingSession()
    if (!session) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setBusyMode('generating')
    setError(null)
    setConfirmingDiscard(false)
    const isActiveGeneration = () => (
      mountedRef.current
      && abortRef.current === controller
      && !controller.signal.aborted
      && isProjectSessionCurrent(session)
    )
    try {
      let activeBlueprints = effectiveBlueprints
      if (staleSnapshot === blueprints) {
        const latestBlueprints = await ipc.invokeWithProjectSession(session, 'db:blueprint-get-all', session.projectPath)
        if (!isActiveGeneration()) return
        const sorted = [...latestBlueprints].sort((left, right) => left.chapterNumber - right.chapterNumber)
        setFreshBlueprints({ propSnapshot: blueprints, items: sorted })
        setAppliedOverrides({})
        setStaleSnapshot(null)
        activeBlueprints = sorted
      }
      const activeRange = computeRippleRangeState(
        activeBlueprints,
        startChapter,
        endChapter,
        finalizedChapters,
        lockedChapters,
        unsavedChapterNumbers,
      )
      if (
        activeRange.rangeBlueprints.length === 0
        || activeRange.rangeExceeded
        || activeRange.unsavedInRange.length > 0
        || activeRange.allFinalized
        || activeRange.allChaptersLocked
      ) {
        return
      }
      const nextResult = await runBlueprintRipplePatch({
        projectKey,
        startChapter,
        endChapter,
        instruction: instruction.trim(),
        ...(targetField ? { targetField } : {}),
        allBlueprints: activeBlueprints,
        finalizedChapters,
        lockedChapters: activeRange.effectiveLockedChapters,
        lockedFields: targetField ? new Set<BlueprintRippleField>() : lockedFields,
        modelId: effectiveModelId,
        signal: controller.signal,
      })
      if (!isActiveGeneration()) return
      const checkedFieldsByChapter = initialCheckedFieldsFor(nextResult.proposals)
      const firstProposal = nextResult.proposals[0]
      const firstField = firstProposal ? changedFieldsOfRippleProposal(firstProposal)[0] ?? null : null
      const nextPreview: PreviewState = {
        result: nextResult,
        checkedFieldsByChapter,
        chapterStatus: Object.fromEntries(nextResult.proposals.map(item => [item.chapterNumber, 'pending' as const])),
        appliedFieldsByChapter: {},
        activeChapterNumber: firstProposal?.chapterNumber ?? null,
        activeField: firstField,
      }
      setFocusTarget(null)
      commitPreview(nextPreview, {
        persist: nextResult.proposals.length > 0,
        meta: {
          startChapter,
          endChapter,
          instruction: instruction.trim(),
          selectedModel,
          targetField,
          lockedChapters: activeRange.effectiveLockedChapters,
          lockedFields: targetField ? new Set<BlueprintRippleField>() : lockedFields,
        },
      })
    } catch (caught) {
      if (isActiveGeneration()) {
        setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
      }
    } finally {
      const active = isActiveGeneration()
      if (abortRef.current === controller) abortRef.current = null
      if (active) setBusyMode('idle')
    }
  }

  const applyProposals = async (proposals: readonly BlueprintRippleChapterProposal[]) => {
    const activePreview = previewRef.current
    if (applying || !activePreview || proposals.length === 0) return
    const session = currentMatchingSession()
    if (!session) return
    const prepared: Array<{
      proposal: BlueprintRippleChapterProposal
      fields: BlueprintRippleField[]
      patch: BlueprintRipplePatchFields
    }> = []
    for (const proposal of proposals) {
      if (unsavedChapterNumbers.has(proposal.chapterNumber)) continue
      const selectedFields = (activePreview.checkedFieldsByChapter[proposal.chapterNumber] ?? [])
        .filter(field => proposal.after[field] !== undefined)
      const patch = pickRippleProposalPatch(proposal, selectedFields)
      if (!patch) continue
      prepared.push({ proposal, fields: selectedFields, patch })
    }
    if (prepared.length === 0) return

    setBusyMode('applying')
    setError(null)
    setConfirmingDiscard(false)
    try {
      const items: BlueprintRippleApplyItem[] = prepared.map(({ proposal, patch }) => ({
        chapterNumber: proposal.chapterNumber,
        baseBlueprintHash: proposal.baseBlueprintHash,
        patch,
      }))
      const response = await ipc.invokeWithProjectSession(session, 'db:blueprint-apply-ripple-patch', items, projectKey)
      if (!mountedRef.current || !isProjectSessionCurrent(session)) return
      if (!response.success || !response.result) {
        setError(failureText(currentInterfaceLocale(), resultFailure(response)))
        return
      }
      const { appliedChapters, staleChapters } = response.result
      if (appliedChapters.length > 0) {
        const appliedSet = new Set(appliedChapters)
        setAppliedOverrides(previous => {
          const next = { ...previous }
          for (const entry of prepared) {
            if (appliedSet.has(entry.proposal.chapterNumber)) {
              const existing = previous[entry.proposal.chapterNumber] ?? []
              next[entry.proposal.chapterNumber] = [
                ...existing,
                { baseHash: entry.proposal.baseBlueprintHash, patch: entry.patch },
              ]
            }
          }
          return next
        })
      }
      const appliedFieldsMap = new Map(prepared.map(entry => [entry.proposal.chapterNumber, entry.fields]))
      const current = previewRef.current
      if (current) {
        const nextStatus = { ...current.chapterStatus }
        const nextChecked = { ...current.checkedFieldsByChapter }
        const nextApplied = { ...current.appliedFieldsByChapter }
        for (const chapter of appliedChapters) {
          nextStatus[chapter] = 'accepted'
          nextChecked[chapter] = []
          nextApplied[chapter] = appliedFieldsMap.get(chapter) ?? []
        }
        for (const chapter of staleChapters) {
          nextStatus[chapter] = 'stale'
          nextChecked[chapter] = []
        }
        const updated: PreviewState = {
          ...current,
          chapterStatus: nextStatus,
          checkedFieldsByChapter: nextChecked,
          appliedFieldsByChapter: nextApplied,
        }
        commitPreview(updated, { persist: ownsSavedDraftRef.current })
      }
      if (appliedChapters.length > 0 || staleChapters.length > 0) {
        globalEventBus.emit('REFRESH_RESOURCE', {
          resources: staleChapters.length > 0 ? ['blueprints', 'drafts'] : ['blueprints'],
          projectPath: projectKey,
          projectSession: session,
        })
      }
      if (staleChapters.length > 0) {
        setStaleSnapshot(blueprints)
        const latestBlueprints = await ipc.invokeWithProjectSession(session, 'db:blueprint-get-all', session.projectPath)
        if (!mountedRef.current || !isProjectSessionCurrent(session)) return
        const sorted = [...latestBlueprints].sort((left, right) => left.chapterNumber - right.chapterNumber)
        setFreshBlueprints({ propSnapshot: blueprints, items: sorted })
        setAppliedOverrides({})
        setStaleSnapshot(null)
      }
    } catch (caught) {
      if (mountedRef.current && isProjectSessionCurrent(session)) {
        setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
      }
    } finally {
      if (mountedRef.current && isProjectSessionCurrent(session)) setBusyMode('idle')
    }
  }

  const shiftToNextBatch = () => {
    const nextStart = chapterNumbers.find(chapter => chapter > endChapter)
    if (nextStart === undefined) return
    const nextRange = defaultRippleBatchRange(chapterNumbers, nextStart)
    if (!nextRange) return
    const current = previewRef.current
    const hasUnaccepted = Boolean(
      current?.result.proposals.some(proposal => (current.chapterStatus[proposal.chapterNumber] ?? 'pending') === 'pending'),
    )
    setStartChapter(nextRange.start)
    setEndChapter(nextRange.end)
    setLockedChapters(new Set())
    setConfirmingDiscard(false)
    setError(null)
    setFocusTarget(null)
    if (hasUnaccepted) {
      ownsSavedDraftRef.current = false
      commitPreview(null, { persist: false })
    } else {
      commitPreview(null, { persist: ownsSavedDraftRef.current })
    }
  }

  const handleToggleChapter = (chapterNumber: number, checked: boolean) => {
    const current = previewRef.current
    if (!current) return
    const proposal = current.result.proposals.find(item => item.chapterNumber === chapterNumber)
    if (!proposal) return
    const nextFields = checked ? changedFieldsOfRippleProposal(proposal) : []
    const updated: PreviewState = {
      ...current,
      checkedFieldsByChapter: {
        ...current.checkedFieldsByChapter,
        [chapterNumber]: nextFields,
      },
      activeChapterNumber: chapterNumber,
      activeField: nextFields[0] ?? current.activeField,
    }
    commitPreview(updated, { persist: ownsSavedDraftRef.current })
  }

  const handleToggleField = (chapterNumber: number, field: BlueprintRippleField, checked: boolean) => {
    const current = previewRef.current
    if (!current) return
    const proposal = current.result.proposals.find(item => item.chapterNumber === chapterNumber)
    if (!proposal) return
    const existing = new Set(current.checkedFieldsByChapter[chapterNumber] ?? [])
    if (checked) existing.add(field)
    else existing.delete(field)
    const ordered = changedFieldsOfRippleProposal(proposal).filter(candidate => existing.has(candidate))
    const updated: PreviewState = {
      ...current,
      checkedFieldsByChapter: {
        ...current.checkedFieldsByChapter,
        [chapterNumber]: ordered,
      },
      activeChapterNumber: chapterNumber,
      activeField: field,
    }
    commitPreview(updated, { persist: ownsSavedDraftRef.current })
  }

  const handleFocusField = (chapterNumber: number, field: BlueprintRippleField) => {
    const current = previewRef.current
    if (!current) return
    if (current.activeChapterNumber === chapterNumber && current.activeField === field) return
    const updated: PreviewState = {
      ...current,
      activeChapterNumber: chapterNumber,
      activeField: field,
    }
    commitPreview(updated, { persist: ownsSavedDraftRef.current })
  }

  const handleConfirmDiscard = () => {
    setConfirmingDiscard(false)
    setError(null)
    setFocusTarget(null)
    commitPreview(null, { persist: true })
    onClose()
  }

  const pendingProposals = preview
    ? preview.result.proposals.filter(proposal => (preview.chapterStatus[proposal.chapterNumber] ?? 'pending') === 'pending')
    : []
  const selectedPending = preview
    ? pendingProposals.filter(proposal => (
        !unsavedChapterNumbers.has(proposal.chapterNumber)
        && (preview.checkedFieldsByChapter[proposal.chapterNumber]?.length ?? 0) > 0
      ))
    : []
  const liveChangedChapters = useMemo(() => {
    const changed = new Set<number>()
    if (!preview) return changed
    for (const proposal of preview.result.proposals) {
      if ((preview.chapterStatus[proposal.chapterNumber] ?? 'pending') !== 'pending') continue
      const live = effectiveBlueprintByChapter.get(proposal.chapterNumber)
      if (!live || finalizedChapters.has(proposal.chapterNumber) || blueprintRippleHash(live) !== proposal.baseBlueprintHash) {
        changed.add(proposal.chapterNumber)
      }
    }
    return changed
  }, [preview, effectiveBlueprintByChapter, finalizedChapters])

  const handleClose = () => {
    if (busyMode !== 'idle') return
    if (ownsSavedDraftRef.current && preview && pendingProposals.length === 0) {
      persistDraftState(null)
    }
    onClose()
  }

  const hasNextBatch = chapterNumbers.some(chapter => chapter > endChapter)
  const listSeparator = text('、', ', ', '、')
  const seamText = [
    seamBefore ? text(`第 ${seamBefore.chapterNumber} 章`, `Chapter ${seamBefore.chapterNumber}`, `第${seamBefore.chapterNumber}章`) : null,
    seamAfter ? text(`第 ${seamAfter.chapterNumber} 章`, `Chapter ${seamAfter.chapterNumber}`, `第${seamAfter.chapterNumber}章`) : null,
  ].filter(Boolean).join(listSeparator)

  const applyLabel = applying
    ? text('写入中…', 'Applying…', '適用中…')
    : text(
      `写入已选的 ${selectedPending.length} 章`,
      `Apply ${selectedPending.length} selected ${pluralEn(selectedPending.length, 'chapter')}`,
      `選択した${selectedPending.length}章を書き込む`,
    )
  const generateIcon = generating
    ? <LoaderCircle size={14} className="stage-update-spin" aria-hidden="true" />
    : <Sparkles size={14} aria-hidden="true" />
  const generateLabel = generating
    ? text('生成预览中…', 'Generating preview…', 'プレビュー生成中…')
    : text('生成预览', 'Generate preview', 'プレビュー生成')

  const showFooterNextBatch = Boolean(
    preview && hasNextBatch && !preview.result.downstreamImpactWarning,
  )

  const footer = preview ? (
    <div className="stage-ripple-foot">
      <div className="stage-ripple-foot-left">
        {pendingProposals.length > 0 && (
          <span className="stage-ripple-foot-count">
            {text(
              `已选 ${selectedPending.length} / 共 ${pendingProposals.length}`,
              `${selectedPending.length} / ${pendingProposals.length} selected`,
              `選択 ${selectedPending.length} / 全${pendingProposals.length}`,
            )}
          </span>
        )}
        {showFooterNextBatch && (
          <Button variant="text" size="sm" disabled={applying} onClick={shiftToNextBatch}>
            {text('顺延微调下一批', 'Patch next batch', '次の範囲を続けて調整')}
          </Button>
        )}
        {pendingProposals.length > 0 && (
          <Button
            ref={discardTriggerRef}
            variant="text"
            size="sm"
            disabled={applying || confirmingDiscard}
            onClick={() => setConfirmingDiscard(true)}
          >
            {text('放弃提案…', 'Discard proposal…', '提案を破棄…')}
          </Button>
        )}
      </div>
      <div className="stage-ripple-foot-right">
        <Button variant="text" disabled={applying} onClick={() => { ownsSavedDraftRef.current = false; commitPreview(null, { persist: false }); setConfirmingDiscard(false); setError(null) }}>
          {text('返回调整', 'Back', '条件を変更')}
        </Button>
        <Button variant="text" disabled={applying} onClick={handleClose}>
          {text('取消', 'Cancel', 'キャンセル')}
        </Button>
        {pendingProposals.length > 0 && (
          <Button
            variant="primary"
            disabled={applying || selectedPending.length === 0}
            aria-busy={applying || undefined}
            onClick={() => void applyProposals(selectedPending)}
          >
            {applyLabel}
          </Button>
        )}
      </div>
    </div>
  ) : (
    <>
      <Button variant="secondary" disabled={generating} onClick={handleClose}>
        {text('取消', 'Cancel', 'キャンセル')}
      </Button>
      <Button
        variant="primary"
        disabled={!canGenerate}
        aria-busy={generating || undefined}
        onClick={() => void handleGenerate()}
      >
        {generateIcon}
        {generateLabel}
      </Button>
    </>
  )

  return (
    <InkDialog
      open={open}
      onOpenChange={next => { if (!next) handleClose() }}
      title={text('按指令局部微调蓝图', 'Ripple-patch blueprints', '指示でブループリントを部分調整')}
      description={text(
        `单次最多微调 ${MAX_BLUEPRINT_RIPPLE_CHAPTERS} 章，自动带入前后相邻章作为只读接缝锚点，确认差异后写入。`,
        `Adjust up to ${MAX_BLUEPRINT_RIPPLE_CHAPTERS} ${pluralEn(MAX_BLUEPRINT_RIPPLE_CHAPTERS, 'chapter')} per batch using adjacent chapters as read-only seam anchors. Review diffs before applying.`,
        `1回に最大${MAX_BLUEPRINT_RIPPLE_CHAPTERS}章まで調整できます。前後の章を読み取り専用の接続点として参照し、差分確認後に反映します。`,
      )}
      footer={footer}
    >
      <div className="stage-ripple">
        {preview ? (
          <BlueprintRipplePreview
            result={preview.result}
            chapterStatus={preview.chapterStatus}
            checkedFieldsByChapter={preview.checkedFieldsByChapter}
            appliedFieldsByChapter={preview.appliedFieldsByChapter}
            draftedChapters={draftedChapters}
            unsavedChapters={unsavedChapterNumbers}
            liveChangedChapters={liveChangedChapters}
            initialFocusTarget={focusTarget}
            confirmingDiscard={confirmingDiscard}
            discardTriggerRef={discardTriggerRef}
            hasNextBatch={hasNextBatch}
            applying={applying}
            error={error}
            listSeparator={listSeparator}
            onToggleChapter={handleToggleChapter}
            onToggleField={handleToggleField}
            onFocusField={handleFocusField}
            onShiftNextBatch={shiftToNextBatch}
            onConfirmDiscard={handleConfirmDiscard}
            onCancelDiscard={() => setConfirmingDiscard(false)}
          />
        ) : (
          <BlueprintRippleConfig
            chapterNumbers={chapterNumbers}
            startChapter={startChapter}
            endChapter={endChapter}
            rangeCount={rangeBlueprints.length}
            seamText={seamText}
            rangeExceeded={rangeExceeded}
            unsavedInRange={unsavedInRange}
            finalizedInRange={finalizedInRange}
            editableInRange={editableInRange}
            allFinalized={allFinalized}
            allChaptersLocked={allChaptersLocked}
            allFieldsLocked={allFieldsLocked}
            targetField={targetField}
            instruction={instruction}
            effectiveModelId={effectiveModelId}
            generationModels={generationModels}
            defaultModelId={defaultModelId}
            lockedChapters={effectiveLockedChapters}
            lockedFields={lockedFields}
            generating={generating}
            error={error}
            savedDraftSummary={existingSavedDraftSummary}
            onResumeSavedDraft={resumeSavedDraftInDialog}
            onRangeChange={handleRangeChange}
            onModelChange={setSelectedModel}
            onTargetFieldChange={nextField => { setTargetField(nextField); setError(null) }}
            onInstructionChange={setInstruction}
            onToggleLockedChapter={toggleLockedChapter}
            onToggleLockedField={toggleLockedField}
          />
        )}
      </div>
    </InkDialog>
  )
}
