import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { FileUp, LoaderCircle, Sparkles } from 'lucide-react'
import { caughtFailure, failureText, resultFailure, titledFallback } from '../../../i18n/app-errors'
import type { LocalizedText } from '../../../i18n/core'
import { ipc } from '../../../services/ipc-client'
import { isGenerationModel, preferredGenerationModelId } from '../../../services/chapter-write-launch'
import { AnalyzeWritingStyleCommand } from '../../../services/workflows/commands/analyze-style.command'
import { composeWritingStyleApplication, type WritingStyleApplyMode } from '../../../services/workflows/import-suggestions'
import { note } from '../../../shared/failure'
import { pluralEn } from '../../../shared/plural-en'
import { routeStageModel } from '../../../shared/model-stage-routing'
import {
  estimateStyleAnalysisTokens,
  estimateTextTokens,
  type StyleSampleSelectionStats,
} from '../../../shared/style-sample-selection'
import { resolveWritingLanguage, type WritingLanguage } from '../../../shared/writing-language'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type WorkflowContext } from '../../../stores/workflow-store'
import { randomUUID } from '../../../utils/id'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { InkDialog } from '../InkDialog'
import { StageModelSelect } from '../shared/StageModelSelect'
import { StyleDraftReview } from '../shared/StyleDraftReview'

export interface StyleSampleExtractDialogProps {
  open: boolean
  projectKey: string
  currentValue: string
  onClose: () => void
  onApply: (writingStyle: string) => void
}

interface SelectedFileInfo {
  displayName: string
  chapterCount?: number
  sampledChapterCount?: number
  chapterTitles?: string[]
  styleSample?: StyleSampleSelectionStats
}

const kTokens = (tokens: number) => `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`

function formatSourceFileBadge(
  sourceFile: SelectedFileInfo,
  writingLanguage: WritingLanguage,
  text: LocalizedText,
): string {
  const stats = sourceFile.styleSample
  if (stats) {
    const estimatedTokens = estimateStyleAnalysisTokens({ styleSample: stats, writingLanguage })
    if (stats.usedShortFallback) {
      return text(
        `${sourceFile.displayName}（无达标长章，已退回采用 ${stats.selectedCount} 个短样章 · 预估 ~${kTokens(estimatedTokens)}，1 次调用）`,
        `${sourceFile.displayName} (no full-length chapters; fell back to ${stats.selectedCount} short ${pluralEn(stats.selectedCount, 'sample')} · ~${kTokens(estimatedTokens)}, 1 call)`,
        `${sourceFile.displayName}（十分な長さの章がないため、短い${stats.selectedCount}章で代用 · 約${kTokens(estimatedTokens)}、1回）`,
      )
    }
    if (stats.usedHeadingFallback) {
      return text(
        `${sourceFile.displayName}（仅含序章或附加章节，已退回采用 ${stats.selectedCount} 个样章 · 预估 ~${kTokens(estimatedTokens)}，1 次调用）`,
        `${sourceFile.displayName} (only front/back matter chapters; fell back to ${stats.selectedCount} ${pluralEn(stats.selectedCount, 'sample')} · ~${kTokens(estimatedTokens)}, 1 call)`,
        `${sourceFile.displayName}（序章・あとがき等のみのため、${stats.selectedCount}章で代用 · 約${kTokens(estimatedTokens)}、1回）`,
      )
    }
    const details = [
      text(
        `已选取 ${stats.selectedCount} 个有效样章（共 ${stats.qualifiedChapters} 章达标）`,
        `${stats.selectedCount} of ${stats.qualifiedChapters} qualified ${pluralEn(stats.qualifiedChapters, 'chapter')} selected`,
        `有効な${stats.qualifiedChapters}章から${stats.selectedCount}章を選択`,
      ),
    ]
    if (stats.skippedShortChapters > 0) {
      details.push(text(
        `另有 ${stats.skippedShortChapters} 章因正文过短未采用`,
        `${stats.skippedShortChapters} short ${pluralEn(stats.skippedShortChapters, 'chapter')} skipped`,
        `短すぎる${stats.skippedShortChapters}章を除外`,
      ))
    }
    if (stats.skippedFrontOrBackMatter > 0) {
      details.push(text(
        `另有 ${stats.skippedFrontOrBackMatter} 章序章或感言类内容已跳过`,
        `${stats.skippedFrontOrBackMatter} front/back matter ${pluralEn(stats.skippedFrontOrBackMatter, 'chapter')} skipped`,
        `序章・あとがき等${stats.skippedFrontOrBackMatter}章を除外`,
      ))
    }
    details.push(text(
      `预估 ~${kTokens(estimatedTokens)}（1 次调用）`,
      `~${kTokens(estimatedTokens)} (1 call)`,
      `約${kTokens(estimatedTokens)}（1回）`,
    ))
    return text(
      `${sourceFile.displayName}（${details.join('；')}）`,
      `${sourceFile.displayName} (${details.join('; ')})`,
      `${sourceFile.displayName}（${details.join('・')}）`,
    )
  }
  if (sourceFile.sampledChapterCount && sourceFile.chapterCount) {
    return text(
      `${sourceFile.displayName}（从 ${sourceFile.chapterCount} 章中分位采样 ${sourceFile.sampledChapterCount} 章）`,
      `${sourceFile.displayName} (sampled ${sourceFile.sampledChapterCount} of ${sourceFile.chapterCount} ${pluralEn(sourceFile.chapterCount, 'chapter')})`,
      `${sourceFile.displayName}（全${sourceFile.chapterCount}章から${sourceFile.sampledChapterCount}章を抽出）`,
    )
  }
  return sourceFile.displayName
}

