import { beforeEach, describe, expect, it } from 'vitest'
import { globalEventBus } from '../../shared/event-bus'
import type { EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import {
  makeChapterDraftEphemeralTarget,
  sameChapterDraftEphemeralTarget,
  sanitizeAnnotationsForDoc,
  useChapterEphemeralDraftStore,
  type EphemeralReviewItem,
} from '../chapter-ephemeral-draft-store'

const SESSION_A: ProjectSessionContext = Object.freeze({
  projectId: 'book-a',
  leaseId: 'lease-1',
  projectPath: 'C:/Novels/BookA',
})

const SESSION_A_WIN: ProjectSessionContext = Object.freeze({
  projectId: 'book-a',
  leaseId: 'lease-1',
  projectPath: 'c:\\novels\\booka\\',
})

const SESSION_A_NEW_LEASE: ProjectSessionContext = Object.freeze({
  projectId: 'book-a',
  leaseId: 'lease-2',
  projectPath: 'C:/Novels/BookA',
})

const SESSION_B: ProjectSessionContext = Object.freeze({
  projectId: 'book-b',
  leaseId: 'lease-b',
  projectPath: 'C:/Novels/BookB',
})

const SAMPLE_ITEMS: EphemeralReviewItem[] = [
  {
    id: 'ai-1',
    reviewItemIndex: 0,
    category: '前后矛盾',
    severity: 'error',
    description: '改后描述',
    quote: '引用原文',
    decision: 'ignore',
    origin: 'ai',
  },
  {
    id: 'author-1',
    reviewItemIndex: 1,
    category: '作者补充',
    severity: 'warning',
    description: '结尾停在林舟回头之前。',
    decision: 'apply',
    origin: 'author',
  },
]

const SAMPLE_ANNOTATIONS: EditorInlineAnnotation[] = [
  { id: 'ann-1', from: 0, to: 4, selectedText: '雨从傍晚', instruction: '放慢节奏' },
  { id: 'ann-2', from: 11, to: 19, selectedText: '他第三次展开信纸', instruction: '写出字迹' },
]

describe('chapter-ephemeral-draft-store', () => {
  beforeEach(() => {
    setActiveProjectSessionContext(null)
    useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  })

  it('按 ProjectSessionContext、正整数章号与 draftId 构造目标，等价路径同租约判定相等，非法参数返回 null', () => {
    const winTarget = makeChapterDraftEphemeralTarget(SESSION_A_WIN, 3, 101)
    const slashTarget = makeChapterDraftEphemeralTarget(SESSION_A, 3, 101)
    const newLeaseTarget = makeChapterDraftEphemeralTarget(SESSION_A_NEW_LEASE, 3, 101)

    expect(winTarget).not.toBeNull()
    expect(sameChapterDraftEphemeralTarget(null, null)).toBe(true)
    expect(sameChapterDraftEphemeralTarget(null, undefined)).toBe(true)
    expect(sameChapterDraftEphemeralTarget(winTarget, null)).toBe(false)
    expect(sameChapterDraftEphemeralTarget(winTarget, slashTarget)).toBe(true)
    expect(sameChapterDraftEphemeralTarget(slashTarget, newLeaseTarget)).toBe(false)
    expect(makeChapterDraftEphemeralTarget(null, 3, 101)).toBeNull()
    expect(makeChapterDraftEphemeralTarget({ ...SESSION_A, projectPath: '   ' }, 3, 101)).toBeNull()
    expect(makeChapterDraftEphemeralTarget(SESSION_A, 0, 101)).toBeNull()
    expect(makeChapterDraftEphemeralTarget(SESSION_A, 3, undefined)).toBeNull()
    expect(makeChapterDraftEphemeralTarget(SESSION_A, 3, -5)).toBeNull()
  })

  it('在 byDraft 槽位内分存审稿清单草稿与行内批注，互不覆盖，按 reviewSourceId 隔离且不含冗余 customItems', () => {
    const store = useChapterEphemeralDraftStore.getState()
    store.syncSession(SESSION_A)
    const target = makeChapterDraftEphemeralTarget(SESSION_A, 3, 101)!

    store.setReviewDraft(target, {
      reviewSourceId: 201,
      items: SAMPLE_ITEMS,
      overallGuidance: '保持克制语气',
    })
    store.setInlineAnnotations(target, SAMPLE_ANNOTATIONS, '雨从傍晚开始没停过。\n他第三次展开信纸。')

    const restoredReview = useChapterEphemeralDraftStore.getState().getReviewDraft(target, 201)
    expect(restoredReview).toEqual({
      reviewSourceId: 201,
      revision: 1,
      items: SAMPLE_ITEMS,
      overallGuidance: '保持克制语气',
    })
    expect('customItems' in (restoredReview ?? {})).toBe(false)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, 202)).toBeNull()

    const beforeNoopByDraft = useChapterEphemeralDraftStore.getState().byDraft
    useChapterEphemeralDraftStore.getState().setReviewDraft(target, {
      reviewSourceId: 201,
      items: SAMPLE_ITEMS,
      overallGuidance: '保持克制语气',
    })
    expect(useChapterEphemeralDraftStore.getState().byDraft).toBe(beforeNoopByDraft)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, 201)).toMatchObject({ revision: 1 })

    useChapterEphemeralDraftStore.getState().setReviewDraft(target, {
      reviewSourceId: 201,
      items: SAMPLE_ITEMS,
      overallGuidance: '调整后的克制语气',
    })
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, 201)).toMatchObject({
      revision: 2,
      overallGuidance: '调整后的克制语气',
    })

    useChapterEphemeralDraftStore.getState().clearReviewDraft(target, { expectedRevision: 1 })
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, 201)).not.toBeNull()
    useChapterEphemeralDraftStore.getState().clearReviewDraft(target, { expectedRevision: null })
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, 201)).not.toBeNull()

    const wrongChapterTarget = makeChapterDraftEphemeralTarget(SESSION_A, 9, 101)!
    useChapterEphemeralDraftStore.getState().clearInlineAnnotations(wrongChapterTarget)
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toHaveLength(2)

    useChapterEphemeralDraftStore.getState().removeInlineAnnotations(wrongChapterTarget, ['ann-1'])
    useChapterEphemeralDraftStore.getState().removeInlineAnnotations(target, [])
    useChapterEphemeralDraftStore.getState().removeInlineAnnotations(target, ['missing-id'])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toHaveLength(2)

    useChapterEphemeralDraftStore.getState().removeInlineAnnotations(target, ['ann-1'])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toEqual([SAMPLE_ANNOTATIONS[1]!])
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, 201)).not.toBeNull()

    const annotationOnlyTarget = makeChapterDraftEphemeralTarget(SESSION_A, 4, 104)!
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(annotationOnlyTarget, [SAMPLE_ANNOTATIONS[0]!])
    expect(useChapterEphemeralDraftStore.getState().byDraft[104]).toBeDefined()
    useChapterEphemeralDraftStore.getState().removeInlineAnnotations(annotationOnlyTarget, ['ann-1'])
    expect(useChapterEphemeralDraftStore.getState().byDraft[104]).toBeUndefined()

    useChapterEphemeralDraftStore.getState().clearDraftInlineAnnotations(SESSION_A, 101)
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, 201)).not.toBeNull()

    useChapterEphemeralDraftStore.getState().clearReviewDraft(target, { expectedRevision: 2 })
    expect(useChapterEphemeralDraftStore.getState().byDraft).toEqual({})
  })

  it('CRLF 文本先按 LF 规范化再校验段落身份：外部换文或放弃脏稿后不把旧坐标错挂到无关句子上，尾部截断安全裁剪', () => {
    const crlfDoc = '雨从傍晚开始没停过。\r\n\r\n他第三次展开信纸。'
    const lfAnnotations: EditorInlineAnnotation[] = [
      { id: 'crlf-2', from: 12, to: 21, selectedText: '他第三次展开信纸。', instruction: '保持 LF 偏移精确对齐' },
    ]
    expect(sanitizeAnnotationsForDoc(lfAnnotations, crlfDoc)).toEqual([
      { id: 'crlf-2', from: 12, to: 21, selectedText: '他第三次展开信纸。', instruction: '保持 LF 偏移精确对齐' },
    ])

    const replacedDoc = '站台上的挂钟停在十一点半。\n\n远处传来汽笛声。'
    expect(sanitizeAnnotationsForDoc(lfAnnotations, replacedDoc)).toEqual([])

    const raw: EditorInlineAnnotation[] = [
      { id: 'keep', from: 0, to: 4, selectedText: '雨从傍晚', instruction: '保留' },
      { id: 'overlap', from: 2, to: 6, selectedText: '傍晚开始', instruction: '重叠丢弃' },
      { id: 'clamp', from: 8, to: 20, selectedText: '过。他第三次展开信纸。', instruction: '裁剪尾部' },
      { id: 'drop', from: 22, to: 30, selectedText: '早该拆了', instruction: '越界丢弃' },
    ]
    const shortened = '雨从傍晚开始没停过。他第'
    expect(sanitizeAnnotationsForDoc(raw, shortened)).toEqual([
      { id: 'keep', from: 0, to: 4, selectedText: '雨从傍晚', instruction: '保留' },
      { id: 'clamp', from: 8, to: 12, selectedText: '过。他第', instruction: '裁剪尾部' },
    ])
    expect(sanitizeAnnotationsForDoc(raw, '')).toEqual([])
  })

  it('校验会话租约隔离：非活跃作品或旧租约读写/定稿事件不污染当前会话，重开同路径新租约或关闭作品时整表清空', () => {
    const ch3Draft1 = makeChapterDraftEphemeralTarget(SESSION_A, 3, 101)!
    const ch3Draft2 = makeChapterDraftEphemeralTarget(SESSION_A, 3, 102)!
    const ch4Draft1 = makeChapterDraftEphemeralTarget(SESSION_A, 4, 103)!
    const staleLeaseTarget = makeChapterDraftEphemeralTarget(SESSION_A_NEW_LEASE, 3, 101)!
    const otherBookTarget = makeChapterDraftEphemeralTarget(SESSION_B, 1, 201)!
    const store = useChapterEphemeralDraftStore.getState()

    store.syncSession(SESSION_A)
    setActiveProjectSessionContext(SESSION_A)
    for (const target of [ch3Draft1, ch3Draft2, ch4Draft1]) {
      store.setReviewDraft(target, { reviewSourceId: 300, items: SAMPLE_ITEMS, overallGuidance: '指导' })
      store.setInlineAnnotations(target, [SAMPLE_ANNOTATIONS[0]!])
    }

    store.setInlineAnnotations(otherBookTarget, [SAMPLE_ANNOTATIONS[0]!])
    store.setInlineAnnotations(staleLeaseTarget, [SAMPLE_ANNOTATIONS[0]!])
    expect(Object.keys(useChapterEphemeralDraftStore.getState().byDraft)).toEqual(['101', '102', '103'])

    globalEventBus.emit('FINALIZE_COMPLETE', {
      tabId: 'tab-3',
      chapterNumber: 3,
      chapterTitle: '雨夜车站',
      projectPath: SESSION_A.projectPath,
      projectSession: SESSION_A_NEW_LEASE,
      draftId: 102,
      finalizationId: 'fin-stale',
      contentHash: 'a'.repeat(64),
      contentRevision: 1,
      snapshotContent: '旧租约定稿事件',
      publicationStatus: 'published',
    })
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch3Draft1, 300)).not.toBeNull()

    globalEventBus.emit('FINALIZE_COMPLETE', {
      tabId: 'tab-3',
      chapterNumber: 3,
      chapterTitle: '雨夜车站',
      projectPath: 'c:\\novels\\booka',
      projectSession: SESSION_A_WIN,
      draftId: 102,
      finalizationId: 'fin-3',
      contentHash: 'b'.repeat(64),
      contentRevision: 1,
      snapshotContent: '定稿正文',
      publicationStatus: 'published',
    })
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch3Draft1)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch3Draft1)).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch3Draft2)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch4Draft1, 300)).not.toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch4Draft1)).toHaveLength(1)

    globalEventBus.emit('PROJECT_CHANGED', {
      projectPath: SESSION_B.projectPath,
      projectSession: SESSION_B,
    })
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch4Draft1, 300)).not.toBeNull()

    useChapterEphemeralDraftStore.getState().syncSession(SESSION_A_NEW_LEASE)
    expect(useChapterEphemeralDraftStore.getState().byDraft).toEqual({})

    const newLeaseCh4 = makeChapterDraftEphemeralTarget(SESSION_A_NEW_LEASE, 4, 103)!
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(newLeaseCh4, [SAMPLE_ANNOTATIONS[0]!])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(newLeaseCh4)).toHaveLength(1)

    useChapterEphemeralDraftStore.getState().syncSession(null)
    expect(useChapterEphemeralDraftStore.getState().session).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().byDraft).toEqual({})

    setActiveProjectSessionContext(null)
    globalEventBus.emit('PROJECT_CHANGED', {
      projectPath: SESSION_B.projectPath,
      projectSession: SESSION_B,
    })
    expect(useChapterEphemeralDraftStore.getState().session).toBeNull()
  })

  it('槽位同步保存 annotationDocText、annotationSavedContent 与 staleAnnotationWarning，审稿草稿更新不覆盖且可独立关闭警告', () => {
    const store = useChapterEphemeralDraftStore.getState()
    store.syncSession(SESSION_A)
    const target = makeChapterDraftEphemeralTarget(SESSION_A, 3, 101)!
    const doc = '雨从傍晚开始没停过。\n他第三次展开信纸。'

    store.restoreInlineAnnotations(target, {
      annotations: [SAMPLE_ANNOTATIONS[0]!],
      docText: doc,
      savedContent: '原始已存正文',
      staleWarning: { invalidatedCount: 1, snippets: ['他第三次展开信纸'] },
    })

    const slot = useChapterEphemeralDraftStore.getState().byDraft[101]
    expect(slot?.annotationDocText).toBe(doc)
    expect(slot?.annotationSavedContent).toBe('原始已存正文')
    expect(useChapterEphemeralDraftStore.getState().getStaleAnnotationWarning(target)).toEqual({
      invalidatedCount: 1,
      snippets: ['他第三次展开信纸'],
    })

    store.setReviewDraft(target, {
      reviewSourceId: 301,
      items: SAMPLE_ITEMS,
      overallGuidance: '保持克制',
    })
    expect(useChapterEphemeralDraftStore.getState().byDraft[101]).toMatchObject({
      annotationDocText: doc,
      annotationSavedContent: '原始已存正文',
      staleAnnotationWarning: { invalidatedCount: 1, snippets: ['他第三次展开信纸'] },
    })

    store.removeInlineAnnotations(target, ['ann-1'])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(target)).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getStaleAnnotationWarning(target)).toEqual({
      invalidatedCount: 1,
      snippets: ['他第三次展开信纸'],
    })

    store.clearReviewDraft(target)
    expect(useChapterEphemeralDraftStore.getState().byDraft[101]?.staleAnnotationWarning).toEqual({
      invalidatedCount: 1,
      snippets: ['他第三次展开信纸'],
    })

    store.clearStaleAnnotationWarning(target)
    expect(useChapterEphemeralDraftStore.getState().byDraft[101]).toBeUndefined()
  })
})
