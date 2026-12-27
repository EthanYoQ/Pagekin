import { useEffect, useId, useMemo, useState } from 'react'
import { Check as CheckIcon, ImagePlus, LoaderCircle, RotateCcw, Sparkles } from 'lucide-react'
import { ipc } from '../../../services/ipc-client'
import {
  BOOK_COVER_MAX_SEAL_CHARS,
  BOOK_COVER_MAX_TAGLINE_CHARS,
  BOOK_COVER_ROUTE_B_LAYOUTS,
  BOOK_COVER_TONES,
  DEFAULT_BOOK_COVER,
  countCoverChars,
  defaultRouteBMotifSvg,
  type BookCoverConfig,
  type BookCoverRouteBLayout,
  type BookCoverSaveInput,
  type BookCoverTone,
  type BookCoverView,
} from '../../../shared/book-cover'
import { isGenerationModel, routeStageModel } from '../../../shared/model-stage-routing'
import { failureText, resultFailure } from '../../../i18n/app-errors'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { Check } from '../../ui/Check'
import { SegmentedControl, type SegmentOption } from '../../ui/SegmentedControl'
import { toast } from '../../ui/Toast'
import { InkDialog } from '../InkDialog'
import BookCoverArt from './BookCoverArt'
import { coverTone, resolveBookCoverClassName, resolveBookCoverTone } from './shelf-format'
import { setCachedBookCover } from './use-book-covers'

type CoverEditorMode = 'route-b' | 'image' | 'route-a'

interface RouteBDraft {
  tone: BookCoverTone
  layout: BookCoverRouteBLayout
  sealText: string
  tagline: string
  motifSvg?: string
}

interface ImageDraft {
  base64?: string
  dataUrl?: string
  showTitleOverlay: boolean
}

interface RouteADraft {
  svg: string
  svgDataUrl: string
  modelId?: string
}

export interface BookCoverDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  bookTitle: string
  kicker?: string
  figure?: string
  initialCover: BookCoverView
  onSaved?: (cover: BookCoverView) => void
}

const TONE_LABELS: Readonly<Record<BookCoverTone, readonly [string, string, string]>> = {
  navy: ['黛青', 'Indigo', '黛青'],
  sand: ['宣沙', 'Sand', '宣沙'],
  sage: ['松烟', 'Sage', '松煙'],
  umber: ['焦茶', 'Umber', '焦茶'],
  paper: ['素纸', 'Paper', '素紙'],
}

const LAYOUT_LABELS: Readonly<Record<BookCoverRouteBLayout, {
  title: readonly [string, string, string]
  desc: readonly [string, string, string]
}>> = {
  'thread-bound': {
    title: ['线装题签', 'Thread-bound', '糸綴じ題簽'],
    desc: ['竖排书名配线装针脚与卷印', 'Vertical title with stitched spine and seal', '縦書き題簽と糸綴じの装丁'],
  },
  'modern-obi': {
    title: ['现代腰封', 'Modern obi', '現代帯装丁'],
    desc: ['横排书名配底栏腰封与纹章', 'Horizontal title with lower obi band', '横書き題名と帯の装丁'],
  },
  'framed-emblem': {
    title: ['框景纹章', 'Framed emblem', '枠紋章'],
    desc: ['居中框线配器物纹章与题词', 'Centered frame with emblem and tagline', '中央の枠線と紋章の装丁'],
  },
}

function initialModeFor(cover: BookCoverView): CoverEditorMode {
  if (cover.config.kind === 'image') return 'image'
  if (cover.config.kind === 'route-a') return 'route-a'
  return 'route-b'
}

function initialRouteBDraft(title: string, cover: BookCoverView): RouteBDraft {
  if (cover.config.kind === 'route-b') {
    return {
      tone: cover.config.tone,
      layout: cover.config.layout,
      sealText: cover.config.sealText,
      tagline: cover.config.tagline,
      motifSvg: cover.config.motifSvg,
    }
  }
  return {
    tone: coverTone(title),
    layout: 'thread-bound',
    sealText: '',
    tagline: '',
    motifSvg: defaultRouteBMotifSvg('thread-bound'),
  }
}

