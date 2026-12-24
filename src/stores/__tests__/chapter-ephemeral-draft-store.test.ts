import { beforeEach, describe, expect, it } from 'vitest'
import { globalEventBus } from '../../shared/event-bus'
import type { EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import {
  makeChapterDraftEphemeralKey,
  sanitizeAnnotationsForDoc,
  useChapterEphemeralDraftStore,
  type EphemeralReviewItem,
} from '../chapter-ephemeral-draft-store'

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
  { id: 'ann-2', from: 10, to: 18, selectedText: '他第三次展开信纸', instruction: '写出字迹' },
]

describe('chapter-ephemeral-draft-store', () => {
  beforeEach(() => {
    useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  })

  it('按规范化作品路径、正整数章号与 draftId 生成主键，非法参数返回 null', () => {
    const winKey = makeChapterDraftEphemeralKey('C:\\Novels\\BookA\\', 3, 101)
    const slashKey = makeChapterDraftEphemeralKey('c:/novels/booka', 3, 101)
    expect(winKey).not.toBeNull()
    expect(winKey).toBe(slashKey)
    expect(makeChapterDraftEphemeralKey('', 3, 101)).toBeNull()
    expect(makeChapterDraftEphemeralKey('C:/Novels/BookA', 0, 101)).toBeNull()
    expect(makeChapterDraftEphemeralKey('C:/Novels/BookA', 3, undefined)).toBeNull()
    expect(makeChapterDraftEphemeralKey('C:/Novels/BookA', 3, -5)).toBeNull()
  })

  it('分槽保存审稿清单草稿与行内批注，互不覆盖，且按 reviewSourceId 隔离新旧审稿报告', () => {
    const key = makeChapterDraftEphemeralKey('C:/Novels/BookA', 3, 101)!
    const store = useChapterEphemeralDraftStore.getState()
    store.setReviewDraft(key, {
      reviewSourceId: 201,
      items: SAMPLE_ITEMS,
      overallGuidance: '保持克制语气',
      editingChecklist: true,
    })
    store.setInlineAnnotations(key, SAMPLE_ANNOTATIONS, '雨从傍晚开始没停过。他第三次展开信纸。')

    const restoredReview = useChapterEphemeralDraftStore.getState().getReviewDraft(key, 201)
    expect(restoredReview).toEqual({
      reviewSourceId: 201,
      items: SAMPLE_ITEMS,
      customItems: [SAMPLE_ITEMS[1]],
      overallGuidance: '保持克制语气',
      editingChecklist: true,
    })
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(key, 202)).toBeNull()

    useChapterEphemeralDraftStore.getState().clearReviewDraft(key)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(key)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(key)).toEqual(SAMPLE_ANNOTATIONS)
  })

  it('正文缩短或清空时安全裁剪部分越界锚点、丢弃完全越界或重叠项，不留越界坐标', () => {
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

  it('定稿完成事件、切换新 draftId、切换作品或关闭作品时清理对应暂存槽位', () => {
    const ch3Draft1 = makeChapterDraftEphemeralKey('C:/Novels/BookA', 3, 101)!
    const ch3Draft2 = makeChapterDraftEphemeralKey('C:/Novels/BookA', 3, 102)!
    const ch4Draft1 = makeChapterDraftEphemeralKey('C:/Novels/BookA', 4, 103)!
    const otherBook = makeChapterDraftEphemeralKey('C:/Novels/BookB', 1, 201)!
    const store = useChapterEphemeralDraftStore.getState()

    store.syncActiveProjectPath('C:/Novels/BookA')
    for (const key of [ch3Draft1, ch3Draft2, ch4Draft1]) {
      store.setReviewDraft(key, { reviewSourceId: 300, items: SAMPLE_ITEMS, overallGuidance: '指导', editingChecklist: true })
      store.setInlineAnnotations(key, [SAMPLE_ANNOTATIONS[0]!])
    }

    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(otherBook)).toEqual([])

    globalEventBus.emit('FINALIZE_COMPLETE', {
      tabId: 'tab-3',
      chapterNumber: 3,
      chapterTitle: '雨夜车站',
      projectPath: 'c:\\novels\\booka',
      projectSession: { projectId: 'book-a', leaseId: 'lease-1', projectPath: 'C:/Novels/BookA' },
      draftId: 102,
      finalizationId: 'fin-3',
      contentHash: 'a'.repeat(64),
      contentRevision: 1,
      snapshotContent: '定稿正文',
      publicationStatus: 'published',
    })

    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch3Draft1)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch3Draft1)).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch3Draft2)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch3Draft2)).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch4Draft1, 300)).not.toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch4Draft1)).toHaveLength(1)

    useChapterEphemeralDraftStore.getState().syncActiveProjectPath('C:/Novels/BookB')
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(ch4Draft1)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch4Draft1)).toEqual([])

    useChapterEphemeralDraftStore.getState().setInlineAnnotations(otherBook, [SAMPLE_ANNOTATIONS[0]!])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(otherBook)).toHaveLength(1)
    useChapterEphemeralDraftStore.getState().syncActiveProjectPath(null)
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(otherBook)).toEqual([])
  })
})
