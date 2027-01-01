import { useCallback, useEffect, useRef, useState } from 'react'
import { useProjectStore } from '../../stores/project-store'
import { guardArchitectureGeneration, guardCharacterRegeneration } from '../../services/workflow-guards'
import { ARCH_STEP_NAMES, createDefaultArchitectureSelection, type ArchStepKey } from '../../services/architecture-step-selection'
import { toast } from '../ui/Toast'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { ipc } from '../../services/ipc-client'
import { pluralEn } from '../../shared/plural-en'
import { assertPlanningActionRange, DEFAULT_PLANNING_ACTION_CHAPTERS, DEFAULT_PLANNING_TARGET_UNITS, parsePlanningTargetUnits, PLANNING_ACTION_CHAPTER_LIMIT, PLANNING_TARGET_UNITS_LIMIT, plotOutlineLastChapter, plotOutlineNextChapter, plotOutlineRangeEffect, type PlotOutlineRangeEffect, type PlotOutlineRangeSource } from '../../shared/plot-outline-contract'
import { failureText, displayedErrorMessage } from '../../i18n/app-errors'
import { translate } from '../../i18n/core'
import { usePlanningRunModel } from './use-planning-run-model'

export type ArchStepMark = 'overwrite' | 'keep' | 'new' | 'continue' | 'invalid'

const chapterRange = (from: number, to: number) => from === to ? String(from) : `${from}–${to}`

const MARK_TEXT: Record<ArchStepMark, readonly [string, string, string]> = {
  overwrite: ['将覆盖', 'Overwrite', '上書き'],
  keep: ['保留', 'Keep', '残す'],
  new: ['新生成', 'New', '新規生成'],
  continue: ['续写', 'Continue', '続きを生成'],
  invalid: ['范围无效', 'Invalid range', '範囲が無効'],
}

export interface ArchitectureConfirmFormOptions {
  isOpen: boolean
  onClose: () => void
  archStatus: Record<string, boolean>
  confirmed?: Record<string, boolean>
  initialSelectedSteps?: ArchStepKey[]
  initialSynopsisRange?: { from: number; to: number } | null
  synopsisSource: PlotOutlineRangeSource
  onConfirm: (
    selectedSteps: ArchStepKey[],
    stepGuidance: Record<string, string>,
    synopsisRange?: { from: number; to: number },
    targetUnits?: number,
    generationModelId?: string,
  ) => Promise<void>
}

