import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { LoaderCircle, Sparkles, WandSparkles } from 'lucide-react'
import { routeStageModel } from '../../../shared/model-stage-routing'
import { isGenerationModel, preferredGenerationModelId } from '../../../services/chapter-write-launch'
import type { PatchFieldResult } from '../../../services/workflows/commands/patch-field.command'
import { useLLMStore } from '../../../stores/llm-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { caughtFailure, failureText } from '../../../i18n/app-errors'
import { Button } from '../../ui/Button'
import { useAnchoredLayer } from '../../ui/use-anchored-layer'
import { FieldDiff } from './FieldDiff'
import { StageModelSelect } from './StageModelSelect'

export interface SingleFieldPatchPopoverProps {
  targetKey?: string
  mode: 'patch' | 'expand'
  previewVariant?: 'setup' | 'character'
  fieldLabel: string
  currentValue: string
  disabled?: boolean
  disabledReason?: string | null
  align?: 'start' | 'end'
  triggerClassName?: string
  triggerLabelMode?: 'aria-label' | 'sr-only'
  onGenerate: (instruction: string, modelId: string | null, signal?: AbortSignal) => Promise<PatchFieldResult>
  onAccept: (patchedText: string) => void
  onRewrite?: (modelId: string | null) => void
  rewriteDisabled?: boolean
}

type PatchPopoverState =
  | { kind: 'idle' }
  | { kind: 'generating'; baselineValue: string; requestId: number }
  | { kind: 'preview'; baselineValue: string; result: PatchFieldResult }
  | { kind: 'error'; message: string }