function initialImageDraft(cover: BookCoverView): ImageDraft {
  if (cover.config.kind === 'image' && cover.imageDataUrl) {
    return {
      dataUrl: cover.imageDataUrl,
      showTitleOverlay: Boolean(cover.config.showTitleOverlay),
    }
  }
  return { showTitleOverlay: false }
}

function initialRouteADraft(cover: BookCoverView): RouteADraft | null {
  if (cover.config.kind === 'route-a' && cover.svgDataUrl) {
    return {
      svg: cover.config.svg,
      svgDataUrl: cover.svgDataUrl,
      modelId: cover.config.modelId,
    }
  }
  return null
}

export default function BookCoverDialog(props: BookCoverDialogProps) {
  if (!props.open) return null
  return <BookCoverDialogSession {...props} />
}

function BookCoverDialogSession({
  open,
  onOpenChange,
  bookTitle,
  kicker,
  figure,
  initialCover,
  onSaved,
}: BookCoverDialogProps) {
  const text = useLocaleStore(s => s.text)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const stageModelIds = useLLMStore(s => s.stageModelIds)
  const llmLoaded = useLLMStore(s => s.loaded)
  const baseId = useId()

  const generationModels = useMemo(() => models.filter(isGenerationModel), [models])
  const defaultRouteModelId = useMemo(() => {
    const routed = routeStageModel('planning', { models, defaultModelId, stageModelIds })
    if (routed.modelId) return routed.modelId
    return generationModels[0]?.id ?? ''
  }, [models, defaultModelId, stageModelIds, generationModels])

  const savedRouteAModelId = initialCover.config.kind === 'route-a' ? initialCover.config.modelId : undefined
  const initialRouteAModel = savedRouteAModelId && generationModels.some(item => item.id === savedRouteAModelId)
    ? savedRouteAModelId
    : ''

  const [mode, setMode] = useState<CoverEditorMode>(() => initialModeFor(initialCover))
  const [routeB, setRouteB] = useState<RouteBDraft>(() => initialRouteBDraft(bookTitle, initialCover))
  const [imageDraft, setImageDraft] = useState<ImageDraft>(() => initialImageDraft(initialCover))
  const [routeA, setRouteA] = useState<RouteADraft | null>(() => initialRouteADraft(initialCover))
  const [selectedRouteAModelId, setSelectedRouteAModelId] = useState<string>(initialRouteAModel)
  const [visualHint, setVisualHint] = useState('')
  const [busyAction, setBusyAction] = useState<'none' | 'pick' | 'route-b' | 'route-a' | 'save' | 'reset'>('none')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [statusNote, setStatusNote] = useState<string | null>(null)

  useEffect(() => {
    if (!llmLoaded) void useLLMStore.getState().init()
  }, [llmLoaded])

  const effectiveRouteAModelId = selectedRouteAModelId || defaultRouteModelId

  const previewCover: BookCoverView = useMemo(() => {
    if (mode === 'route-b') {
      const config: BookCoverConfig = {
        version: 1,
        kind: 'route-b',
        tone: routeB.tone,
        layout: routeB.layout,
        sealText: routeB.sealText,
        tagline: routeB.tagline,
        ...(routeB.motifSvg ? { motifSvg: routeB.motifSvg } : {}),
      }
      return { config }
    }
    if (mode === 'image' && imageDraft.dataUrl) {
      return {
        config: {
          version: 1,
          kind: 'image',
          fileName: 'cover.png',
          sha256: '0'.repeat(64),
          byteSize: 1,
          showTitleOverlay: imageDraft.showTitleOverlay,
        },
        imageDataUrl: imageDraft.dataUrl,
      }
    }
    if (mode === 'route-a' && routeA) {
      return {
        config: {
          version: 1,
          kind: 'route-a',
          svg: routeA.svg,
          ...(routeA.modelId ? { modelId: routeA.modelId } : {}),
        },
        svgDataUrl: routeA.svgDataUrl,
      }
    }
    return { config: DEFAULT_BOOK_COVER }
  }, [mode, routeB, imageDraft, routeA])

  const isBusy = busyAction !== 'none'
  const canSave = !isBusy
    && (mode === 'route-b'
      || (mode === 'image' && Boolean(imageDraft.dataUrl))
      || (mode === 'route-a' && Boolean(routeA)))
  const showReset = initialCover.config.kind !== 'default'
    || mode !== 'route-b'
    || Boolean(routeB.sealText.trim())
    || Boolean(routeB.tagline.trim())

  const modeOptions: readonly SegmentOption<CoverEditorMode>[] = [
    { value: 'route-b', label: text('纸墨简封（推荐）', 'Paper & ink (Recommended)', '紙墨装丁（推奨）') },
    { value: 'image', label: text('本地上传图片', 'Upload image', '画像をアップロード') },
    { value: 'route-a', label: text('意象插画（可选）', 'Illustrated SVG (Optional)', 'イラスト表紙（任意）') },
  ]

  const previewTone = resolveBookCoverTone(bookTitle, previewCover)
  const previewClassName = resolveBookCoverClassName(previewCover)

  const handlePickImage = async () => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    setErrorMsg(null)
    setStatusNote(null)
    setBusyAction('pick')
    try {
      const response = await ipc.invokeWithProjectSession(session, 'book-cover:pick-image')
      if (!response.success) {
        setErrorMsg(failureText(currentInterfaceLocale(), resultFailure(response)))
        return
      }
      if (response.cancelled) return
      setImageDraft(previous => ({
        ...previous,
        base64: response.image.base64,
        dataUrl: response.image.dataUrl,
      }))
    } catch {
      setErrorMsg(text('无法读取所选图片，请重新选择。', 'The selected image could not be read. Choose another file.', '選択した画像を読み込めませんでした。別の画像を選んでください。'))
    } finally {
      setBusyAction('none')
    }
  }

  const handleGenerateRouteB = async () => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    setErrorMsg(null)
    setStatusNote(null)
    setBusyAction('route-b')
    try {
      const response = await ipc.invokeWithProjectSession(session, 'book-cover:generate-ai', {
        route: 'route-b',
      })
      if (!response.success) {
        setErrorMsg(failureText(currentInterfaceLocale(), resultFailure(response)))
        return
      }
      if (response.route === 'route-b') {
        setRouteB({
          tone: response.draft.tone,
          layout: response.draft.layout,
          sealText: response.draft.sealText,
          tagline: response.draft.tagline,
          motifSvg: response.draft.motifSvg,
        })
        if (response.usedFallbackMotif) {
          setStatusNote(text('已生成装帧方案，纹章已自动使用内置纸墨几何图形。', 'Bookbinding plan ready; used a built-in geometric emblem.', '装丁案を生成しました。紋章は内蔵の幾何図形を使用しました。'))
        } else {
          setStatusNote(text('已生成纸墨装帧方案，可直接微调后保存。', 'Paper & ink plan ready. Tweak any field or save directly.', '紙墨装丁案を生成しました。微調整して保存できます。'))
        }
      }
    } catch {
      setErrorMsg(text('封面生成失败，请重试或换一个模型。', 'Cover generation failed. Try again or switch models.', '表紙を生成できませんでした。再試行するかモデルを変えてください。'))
    } finally {
      setBusyAction('none')
    }
  }

  const handleGenerateRouteA = async () => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    setErrorMsg(null)
    setStatusNote(null)
    setBusyAction('route-a')
    try {
      const response = await ipc.invokeWithProjectSession(session, 'book-cover:generate-ai', {
        route: 'route-a',
        modelId: effectiveRouteAModelId || undefined,
        visualHint: visualHint.trim() || undefined,
      })
      if (!response.success) {
        setErrorMsg(failureText(currentInterfaceLocale(), resultFailure(response)))
        return
      }
      if (response.route === 'route-a') {
        setRouteA({
          svg: response.draft.svg,
          svgDataUrl: response.svgDataUrl,
          modelId: response.draft.modelId,
        })
        setStatusNote(text('插画封面已生成，确认满意后点「保存封面」。', 'Illustrated cover ready. Click Save cover to apply.', 'イラスト表紙を生成しました。「表紙を保存」で適用します。'))
      }
    } catch {
      setErrorMsg(text('插画封面未生成成功，可重试或改用纸墨简封。', 'The illustrated cover could not be created. Try again or use Paper & ink.', 'イラスト表紙を生成できませんでした。再試行するか紙墨装丁を使ってください。'))
    } finally {
      setBusyAction('none')
    }
  }

  const handleSave = async () => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session || !canSave) return
    setErrorMsg(null)
    setBusyAction('save')
    try {
      let payload: BookCoverSaveInput
      if (mode === 'route-b') {
        payload = {
          kind: 'route-b',
          tone: routeB.tone,
          layout: routeB.layout,
          sealText: routeB.sealText.trim(),
          tagline: routeB.tagline.trim(),
          motifSvg: routeB.motifSvg,
        }
      } else if (mode === 'image') {
        payload = {
          kind: 'image',
          ...(imageDraft.base64 ? { base64: imageDraft.base64 } : {}),
          showTitleOverlay: imageDraft.showTitleOverlay,
        }
      } else {
        if (!routeA) return
        payload = {
          kind: 'route-a',
          svg: routeA.svg,
          modelId: routeA.modelId,
        }
      }
      const response = await ipc.invokeWithProjectSession(session, 'book-cover:save', payload)
      if (!response.success) {
        setErrorMsg(failureText(currentInterfaceLocale(), resultFailure(response)))
        return
      }
      setCachedBookCover(session.projectPath, response.cover)
      onSaved?.(response.cover)
      toast.success(text('作品封面已保存', 'Book cover saved', '作品の表紙を保存しました'))
      onOpenChange(false)
    } catch {
      setErrorMsg(text('封面保存失败，原封面未改动。', 'The cover was not saved; the previous cover is unchanged.', '表紙を保存できませんでした。元の表紙はそのままです。'))
    } finally {
      setBusyAction('none')
    }
  }

  const handleReset = async () => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session || isBusy) return
    setErrorMsg(null)
    setBusyAction('reset')
    try {
      const response = await ipc.invokeWithProjectSession(session, 'book-cover:reset')
      if (!response.success) {
        setErrorMsg(failureText(currentInterfaceLocale(), resultFailure(response)))
        return
      }
      setCachedBookCover(session.projectPath, response.cover)
      onSaved?.(response.cover)
      toast.success(text('已恢复默认书封', 'Restored default cover', '既定の表紙に戻しました'))
      onOpenChange(false)
    } catch {
      setErrorMsg(text('封面保存失败，原封面未改动。', 'The cover was not saved; the previous cover is unchanged.', '表紙を保存できませんでした。元の表紙はそのままです。'))
    } finally {
      setBusyAction('none')
    }
  }

  const handleSelectLayout = (nextLayout: BookCoverRouteBLayout) => {
    setRouteB(previous => {
      const wasDefaultMotif = !previous.motifSvg
        || BOOK_COVER_ROUTE_B_LAYOUTS.some(layout => defaultRouteBMotifSvg(layout) === previous.motifSvg)
      return {
        ...previous,
        layout: nextLayout,
        motifSvg: wasDefaultMotif ? defaultRouteBMotifSvg(nextLayout) : previous.motifSvg,
      }
    })
  }

  const hasGenerationModel = generationModels.length > 0
  const noModelHint = text('请先到「设置 → AI 模型」添加模型。', 'Add an AI model in Settings > AI models first.', '先に「設定 → AIモデル」でモデルを追加してください。')

  return (
    <InkDialog
      open={open}
      onOpenChange={next => { if (!isBusy) onOpenChange(next) }}
      className="stage-cover-dialog"
      title={text(`设置《${bookTitle}》封面`, `Book cover for “${bookTitle}”`, `『${bookTitle}』の表紙設定`)}
      footer={(
        <div className="stage-cover-dialog-foot">
          <div className="stage-cover-dialog-foot-left">
            {showReset && (
              <Button variant="text" disabled={isBusy} onClick={() => void handleReset()}>
                <RotateCcw size={14} aria-hidden="true" />
                {busyAction === 'reset'
                  ? text('恢复中…', 'Restoring…', '復元中…')
                  : text('恢复默认书封', 'Restore default', '既定の表紙に戻す')}
              </Button>
            )}
          </div>
          <div className="stage-cover-dialog-foot-right">
            <Button variant="secondary" disabled={isBusy} onClick={() => onOpenChange(false)}>
              {text('取消', 'Cancel', 'キャンセル')}
            </Button>
            <Button variant="primary" disabled={!canSave} onClick={() => void handleSave()}>
              {busyAction === 'save'
                ? text('保存中…', 'Saving…', '保存中…')
                : text('保存封面', 'Save cover', '表紙を保存')}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="stage-cover-editor">
        <div className="stage-cover-preview-col">
          <div className="stage-book stage-cover-preview-book" data-tone={previewTone}>
            <div className={`${previewClassName} stage-cover-preview-surface`} aria-label={text('封面实时预览', 'Live cover preview', '表紙のリアルタイムプレビュー')}>
              <BookCoverArt
                title={bookTitle}
                cover={previewCover}
                kicker={kicker}
                figure={figure}
              />
            </div>
          </div>
          <p className="stage-cover-preview-note">
            {mode === 'route-b' && text('纸墨简封 · 自动适配浅色与深色主题', 'Paper & ink · adapts to light and dark themes', '紙墨装丁 · ライト・ダーク両テーマ対応')}
            {mode === 'image' && text('本地图片 · 保留书脊折痕与 3:4 比例', 'Local image · preserves spine crease and 3:4 ratio', 'ローカル画像 · 背表紙の折り目と 3:4 比率を維持')}
            {mode === 'route-a' && text('意象插画 · 矢量封面直出', 'Illustrated SVG · standalone vector artwork', 'イラスト表紙 · ベクター表紙')}
          </p>
        </div>

        <div className="stage-cover-controls-col">
          <SegmentedControl
            label={text('封面方式', 'Cover mode', '表紙の方式')}
            options={modeOptions}
            value={mode}
            onChange={next => {
              setMode(next)
              setErrorMsg(null)
              setStatusNote(null)
            }}
          />

          {mode === 'route-b' && (
            <div className="stage-cover-panel">
              <div className="stage-cover-group">
                <span className="stage-cover-label">{text('纸墨色板', 'Paper-ink tone', '紙墨カラー')}</span>
                <div className="stage-cover-tones" role="radiogroup" aria-label={text('纸墨色板', 'Paper-ink tone', '紙墨カラー')}>
                  {BOOK_COVER_TONES.map(tone => {
                    const selected = routeB.tone === tone
                    const label = text(...TONE_LABELS[tone])
                    return (
                      <button
                        key={tone}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={label}
                        className="stage-cover-tone-btn"
                        data-tone={tone}
                        data-selected={selected || undefined}
                        onClick={() => setRouteB(previous => ({ ...previous, tone }))}
                      >
                        <span className="stage-cover-tone-swatch" data-tone={tone}>
                          {selected && <CheckIcon size={13} strokeWidth={2.5} aria-hidden="true" />}
                        </span>
                        <span className="stage-cover-tone-name">{label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="stage-cover-group">
                <span className="stage-cover-label">{text('装帧版式', 'Bookbinding layout', '装丁レイアウト')}</span>
                <div className="stage-cover-layouts" role="radiogroup" aria-label={text('装帧版式', 'Bookbinding layout', '装丁レイアウト')}>
                  {BOOK_COVER_ROUTE_B_LAYOUTS.map(layout => {
                    const selected = routeB.layout === layout
                    const info = LAYOUT_LABELS[layout]
                    return (
                      <button
                        key={layout}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className="stage-cover-layout-card"
                        data-selected={selected || undefined}
                        onClick={() => handleSelectLayout(layout)}
                      >
                        <span className="stage-cover-layout-title">{text(...info.title)}</span>
                        <span className="stage-cover-layout-desc">{text(...info.desc)}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="stage-cover-fields-row">
                <div className="pi-field">
                  <div className="stage-cover-field-head">
                    <label htmlFor={`${baseId}-seal`} className="stage-cover-label">{text('卷印（可选）', 'Seal (optional)', '巻印（任意）')}</label>
                    <span className="stage-cover-counter pi-num">{`${countCoverChars(routeB.sealText)} / ${BOOK_COVER_MAX_SEAL_CHARS}`}</span>
                  </div>
                  <input
                    id={`${baseId}-seal`}
                    className="pi-input"
                    value={routeB.sealText}
                    maxLength={BOOK_COVER_MAX_SEAL_CHARS}
                    placeholder={text('如：雁门卷', 'e.g. VOL I', '例：初巻')}
                    onChange={event => setRouteB(previous => ({ ...previous, sealText: [...event.target.value].slice(0, BOOK_COVER_MAX_SEAL_CHARS).join('') }))}
                  />
                </div>

                <div className="pi-field">
                  <div className="stage-cover-field-head">
                    <label htmlFor={`${baseId}-tagline`} className="stage-cover-label">{text('腰封题词（可选）', 'Tagline (optional)', '帯の一文（任意）')}</label>
                    <span className="stage-cover-counter pi-num">{`${countCoverChars(routeB.tagline)} / ${BOOK_COVER_MAX_TAGLINE_CHARS}`}</span>
                  </div>
                  <input
                    id={`${baseId}-tagline`}
                    className="pi-input"
                    value={routeB.tagline}
                    maxLength={BOOK_COVER_MAX_TAGLINE_CHARS}
                    placeholder={text('最多 12 字', 'Up to 12 chars', '最大 12 文字')}
                    onChange={event => setRouteB(previous => ({ ...previous, tagline: [...event.target.value].slice(0, BOOK_COVER_MAX_TAGLINE_CHARS).join('') }))}
                  />
                </div>
              </div>

              <div className="stage-cover-ai-row">
                <Button
                  variant="secondary"
                  disabled={isBusy || !hasGenerationModel}
                  onClick={() => void handleGenerateRouteB()}
                >
                  {busyAction === 'route-b'
                    ? <LoaderCircle size={14} className="stage-update-spin" aria-hidden="true" />
                    : <Sparkles size={14} aria-hidden="true" />}
                  {busyAction === 'route-b'
                    ? text('正在生成装帧方案…', 'Generating plan…', '装丁案を生成中…')
                    : text('AI 生成装帧方案', 'Generate with AI', 'AIで装丁案を生成')}
                </Button>
                <span className="stage-cover-inline-hint">
                  {hasGenerationModel
                    ? text('自动推荐配色、版式、题词与纸墨纹章，离线也能手动编辑。', 'Suggests tone, layout, tagline and emblem; manual edits work offline.', '配色・版式・帯文・紋章を提案します。手動編集はオフラインでも可能です。')
                    : noModelHint}
                </span>
              </div>
            </div>
          )}

          {mode === 'image' && (
            <div className="stage-cover-panel">
              <div className="stage-cover-upload-box">
                <Button variant="secondary" disabled={isBusy} onClick={() => void handlePickImage()}>
                  {busyAction === 'pick'
                    ? <LoaderCircle size={14} className="stage-update-spin" aria-hidden="true" />
                    : <ImagePlus size={14} aria-hidden="true" />}
                  {text('选择本地图片…', 'Choose local image…', 'ローカル画像を選択…')}
                </Button>
                <p className="stage-cover-upload-hint">
                  {text('支持 PNG、JPG、WebP，单张不超过 10 MB。保存时自动按 3:4 比例适配压缩。', 'Supports PNG, JPG, or WebP up to 10 MB. Automatically scaled on save.', 'PNG・JPG・WebP（最大 10 MB）に対応。保存時に自動で最適サイズに調整します。')}
                </p>
              </div>
              <Check
                checked={imageDraft.showTitleOverlay}
                onChange={checked => setImageDraft(previous => ({ ...previous, showTitleOverlay: checked }))}
                label={text('封面底部叠加书名', 'Show book title at bottom of cover', '表紙の下部に作品名を重ねて表示')}
              />
            </div>
          )}

          {mode === 'route-a' && (
            <div className="stage-cover-panel">
              <div className="pi-field">
                <label htmlFor={`${baseId}-model`} className="stage-cover-label">
                  {text('生成模型', 'Generation model', '生成モデル')}
                </label>
                <select
                  id={`${baseId}-model`}
                  className="stage-select"
                  disabled={!hasGenerationModel || isBusy}
                  value={effectiveRouteAModelId}
                  onChange={event => setSelectedRouteAModelId(event.target.value)}
                >
                  {!hasGenerationModel && (
                    <option value="">{text('尚未配置生成模型', 'No generation model configured', '生成モデルが未設定です')}</option>
                  )}
                  {generationModels.map(model => (
                    <option key={model.id} value={model.id}>
                      {model.name ? `${model.name} (${model.modelName})` : model.modelName}
                    </option>
                  ))}
                </select>
              </div>

              <div className="pi-field">
                <label htmlFor={`${baseId}-hint`} className="stage-cover-label">
                  {text('视觉意象提示（可选）', 'Visual atmosphere hint (optional)', 'ビジュアルのヒント（任意）')}
                </label>
                <input
                  id={`${baseId}-hint`}
                  className="pi-input"
                  value={visualHint}
                  maxLength={200}
                  placeholder={text('如：大雪中的旧灯塔与半截铜钥匙', 'e.g. Snowy lighthouse and a brass key', '例：雪の灯台と真鍮の鍵')}
                  onChange={event => setVisualHint(event.target.value)}
                />
              </div>

              <p className="stage-cover-route-a-note">
                {text(
                  '整幅矢量插画通常需要 30–60 秒，建议选用能力较强的云端模型。如效果不理想，可随时一键改用纸墨简封。',
                  'Full vector artwork usually takes 30–60 seconds; a stronger cloud model is recommended. You can switch to Paper & ink anytime.',
                  '全面ベクター表紙は通常 30〜60 秒かかります。高性能なクラウドモデルを推奨します。いつでも紙墨装丁へ切り替えられます。',
                )}
              </p>

              <div className="stage-cover-ai-row">
                <Button
                  variant="secondary"
                  disabled={isBusy || !hasGenerationModel || !effectiveRouteAModelId}
                  onClick={() => void handleGenerateRouteA()}
                >
                  {busyAction === 'route-a'
                    ? <LoaderCircle size={14} className="stage-update-spin" aria-hidden="true" />
                    : <Sparkles size={14} aria-hidden="true" />}
                  {busyAction === 'route-a'
                    ? text('正在生成插画封面…', 'Generating artwork…', 'イラスト表紙を生成中…')
                    : text('AI 生成插画封面', 'Generate illustrated cover', 'AIでイラスト表紙を生成')}
                </Button>
                <Button
                  variant="text"
                  disabled={isBusy}
                  onClick={() => {
                    setMode('route-b')
                    setErrorMsg(null)
                    setStatusNote(null)
                  }}
                >
                  {text('改用纸墨简封', 'Use Paper & ink instead', '紙墨装丁を使う')}
                </Button>
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="stage-cover-feedback stage-cover-feedback--error" role="alert">
              <span>{errorMsg}</span>
              {mode === 'route-a' && (
                <Button
                  variant="text"
                  size="sm"
                  disabled={isBusy}
                  onClick={() => {
                    setMode('route-b')
                    setErrorMsg(null)
                  }}
                >
                  {text('改用纸墨简封', 'Switch to Paper & ink', '紙墨装丁へ切替')}
                </Button>
              )}
            </div>
          )}

          {!errorMsg && statusNote && (
            <p className="stage-cover-feedback stage-cover-feedback--ok" role="status">{statusNote}</p>
          )}
        </div>
      </div>
    </InkDialog>
  )
}