export function useArchitectureConfirmForm({
  isOpen, onClose, archStatus, confirmed = archStatus, initialSelectedSteps, initialSynopsisRange = null, synopsisSource, onConfirm,
}: ArchitectureConfirmFormOptions) {
  const currentProject = useProjectStore(s => s.currentProject)
  const text = useLocaleStore(s => s.text)
  const t = useLocaleStore(s => s.t)
  const activeProjectKey = currentProject ? `${currentProject.id}:${currentProject.sessionLease}` : ''
  const runModel = usePlanningRunModel(isOpen, activeProjectKey)

  const [checked, setChecked] = useState<Record<ArchStepKey, boolean>>(() => {
    return createDefaultArchitectureSelection(confirmed, initialSelectedSteps)
  })
  const wasOpen = useRef(false)

  const [stepGuidance, setStepGuidance] = useState<Record<string, string>>({})
  const [showGuidance, setShowGuidance] = useState(false)
  const [synopsisFrom, setSynopsisFrom] = useState('')
  const [synopsisTo, setSynopsisTo] = useState('')
  const [targetUnits, setTargetUnits] = useState(String(DEFAULT_PLANNING_TARGET_UNITS))
  const [preferenceLoading, setPreferenceLoading] = useState(true)
  const [isConfirming, setIsConfirming] = useState(false)
  const [guardError, setGuardError] = useState<string | null>(null)

  useEffect(() => {
    if (!isOpen) return
    let disposed = false
    void ipc.invoke('config:get').then(config => {
      if (!disposed) setTargetUnits(String(parsePlanningTargetUnits(config.outlineTargetUnits)))
    }).catch(error => {
      if (!disposed) setGuardError(displayedErrorMessage(currentInterfaceLocale(), error))
    }).finally(() => { if (!disposed) setPreferenceLoading(false) })
    return () => { disposed = true; setPreferenceLoading(true) }
  }, [isOpen])

  const resetChecked = useCallback(() => {
    const defaults = initialSynopsisRange
      ? { premise: false, characters: false, worldbuilding: false, synopsis: true }
      : createDefaultArchitectureSelection(confirmed, initialSelectedSteps)
    if (initialSynopsisRange) {
      setSynopsisFrom(String(initialSynopsisRange.from))
      setSynopsisTo(String(Math.min(initialSynopsisRange.to, initialSynopsisRange.from + PLANNING_ACTION_CHAPTER_LIMIT - 1)))
    } else {
      const total = Number(currentProject?.novelConfig.totalChapters) || 0
      const next = plotOutlineNextChapter(synopsisSource)
      setSynopsisFrom(String(next))
      setSynopsisTo(String(Math.min(total, next + DEFAULT_PLANNING_ACTION_CHAPTERS - 1)))
    }
    setChecked(defaults)
  }, [confirmed, currentProject?.novelConfig.totalChapters, initialSelectedSteps, initialSynopsisRange, synopsisSource])

  useEffect(() => {
    if (isOpen && !wasOpen.current) {
      resetChecked()
    }
    wasOpen.current = isOpen
  }, [isOpen, resetChecked])

  const toggleStep = (key: ArchStepKey) =>
    setChecked(prev => ({ ...prev, [key]: !prev[key] }))
  const setAll = (value: boolean) => setChecked({ premise: value, characters: value, worldbuilding: value, synopsis: value })

  const selectedSteps = (Object.keys(checked) as ArchStepKey[]).filter(k => checked[k])
  const noneSelected = selectedSteps.length === 0
  const config = currentProject?.novelConfig
  const totalChapters = Number(config?.totalChapters) > 0 ? Number(config?.totalChapters) : 0
  const from = Number(synopsisFrom)
  const to = Number(synopsisTo)

  const rangeFilled = Boolean(checked.synopsis && synopsisFrom.trim() && synopsisTo.trim()
    && Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 1 && to >= from)
  const outOfBounds = rangeFilled && (to - from + 1 > PLANNING_ACTION_CHAPTER_LIMIT || (totalChapters > 0 && to > totalChapters))
  const boundsIssue = totalChapters === 0
    ? t('error.plotOutlineRangeTooLong', { limit: PLANNING_ACTION_CHAPTER_LIMIT })
    : t('error.plotOutlineRangeOutOfBounds', { totalChapters, limit: Math.min(PLANNING_ACTION_CHAPTER_LIMIT, totalChapters) })

  const synopsisEffect: PlotOutlineRangeEffect | null = rangeFilled && !outOfBounds
    ? plotOutlineRangeEffect(synopsisSource, { from, to })
    : null

  const synopsisRangeIssueText = (): string | null => {
    if (outOfBounds) return boundsIssue
    if (synopsisEffect?.kind !== 'invalid') return null
    if (!synopsisSource.synopsis.trim()) return t('error.plotOutlineRangeNoOutline')
    if (!synopsisEffect.hasEntries) return t('error.plotOutlineRangeNoHeadings')
    const { orderIssue, lastChapter } = synopsisEffect
    if (!orderIssue && lastChapter < 1) return t('error.plotOutlineRangePrologueOnly', { from })
    if (orderIssue?.kind === 'duplicate') return t('error.plotOutlineRangeDuplicateChapter', { chapter: orderIssue.chapter })
    if (orderIssue) return t('error.plotOutlineRangeOutOfOrder')
    if (from > lastChapter + 1) return t('error.plotOutlineRangeSkipsAhead', { lastChapter, from, nextChapter: lastChapter + 1 })
    return t('error.plotOutlineRangeSplitsEntry')
  }
  const synopsisRangeIssue = synopsisRangeIssueText()

  const synopsisEffectNote = (): string | null => {
    if (!synopsisEffect) return null
    if (synopsisEffect.kind === 'continue') {
      const range = chapterRange(from, to)
      const follow = from === to ? `Chapter ${from} follows` : `Chapters ${range} follow`
      return synopsisEffect.after === 0
        ? text(`接在序章之后写第 ${range} 章，序章不动。`, `${follow} the prologue. The prologue stays as it is.`, `プロローグに続けて第${range}章を書きます。プロローグはそのまま残します。`)
        : text(`接在第 ${synopsisEffect.after} 章之后写第 ${range} 章，已有章节不动。`, `${follow} chapter ${synopsisEffect.after}. Existing chapters stay as they are.`, `第${synopsisEffect.after}章に続けて第${range}章を書きます。既存の章はそのまま残します。`)
    }
    if (synopsisEffect.kind !== 'overwrite') return null
    if (synopsisEffect.whole) return text('已有大纲没有按章的标题，整份按本次结果替换。', 'The existing outline has no chapter headings, so it is replaced whole.', '既存のアウトラインに章ごとの見出しがないため、全体を今回の結果で置き換えます。')
    const { from: first, to: last, lastChapter, prologue } = synopsisEffect
    const range = chapterRange(first, last)
    const chapters = [
      ...(first > 1 ? [chapterRange(1, first - 1)] : []),
      ...(lastChapter > last ? [chapterRange(last + 1, lastChapter)] : []),
    ]
    const replacedCount = last - first + 1
    const keptCount = lastChapter - replacedCount
    const replaced = text(
      `第 ${range} 章按本次结果替换`,
      `${pluralEn(replacedCount, 'Chapter')} ${range} ${pluralEn(replacedCount, 'is', 'are')} replaced`,
      `第${range}章を今回の結果で置き換え`,
    )
    const keptChapters = chapters.length ? text(
      `第 ${chapters.join('、')} 章`,
      `${pluralEn(keptCount, prologue ? 'chapter' : 'Chapter')} ${chapters.join(' and ')}`,
      `第${chapters.join('、')}章`,
    ) : ''
    if (prologue) {
      return keptChapters
        ? text(`${replaced}，序章与${keptChapters}原样保留。`, `${replaced}. The prologue and ${keptChapters} stay as they are.`, `${replaced}、プロローグと${keptChapters}はそのまま残します。`)
        : text(`${replaced}，序章原样保留。`, `${replaced}. The prologue stays as it is.`, `${replaced}、プロローグはそのまま残します。`)
    }
    return keptChapters
      ? text(`${replaced}，${keptChapters}原样保留。`, `${replaced}. ${keptChapters} ${pluralEn(keptCount, 'stays as it is', 'stay as they are')}.`, `${replaced}、${keptChapters}はそのまま残します。`)
      : text(`${replaced}。`, `${replaced}.`, `${replaced}ます。`)
  }

  const stepMark = (key: ArchStepKey): ArchStepMark => {
    if (!checked[key]) return archStatus[key] ? 'keep' : 'new'
    if (key !== 'synopsis') return archStatus[key] ? 'overwrite' : 'new'
    if (!synopsisEffect) return outOfBounds ? 'invalid' : archStatus.synopsis ? 'overwrite' : 'new'
    return synopsisEffect.kind
  }

  const markLabel = (key: ArchStepKey): string => {
    const mark = stepMark(key)
    if (key === 'synopsis' && mark === 'overwrite' && synopsisEffect?.kind === 'overwrite' && !synopsisEffect.whole) {
      const range = chapterRange(synopsisEffect.from, synopsisEffect.to)
      return text(`将覆盖第 ${range} 章`, `Overwrite ch. ${range}`, `第${range}章を上書き`)
    }
    return text(...MARK_TEXT[mark])
  }

  const statusLabel = (key: ArchStepKey): string => {
    if (confirmed[key]) return text('已确认', 'Confirmed', '確認済み')
    const prologueOnly = key === 'synopsis' && plotOutlineLastChapter(synopsisSource.synopsis) === 0
    return archStatus[key] && !prologueOnly ? text('不完整', 'Incomplete', '未完成') : text('待生成', 'Not started', '生成待ち')
  }

  const resolveSynopsisRange = (): { ok: true; range?: { from: number; to: number } } | { ok: false; message?: string } => {
    if (!checked.synopsis) return { ok: true }
    if (synopsisRangeIssue) return { ok: false, message: synopsisRangeIssue }
    const range = { from, to }
    try { assertPlanningActionRange(range) } catch { return { ok: false } }
    return range.to <= totalChapters ? { ok: true, range } : { ok: false }
  }

  const handleConfirm = async () => {
    if (noneSelected) return
    const frozenSelectedModelId = runModel.selectedModelId
    setIsConfirming(true)
    try {
      const configGuard = guardArchitectureGeneration()
      if (!configGuard.ok) {
        setGuardError(failureText(currentInterfaceLocale(), configGuard.note && { note: configGuard.note }))
        return
      }

      const resolution = resolveSynopsisRange()
      if (!resolution.ok) {
        // i18n-exempt: resolveSynopsisRange 的 message 是本文件按界面语言写好的范围说明
        setGuardError(resolution.message || boundsIssue)
        return
      }

      if (selectedSteps.includes('characters') && archStatus.characters) {
        const charGuard = await guardCharacterRegeneration()
        if (!charGuard.ok) {
          setGuardError(failureText(currentInterfaceLocale(), charGuard.note && { note: charGuard.note }))
          return
        }
      }

      const resolvedModel = runModel.resolveForSubmit(frozenSelectedModelId)
      if (!resolvedModel.ok) {
        setGuardError(translate(currentInterfaceLocale(), resolvedModel.errorKey))
        return
      }

      setGuardError(null)
      let target: number | undefined
      if (checked.synopsis) {
        try { target = parsePlanningTargetUnits(Number(targetUnits)) } catch {
          setGuardError(t('error.outlineTargetUnitsInvalid', { limit: PLANNING_TARGET_UNITS_LIMIT }))
          return
        }
        const saved = await ipc.invoke('config:set', { outlineTargetUnits: target }).then(result => result.success, () => false)
        if (!saved) {
          setGuardError(t('error.outlineTargetSaveFailed'))
          return
        }
      }
      if (resolvedModel.modelId) {
        await onConfirm(selectedSteps, stepGuidance, resolution.range, target, resolvedModel.modelId)
      } else {
        await onConfirm(selectedSteps, stepGuidance, resolution.range, target)
      }
      onClose()
      const stepNames = selectedSteps.map(k => text(...ARCH_STEP_NAMES[k])).join(text('、', ', ', '、'))
      toast.info(text(`已提交：正在生成${stepNames}...`, `Submitted: generating ${stepNames}...`, `受け付けました。${stepNames}を生成しています。`))
    } catch (error) {
      setGuardError(displayedErrorMessage(currentInterfaceLocale(), error))
    } finally {
      setIsConfirming(false)
    }
  }

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      onClose()
    } else {
      resetChecked()
    }
  }

  return {
    config,
    checked,
    toggleStep,
    setAll,
    selectedSteps,
    noneSelected,
    stepMark,
    markLabel,
    statusLabel,
    synopsisRangeIssue,
    synopsisEffectNote: synopsisEffectNote(),
    stepGuidance,
    setStepGuidance: (key: ArchStepKey, value: string) => setStepGuidance(prev => ({ ...prev, [key]: value })),
    showGuidance,
    setShowGuidance,
    synopsisFrom,
    setSynopsisFrom,
    synopsisTo,
    setSynopsisTo,
    targetUnits,
    setTargetUnits,
    preferenceLoading,
    isConfirming,
    guardError,
    totalChapters,
    generationModels: runModel.generationModels,
    defaultModelId: runModel.defaultModelId,
    selectedModelId: runModel.selectedModelId,
    setModelId: (next: string | null) => {
      runModel.setModelId(next)
      setGuardError(null)
    },
    modelSelectionError: runModel.modelSelectionError,
    handleConfirm,
    handleOpenChange,
  }
}