export default function SingleFieldPatchPopover({
  targetKey,
  mode,
  previewVariant = 'setup',
  fieldLabel,
  currentValue,
  disabled = false,
  disabledReason = null,
  align = 'end',
  triggerClassName,
  triggerLabelMode = 'aria-label',
  onGenerate,
  onAccept,
  onRewrite,
  rewriteDisabled = false,
}: SingleFieldPatchPopoverProps) {
  const text = useLocaleStore(s => s.text)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const planningModelId = useLLMStore(s => routeStageModel('planning', s).modelId)
  const layer = useAnchoredLayer(align)
  const { open, layerId, anchorRef, triggerRef, layerRef, renderLayer, toggle, close } = layer

  const [instruction, setInstruction] = useState('')
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  const [state, setState] = useState<PatchPopoverState>({ kind: 'idle' })
  const requestSeq = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const wasOpen = useRef(open)
  const lastTargetKey = useRef(targetKey)

  const titleId = useId()
  const instructionId = useId()
  const modelId = useId()
  const reasonId = useId()

  const invalidateInFlight = useCallback(() => {
    requestSeq.current += 1
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  useEffect(() => {
    return () => {
      invalidateInFlight()
    }
  }, [invalidateInFlight])

  useEffect(() => {
    if (open) {
      const target = textareaRef.current && !textareaRef.current.disabled
        ? textareaRef.current
        : layerRef.current
      target?.focus()
    } else if (wasOpen.current) {
      invalidateInFlight()
      setState({ kind: 'idle' })
      setInstruction('')
    }
    wasOpen.current = open
  }, [open, layerRef, invalidateInFlight])

  useEffect(() => {
    if (lastTargetKey.current === targetKey) return
    lastTargetKey.current = targetKey
    invalidateInFlight()
    setState({ kind: 'idle' })
    setInstruction('')
    close(false)
  }, [targetKey, close, invalidateInFlight])

  const generationModels = models.filter(isGenerationModel)
  const effectiveModelId = selectedModel ?? preferredGenerationModelId(models, planningModelId)
  const busy = state.kind === 'generating'
  const stale = state.kind === 'preview' && currentValue !== state.baselineValue
  const instructionRequired = mode === 'patch' && !instruction.trim()

  const triggerText = mode === 'expand'
    ? text('AI 补全…', 'AI fill…', 'AIで補完…')
    : text('AI 微调…', 'AI tweak…', 'AIで微調整…')
  const triggerAria = mode === 'expand'
    ? text(`AI 补全「${fieldLabel}」`, `Fill “${fieldLabel}” with AI`, `AIで「${fieldLabel}」を補完`)
    : text(`AI 微调「${fieldLabel}」`, `Tweak “${fieldLabel}” with AI`, `AIで「${fieldLabel}」を微調整`)
  const popoverTitle = triggerAria

  const resetAndClose = () => {
    invalidateInFlight()
    setState({ kind: 'idle' })
    setInstruction('')
    close(true)
  }

  const handleGenerate = async () => {
    if (busy || !effectiveModelId || instructionRequired) return
    invalidateInFlight()
    const nextRequestId = requestSeq.current
    const controller = new AbortController()
    abortRef.current = controller
    const baselineValue = currentValue
    setState({ kind: 'generating', baselineValue, requestId: nextRequestId })
    try {
      const result = await onGenerate(instruction.trim(), effectiveModelId, controller.signal)
      if (requestSeq.current !== nextRequestId) return
      abortRef.current = null
      setState({ kind: 'preview', baselineValue, result })
    } catch (error) {
      if (requestSeq.current !== nextRequestId) return
      abortRef.current = null
      setState({
        kind: 'error',
        message: failureText(currentInterfaceLocale(), caughtFailure(error)),
      })
    }
  }

  const handleAccept = () => {
    if (state.kind !== 'preview' || currentValue !== state.baselineValue) return
    onAccept(state.result.patchedText)
    resetAndClose()
  }

  const handleRewrite = () => {
    if (!onRewrite || busy || rewriteDisabled || !effectiveModelId) return
    resetAndClose()
    onRewrite(effectiveModelId)
  }

  const renderActions = () => {
    if (state.kind === 'preview') {
      return (
        <>
          <Button variant="text" size="sm" onClick={resetAndClose}>
            {text('放弃', 'Discard', '破棄')}
          </Button>
          <Button variant="secondary" size="sm" disabled={busy || !effectiveModelId || instructionRequired} onClick={() => void handleGenerate()}>
            {text('重新生成预览', 'Regenerate preview', 'プレビュー再生成')}
          </Button>
          <Button variant="primary" size="sm" disabled={stale} onClick={handleAccept}>
            {text('采用修改', 'Apply change', '変更を適用')}
          </Button>
        </>
      )
    }
    const generateLabel = busy
      ? text('生成预览中…', 'Generating preview…', 'プレビュー生成中…')
      : text('生成预览', 'Generate preview', 'プレビュー生成')
    return (
      <>
        {onRewrite && (
          <Button
            variant="text"
            size="sm"
            className="stage-field-patch-rewrite"
            disabled={busy || rewriteDisabled || !effectiveModelId}
            onClick={handleRewrite}
          >
            {text('整段重写', 'Rewrite whole field', '全文を書き直す')}
          </Button>
        )}
        <Button variant="text" size="sm" disabled={busy} onClick={resetAndClose}>
          {text('取消', 'Cancel', 'キャンセル')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busy || !effectiveModelId || instructionRequired}
          aria-busy={busy || undefined}
          onClick={() => void handleGenerate()}
        >
          {busy && <LoaderCircle size={13} className="stage-update-spin" aria-hidden="true" />}
          {generateLabel}
        </Button>
      </>
    )
  }

  const triggerDisabled = disabled || disabledReason !== null

  return (
    <div className="pi-anchor stage-field-patch-anchor" ref={anchorRef}>
      <Button
        ref={triggerRef}
        variant="text"
        size="sm"
        className={triggerClassName ? `stage-field-patch-trigger ${triggerClassName}` : 'stage-field-patch-trigger'}
        disabled={triggerDisabled}
        aria-label={triggerLabelMode === 'aria-label' ? triggerAria : undefined}
        aria-describedby={disabledReason ? reasonId : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? layerId : undefined}
        onClick={toggle}
      >
        {mode === 'expand'
          ? <Sparkles size={13} aria-hidden="true" />
          : <WandSparkles size={13} aria-hidden="true" />}
        {triggerLabelMode === 'sr-only' ? (
          <>
            <span aria-hidden="true">{triggerText}</span>
            <span className="stage-visually-hidden">{triggerAria}</span>
          </>
        ) : triggerText}
      </Button>
      {disabledReason && <span id={reasonId} className="stage-visually-hidden">{disabledReason}</span>}

      {open && renderLayer(
        <div
          id={layerId}
          ref={layerRef}
          role="dialog"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="pi-popover stage-field-patch-pop"
          data-align={align}
          data-preview-variant={previewVariant}
        >
          <h3 id={titleId} className="pi-popover-title">{popoverTitle}</h3>

          <div className="pi-field">
            <label htmlFor={instructionId}>
              {mode === 'expand'
                ? text('补全方向', 'Direction', '補完の方向性')
                : text('修改要求', 'Instruction', '修正の指示')}
              {mode === 'expand' && <> <em>{text('可选', 'Optional', '任意')}</em></>}
            </label>
            <textarea
              ref={textareaRef}
              id={instructionId}
              className="pi-input stage-field-patch-input"
              rows={2}
              value={instruction}
              disabled={busy}
              placeholder={mode === 'expand'
                ? text('留空则按上下文补全；也可写一句方向', 'Leave blank to fill from context, or add a brief direction', '空欄なら文脈から補完します。方向性を1文で書くこともできます')
                : text('用一句话说明怎么改，如：加一条代价、语气更克制', 'Describe the tweak in one sentence, e.g. add a cost or make it tighter', '1文で指示を書いてください（例：代償を加える、より控えめに）')}
              onChange={event => setInstruction(event.target.value)}
            />
          </div>

          <StageModelSelect
            id={modelId}
            value={effectiveModelId}
            models={generationModels}
            defaultModelId={defaultModelId}
            disabled={busy}
            hint={text('只用于这一次', 'This run only', '今回のみ')}
            onChange={setSelectedModel}
          />

          {state.kind === 'error' && (
            <p className="stage-field-patch-alert" role="alert">{state.message}</p>
          )}

          {state.kind === 'preview' && (
            <div className="stage-field-patch-preview">
              <p className="stage-field-patch-heading">{text('改后', 'After', '変更後')}</p>
              <div className="stage-field-patch-diff-box" aria-label={text('改动对比', 'Changes', '変更の比較')}>
                <FieldDiff before={state.baselineValue} after={state.result.patchedText} />
              </div>
              {stale && (
                <p className="stage-field-patch-alert" role="alert">
                  {text('生成期间这一栏被你改过，已保留你的修改。', 'This field changed while generating. Your edits are kept.', '生成中にこの欄が変更されたため、あなたの編集を保持しています。')}
                </p>
              )}
            </div>
          )}

          <div className="stage-field-patch-actions">
            {renderActions()}
          </div>
        </div>,
      )}
    </div>
  )
}