export default function StyleSampleExtractDialog({
  open,
  projectKey,
  currentValue,
  onClose,
  onApply,
}: StyleSampleExtractDialogProps) {
  const text = useLocaleStore(s => s.text)
  const writingLanguage = resolveWritingLanguage(useProjectStore(s => s.currentProject?.novelConfig.writingLanguage))
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const reviewModelId = useLLMStore(s => routeStageModel('review', s).modelId)
  const planningModelId = useLLMStore(s => routeStageModel('planning', s).modelId)
  const generationModels = models.filter(isGenerationModel)
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  const effectiveModelId = selectedModel ?? preferredGenerationModelId(models, reviewModelId ?? planningModelId)

  const [sampleText, setSampleText] = useState('')
  const [sampledTexts, setSampledTexts] = useState<string[] | null>(null)
  const [sourceFile, setSourceFile] = useState<SelectedFileInfo | null>(null)
  const [picking, setPicking] = useState(false)
  const [extracting, setExtracting] = useState(false)
  const [extractedStyle, setExtractedStyle] = useState<string | null>(null)
  const [applyMode, setApplyMode] = useState<WritingStyleApplyMode>('replace')
  const [error, setError] = useState('')
  const requestSeq = useRef(0)
  const pickingRef = useRef(false)
  const activeContextRef = useRef<WorkflowContext | null>(null)

  const sampleId = useId()
  const modelId = useId()

  const cancelActiveExtraction = useCallback(() => {
    const active = activeContextRef.current
    if (!active) return
    active.cancelled = true
    activeContextRef.current = null
    void active.requestMainGenerationCancellation?.()?.catch(() => undefined)
  }, [])

  useEffect(() => () => {
    requestSeq.current += 1
    cancelActiveExtraction()
  }, [cancelActiveExtraction])

  const handleClose = useCallback(() => {
    requestSeq.current += 1
    cancelActiveExtraction()
    setExtracting(false)
    setError('')
    onClose()
  }, [cancelActiveExtraction, onClose])

  const handleChooseFile = async () => {
    if (pickingRef.current || extracting) return
    const project = useProjectStore.getState().currentProject
    const session = captureProjectSession(project)
    if (!project || !session || !isProjectSessionPath(session, projectKey)) return
    pickingRef.current = true
    cancelActiveExtraction()
    const seq = ++requestSeq.current
    setPicking(true)
    setError('')
    try {
      const result = await ipc.invoke('dialog:select-style-sample-file', project.path, session)
      if (requestSeq.current !== seq || !isProjectSessionCurrent(session) || !result) return
      if (!result.success || !result.sampleText) {
        setError(failureText(
          currentInterfaceLocale(),
          titledFallback(note('无法读取样章文件', 'Could not read the sample file.', 'サンプルファイルを読み込めませんでした。'), resultFailure(result)),
        ))
        return
      }
      setSampleText(result.sampleText)
      setSampledTexts(result.sampleTexts && result.sampleTexts.length > 0 ? result.sampleTexts : null)
      setSourceFile({
        displayName: result.displayName ?? '',
        chapterCount: result.chapterCount,
        sampledChapterCount: result.sampledChapterCount,
        chapterTitles: result.chapterTitles,
        styleSample: result.styleSample,
      })
      setExtractedStyle(null)
      setApplyMode('replace')
    } catch (caught) {
      if (requestSeq.current === seq && isProjectSessionCurrent(session)) {
        setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
      }
    } finally {
      pickingRef.current = false
      setPicking(false)
    }
  }

  const handleExtract = async () => {
    const trimmed = sampleText.trim()
    if (!trimmed || extracting || pickingRef.current || !effectiveModelId) return
    const project = useProjectStore.getState().currentProject
    const session = captureProjectSession(project)
    if (!project || !session || !isProjectSessionPath(session, projectKey)) {
      setError(text('当前作品已切换，请重试。', 'The active book changed. Try again.', '作品が切り替わりました。もう一度お試しください。'))
      return
    }
    cancelActiveExtraction()
    const seq = ++requestSeq.current
    setExtracting(true)
    setError('')
    const writingLanguage = resolveWritingLanguage(project.novelConfig.writingLanguage)
    const context: WorkflowContext = {
      runId: `style-extract:${randomUUID()}`,
      projectPath: session.projectPath,
      projectSession: session,
      generationModelId: effectiveModelId,
      writingLanguage,
      uiLocale: useLocaleStore.getState().locale,
      interfaceLocale: currentInterfaceLocale(),
      writingSkills: Object.freeze({}),
      data: {},
      cancelled: false,
    }
    activeContextRef.current = context
    try {
      const commandOptions = sampledTexts && sampledTexts.length > 0
        ? { sampleTexts: sampledTexts, previewOnly: true }
        : { sampleText: trimmed, previewOnly: true }
      const result = await new AnalyzeWritingStyleCommand(commandOptions).execute({
        step: { id: 'style-extract', name: { key: 'import.style' }, status: 'running', logs: [] },
        context,
        callbacks: {
          log: message => useWorkflowStore.getState().addLog('info', message),
          setProgress: () => undefined,
          appendText: () => undefined,
        },
      })
      if (requestSeq.current !== seq || !isProjectSessionCurrent(session)) return
      if (!result.trim()) {
        setError(text('文风提取返回为空，请换一段正文样章再试。', 'Style extraction returned empty text. Try another prose sample.', '文体の抽出結果が空でした。別の本文サンプルでお試しください。'))
        return
      }
      setExtractedStyle(result.trim())
      setApplyMode('replace')
    } catch (caught) {
      if (requestSeq.current !== seq || !isProjectSessionCurrent(session)) return
      setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
    } finally {
      if (activeContextRef.current === context) activeContextRef.current = null
      if (requestSeq.current === seq) setExtracting(false)
    }
  }

  const handleApply = () => {
    if (!extractedStyle || !extractedStyle.trim()) return
    const nextValue = composeWritingStyleApplication(
      currentValue,
      extractedStyle,
      currentValue.trim() ? applyMode : 'replace',
    )
    onApply(nextValue)
    setExtractedStyle(null)
    setApplyMode('replace')
    setSampleText('')
    setSampledTexts(null)
    setSourceFile(null)
    setError('')
    onClose()
  }

  const canExtract = sampleText.trim().length > 0 && Boolean(effectiveModelId) && !extracting && !picking
  const extractButtonIcon = extracting
    ? <LoaderCircle size={14} className="stage-update-spin" aria-hidden />
    : <Sparkles size={14} aria-hidden />
  const extractButtonLabel = extracting
    ? text('提取中…', 'Extracting…', '抽出中…')
    : text('提取文风', 'Extract style', '文体を抽出')
  const reextractButtonLabel = extracting
    ? text('重新提取中…', 'Re-extracting…', '再抽出中…')
    : text('重新提取', 'Extract again', 'もう一度抽出')

  const actionButtons = extractedStyle === null ? (
    <Button variant="primary" disabled={!canExtract} aria-busy={extracting || undefined} onClick={() => void handleExtract()}>
      {extractButtonIcon}
      {extractButtonLabel}
    </Button>
  ) : (
    <>
      <Button variant="secondary" disabled={!canExtract} aria-busy={extracting || undefined} onClick={() => void handleExtract()}>
        {reextractButtonLabel}
      </Button>
      <Button variant="primary" disabled={extracting || picking || !extractedStyle.trim()} onClick={handleApply}>
        {text('应用到文风', 'Apply to writing style', '文体に適用')}
      </Button>
    </>
  )

  return (
    <InkDialog
      open={open}
      onOpenChange={next => { if (!next) handleClose() }}
      title={text('从样章提取文风', 'Extract writing style from sample', 'サンプルから文体を抽出')}
      description={text(
        '粘贴片段或选择本地 .txt / .md / .docx 文件，AI 只提炼可迁移的文笔与节奏，不带入来源书人名与剧情。确认前不会改动当前文风。',
        'Paste text or choose a local .txt, .md, or .docx file. AI extracts only transferable craft and rhythm, without copying source names or plot. Nothing changes until you apply.',
        '本文を貼り付けるか .txt / .md / .docx ファイルを選んでください。登場人物名や筋は含めず、文体とリズムだけを抽出します。適用するまで現在の文体は変わりません。',
      )}
      footer={(
        <>
          <Button variant="secondary" onClick={handleClose}>{text('取消', 'Cancel', 'キャンセル')}</Button>
          {actionButtons}
        </>
      )}
    >
      <div className="stage-style-extract-body">
        <div className="stage-style-extract-toolbar">
          <Button
            variant="secondary"
            size="sm"
            disabled={picking || extracting}
            aria-busy={picking || undefined}
            data-testid="style-sample-file-button"
            onClick={() => void handleChooseFile()}
          >
            <FileUp size={14} aria-hidden />
            {picking ? text('读取中…', 'Reading…', '読み込み中…') : text('选择本地文件…', 'Choose local file…', 'ローカルファイルを選択…')}
          </Button>
          {sourceFile && (
            <span className="stage-style-extract-file" data-testid="style-sample-file-badge">
              {formatSourceFileBadge(sourceFile, writingLanguage, text)}
            </span>
          )}
          {!sourceFile?.styleSample && sampleText.trim().length > 0 && (
            <span className="stage-style-extract-file" data-testid="style-sample-estimate">
              {(() => {
                const tokens = estimateStyleAnalysisTokens({
                  styleSample: { sampledTokens: estimateTextTokens(sampleText.trim().slice(0, 4000)) },
                  writingLanguage,
                })
                return text(
                  `预估 ~${kTokens(tokens)}（1 次调用）`,
                  `Estimated ~${kTokens(tokens)} (1 call)`,
                  `目安 約${kTokens(tokens)}（1回）`,
                )
              })()}
            </span>
          )}
        </div>

        <div className="pi-field">
          <label htmlFor={sampleId}>{text('正文样章', 'Sample prose', '本文サンプル')}</label>
          <textarea
            id={sampleId}
            className="pi-input stage-style-extract-textarea"
            rows={6}
            value={sampleText}
            disabled={extracting || picking}
            placeholder={text('粘贴 1–5 段你喜欢的正文样本，或点上方按钮读取 .txt / .md / .docx 文件……', 'Paste a few paragraphs of sample prose, or choose a .txt, .md, or .docx file above…', '参考にしたい本文を貼り付けるか、上のボタンから .txt / .md / .docx ファイルを読み込んでください…')}
            onChange={event => {
              requestSeq.current += 1
              setSampleText(event.target.value)
              setSampledTexts(null)
              setSourceFile(null)
              setExtractedStyle(null)
            }}
          />
        </div>

        {generationModels.length > 0 && (
          <StageModelSelect
            id={modelId}
            models={generationModels}
            value={effectiveModelId ?? ''}
            defaultModelId={defaultModelId}
            disabled={extracting || picking}
            onChange={value => setSelectedModel(value)}
          />
        )}

        {extractedStyle !== null && (
          <StyleDraftReview
            currentValue={currentValue}
            draft={extractedStyle}
            onDraftChange={setExtractedStyle}
            applyMode={applyMode}
            onApplyModeChange={setApplyMode}
            leakSource={{
              sourceTitle: sourceFile?.displayName,
              chapterTitles: sourceFile?.chapterTitles,
              sampleTexts: sampledTexts && sampledTexts.length > 0
                ? sampledTexts
                : (sampleText.trim() ? [sampleText] : []),
            }}
            disabled={extracting || picking}
          />
        )}

        {error && <p className="stage-setup-error" role="alert">{error}</p>}
      </div>
    </InkDialog>
  )
}
