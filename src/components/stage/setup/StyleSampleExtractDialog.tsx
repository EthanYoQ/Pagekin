import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { FileUp, LoaderCircle, Sparkles } from 'lucide-react'
import { caughtFailure, failureText, resultFailure, titledFallback } from '../../../i18n/app-errors'
import type { LocalizedText } from '../../../i18n/core'
import { ipc } from '../../../services/ipc-client'
import { isGenerationModel, preferredGenerationModelId } from '../../../services/chapter-write-launch'
import { AnalyzeWritingStyleCommand } from '../../../services/workflows/commands/analyze-style.command'
import { note } from '../../../shared/failure'
import { pluralEn } from '../../../shared/plural-en'
import { routeStageModel } from '../../../shared/model-stage-routing'
import { resolveWritingLanguage } from '../../../shared/writing-language'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type WorkflowContext } from '../../../stores/workflow-store'
import { randomUUID } from '../../../utils/id'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { InkDialog } from '../InkDialog'
import { FieldDiff } from '../shared/FieldDiff'
import { StageModelSelect } from '../shared/StageModelSelect'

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
}

function formatSourceFileBadge(sourceFile: SelectedFileInfo, text: LocalizedText): string {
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
      })
      setExtractedStyle(null)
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
    } catch (caught) {
      if (requestSeq.current !== seq || !isProjectSessionCurrent(session)) return
      setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
    } finally {
      if (activeContextRef.current === context) activeContextRef.current = null
      if (requestSeq.current === seq) setExtracting(false)
    }
  }

  const handleApply = () => {
    if (!extractedStyle) return
    onApply(extractedStyle)
    setExtractedStyle(null)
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
      <Button variant="primary" disabled={extracting || picking} onClick={handleApply}>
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
              {formatSourceFileBadge(sourceFile, text)}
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
          <div className="stage-style-extract-preview" data-testid="style-extract-diff-preview">
            <p className="stage-style-extract-preview-label">
              {text('提取结果对比（红删绿增，点「应用到文风」后生效）', 'Extracted style diff (red removed, green added; applied only when you confirm)', '抽出結果の差分（赤が削除、緑が追加。適用を押すまで反映されません）')}
            </p>
            <FieldDiff before={currentValue} after={extractedStyle} />
          </div>
        )}

        {error && <p className="stage-setup-error" role="alert">{error}</p>}
      </div>
    </InkDialog>
  )
}
