import { useEffect, useMemo, useRef, useState } from 'react'
import { LoaderCircle, Sparkles } from 'lucide-react'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  MAX_BLUEPRINT_RIPPLE_CHAPTERS,
  applyRipplePatchToBlueprint,
  blueprintRippleHash,
  defaultRippleBatchRange,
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
import { useLLMStore } from '../../../stores/llm-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { caughtFailure, failureText, resultFailure } from '../../../i18n/app-errors'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'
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
  finalizedChapters: ReadonlySet<number>
  draftedChapters: ReadonlySet<number>
  unsavedChapterNumbers: ReadonlySet<number>
}

interface PreviewState {
  result: BlueprintRipplePatchResult
  checkedChapters: ReadonlySet<number>
  chapterStatus: Readonly<Record<number, ChapterApplyState>>
}

interface AppliedBlueprintOverride {
  baseHash: string
  patch: BlueprintRipplePatchFields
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
  const key = `${props.projectKey}:${props.open ? 'open' : 'closed'}:${props.initialStart}:${props.initialEnd}:${props.initialInstruction ?? ''}`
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
  finalizedChapters,
  draftedChapters,
  unsavedChapterNumbers,
}: BlueprintRippleDialogProps) {
  const text = useLocaleStore(s => s.text)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const planningModelId = useLLMStore(s => routeStageModel('planning', s).modelId)

  const [startChapter, setStartChapter] = useState(initialStart)
  const [endChapter, setEndChapter] = useState(initialEnd)
  const [instruction, setInstruction] = useState(initialInstruction ?? '')
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  const [lockedChapters, setLockedChapters] = useState<ReadonlySet<number>>(() => new Set())
  const [lockedFields, setLockedFields] = useState<ReadonlySet<BlueprintRippleField>>(() => new Set())
  const [busyMode, setBusyMode] = useState<'idle' | 'generating' | 'applying'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [appliedOverrides, setAppliedOverrides] = useState<Readonly<Record<number, readonly AppliedBlueprintOverride[]>>>({})
  const [freshBlueprints, setFreshBlueprints] = useState<{
    propSnapshot: readonly ChapterBlueprint[]
    items: readonly ChapterBlueprint[]
  } | null>(null)
  const [staleSnapshot, setStaleSnapshot] = useState<readonly ChapterBlueprint[] | null>(null)
  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)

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

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [])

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
  const allFieldsLocked = lockedFields.size >= BLUEPRINT_RIPPLE_FIELDS.length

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
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setBusyMode('generating')
    setError(null)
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
        allBlueprints: activeBlueprints,
        finalizedChapters,
        lockedChapters: activeRange.effectiveLockedChapters,
        lockedFields,
        modelId: effectiveModelId,
        signal: controller.signal,
      })
      if (!isActiveGeneration()) return
      setPreview({
        result: nextResult,
        checkedChapters: new Set(nextResult.proposals.map(item => item.chapterNumber)),
        chapterStatus: Object.fromEntries(nextResult.proposals.map(item => [item.chapterNumber, 'pending' as const])),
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
    if (applying || proposals.length === 0) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    setBusyMode('applying')
    setError(null)
    try {
      const items: BlueprintRippleApplyItem[] = proposals.map(proposal => ({
        chapterNumber: proposal.chapterNumber,
        baseBlueprintHash: proposal.baseBlueprintHash,
        patch: proposal.after,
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
          for (const proposal of proposals) {
            if (appliedSet.has(proposal.chapterNumber)) {
              const existing = previous[proposal.chapterNumber] ?? []
              next[proposal.chapterNumber] = [
                ...existing,
                { baseHash: proposal.baseBlueprintHash, patch: proposal.after },
              ]
            }
          }
          return next
        })
      }
      setPreview(current => {
        if (!current) return null
        const nextStatus = { ...current.chapterStatus }
        for (const chapter of appliedChapters) nextStatus[chapter] = 'accepted'
        for (const chapter of staleChapters) nextStatus[chapter] = 'stale'
        const nextChecked = new Set(current.checkedChapters)
        for (const chapter of [...appliedChapters, ...staleChapters]) nextChecked.delete(chapter)
        return { ...current, chapterStatus: nextStatus, checkedChapters: nextChecked }
      })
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
    setStartChapter(nextRange.start)
    setEndChapter(nextRange.end)
    setLockedChapters(new Set())
    setPreview(null)
    setError(null)
  }

  const handleToggleChecked = (chapterNumber: number, checked: boolean) => {
    setPreview(current => {
      if (!current) return null
      const nextChecked = new Set(current.checkedChapters)
      if (checked) nextChecked.add(chapterNumber)
      else nextChecked.delete(chapterNumber)
      return { ...current, checkedChapters: nextChecked }
    })
  }

  const pendingProposals = preview
    ? preview.result.proposals.filter(proposal => (preview.chapterStatus[proposal.chapterNumber] ?? 'pending') === 'pending')
    : []
  const selectedPending = preview
    ? pendingProposals.filter(proposal => preview.checkedChapters.has(proposal.chapterNumber))
    : []
  const hasNextBatch = chapterNumbers.some(chapter => chapter > endChapter)
  const listSeparator = text('、', ', ', '、')
  const seamText = [
    seamBefore ? text(`第 ${seamBefore.chapterNumber} 章`, `Chapter ${seamBefore.chapterNumber}`, `第${seamBefore.chapterNumber}章`) : null,
    seamAfter ? text(`第 ${seamAfter.chapterNumber} 章`, `Chapter ${seamAfter.chapterNumber}`, `第${seamAfter.chapterNumber}章`) : null,
  ].filter(Boolean).join(listSeparator)

  const applyLabel = applying
    ? text('写入中…', 'Applying…', '適用中…')
    : text(
      `全部接受已勾选（${selectedPending.length} 章）`,
      `Apply ${selectedPending.length} selected ${pluralEn(selectedPending.length, 'chapter')}`,
      `選択した${selectedPending.length}章をすべて適用`,
    )
  const generateIcon = generating
    ? <LoaderCircle size={14} className="stage-update-spin" aria-hidden="true" />
    : <Sparkles size={14} aria-hidden="true" />
  const generateLabel = generating
    ? text('生成微调预览中…', 'Generating preview…', 'プレビュー生成中…')
    : text('生成微调预览', 'Generate preview', 'プレビュー生成')

  const footer = preview ? (
    <>
      <Button variant="text" disabled={applying} onClick={() => { setPreview(null); setError(null) }}>
        {text('返回调整', 'Back', '条件を変更')}
      </Button>
      <Button variant="secondary" disabled={applying} onClick={onClose}>
        {text('关闭', 'Close', '閉じる')}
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
    </>
  ) : (
    <>
      <Button variant="secondary" disabled={generating} onClick={onClose}>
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
      onOpenChange={next => { if (!next && busyMode === 'idle') onClose() }}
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
            checkedChapters={preview.checkedChapters}
            draftedChapters={draftedChapters}
            hasNextBatch={hasNextBatch}
            applying={applying}
            error={error}
            listSeparator={listSeparator}
            onToggleChecked={handleToggleChecked}
            onApplyOne={proposal => void applyProposals([proposal])}
            onShiftNextBatch={shiftToNextBatch}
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
            instruction={instruction}
            effectiveModelId={effectiveModelId}
            generationModels={generationModels}
            defaultModelId={defaultModelId}
            lockedChapters={effectiveLockedChapters}
            lockedFields={lockedFields}
            generating={generating}
            error={error}
            onRangeChange={handleRangeChange}
            onModelChange={setSelectedModel}
            onInstructionChange={setInstruction}
            onToggleLockedChapter={toggleLockedChapter}
            onToggleLockedField={toggleLockedField}
          />
        )}
      </div>
    </InkDialog>
  )
}
