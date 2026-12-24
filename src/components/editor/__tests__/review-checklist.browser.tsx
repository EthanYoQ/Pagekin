import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import {
  makeChapterDraftEphemeralTarget,
  useChapterEphemeralDraftStore,
} from '../../../stores/chapter-ephemeral-draft-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { AI_REVIEW, SESSION, chapterProject, createChapterBackend } from '../../stage/chapter/__tests__/chapter-fixture'
import { useReviewChecklist, type ReviewChecklistInput } from '../review-checklist'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type ChecklistHandle = ReturnType<typeof useReviewChecklist>

const originalLocale = useLocaleStore.getState()
const originalProject = useProjectStore.getState()

let root: Root
let host: HTMLDivElement
let backend: ReturnType<typeof createChapterBackend>

beforeEach(() => {
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  backend = createChapterBackend()
  backend.install()
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: chapterProject() })
  setActiveProjectSessionContext(SESSION)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useLocaleStore.setState(originalLocale, true)
  useProjectStore.setState(originalProject, true)
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

describe('useReviewChecklist confirmChecklist 与 setEditingChecklist 暂存同步（#1413）', () => {
  function ChecklistHarness({
    input,
    onChecklist,
  }: {
    input: ReviewChecklistInput
    onChecklist: (value: ChecklistHandle) => void
  }) {
    const checklist = useReviewChecklist(input)
    useLayoutEffect(() => {
      onChecklist(checklist)
    })
    return (
      <output data-role="state">
        {`${checklist.editingChecklist ? 'editing' : 'settled'}:${checklist.confirmed?.reviewSourceId ?? 'none'}:${checklist.authorGuidance}`}
      </output>
    )
  }

  it('在 confirmChecklist 异步挂起期间调用 setEditingChecklist(false)，确认完成后不会残留被误判已清理的孤儿暂存草稿', async () => {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review = backend.addReview(draft, AI_REVIEW)
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!

    let releaseCreate!: () => void
    const createGate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let latestResolved = () => {}
    const waitNextLatestRead = () => new Promise<void>(resolve => {
      latestResolved = resolve
    })
    const answer = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:review-create') await createGate
      const result = await answer(channel, ...args)
      if (channel === 'db:review-get-latest') latestResolved()
      return result
    })

    const input: ReviewChecklistInput = {
      reportText: review.content,
      draftPath: `ai-novel://draft/${draft.id}`,
      draftId: draft.id,
      chapterNumber: 3,
      chapterDir: 'ai-novel://draft/ch3',
      reviewId: review.id,
      projectKey: SESSION.projectPath,
      initialSnapshot: null,
      cycle: backend.state.cycles.get(review.id) ?? null,
    }
    let currentChecklist!: ChecklistHandle

    const initialLatest = waitNextLatestRead()
    await act(async () => {
      root.render(<ChecklistHarness input={input} onChecklist={value => { currentChecklist = value }} />)
    })
    await act(async () => {
      await initialLatest
    })

    await act(async () => {
      currentChecklist.updateItem('ai-2', { decision: 'ignore' })
      currentChecklist.setAuthorGuidance('确认前的修稿指导')
      currentChecklist.setEditingChecklist(true)
    })

    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, review.id)).toMatchObject({
      reviewSourceId: review.id,
      overallGuidance: '确认前的修稿指导',
      editingChecklist: true,
    })

    let confirmPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      confirmPromise = currentChecklist.confirmChecklist()
      await Promise.resolve()
    })
    expect(currentChecklist.confirming).toBe(true)

    await act(async () => {
      currentChecklist.setEditingChecklist(false)
    })
    expect(currentChecklist.editingChecklist).toBe(false)

    let confirmedResult: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      releaseCreate()
      confirmedResult = await confirmPromise
    })

    expect(confirmedResult).not.toBeNull()
    expect(currentChecklist.confirmed?.reviewSourceId).toBe(confirmedResult!.reviewSourceId)
    expect(currentChecklist.editingChecklist).toBe(false)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, review.id)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().byDraft).toEqual({})

    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    let remountChecklist!: ChecklistHandle
    const remountLatest = waitNextLatestRead()
    await act(async () => {
      root.render(<ChecklistHarness input={input} onChecklist={value => { remountChecklist = value }} />)
    })
    await act(async () => {
      await remountLatest
    })
    expect(remountChecklist.confirmed?.reviewSourceId).toBe(confirmedResult!.reviewSourceId)
    expect(remountChecklist.editingChecklist).toBe(false)
    expect(remountChecklist.authorGuidance).toBe('确认前的修稿指导')
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, review.id)).toBeNull()
  })

  it('初始无用户编辑时切 setEditingChecklist(false) 不写暂存且重复调用为 no-op，确认挂起期间重新开启编辑或追加修改仍保留暂存', async () => {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review = backend.addReview(draft, AI_REVIEW)
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!

    const input: ReviewChecklistInput = {
      reportText: review.content,
      draftPath: `ai-novel://draft/${draft.id}`,
      draftId: draft.id,
      chapterNumber: 3,
      chapterDir: 'ai-novel://draft/ch3',
      reviewId: review.id,
      projectKey: SESSION.projectPath,
      initialSnapshot: null,
      cycle: backend.state.cycles.get(review.id) ?? null,
    }
    let releaseCreate!: () => void
    const createGate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let latestResolved = () => {}
    const initialLatest = new Promise<void>(resolve => {
      latestResolved = resolve
    })
    const answer = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:review-create') await createGate
      const result = await answer(channel, ...args)
      if (channel === 'db:review-get-latest') latestResolved()
      return result
    })

    let currentChecklist!: ChecklistHandle

    await act(async () => {
      root.render(<ChecklistHarness input={input} onChecklist={value => { currentChecklist = value }} />)
    })
    await act(async () => {
      await initialLatest
    })
    expect(currentChecklist.editingChecklist).toBe(true)

    await act(async () => {
      currentChecklist.setEditingChecklist(false)
    })
    expect(currentChecklist.editingChecklist).toBe(false)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, review.id)).toBeNull()

    const itemsAfterFirstClose = currentChecklist.items
    await act(async () => {
      currentChecklist.setEditingChecklist(false)
    })
    expect(currentChecklist.items).toBe(itemsAfterFirstClose)
    expect(currentChecklist.editingChecklist).toBe(false)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, review.id)).toBeNull()

    await act(async () => {
      currentChecklist.setAuthorGuidance('初版指导')
      currentChecklist.setEditingChecklist(true)
    })

    let confirmPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      confirmPromise = currentChecklist.confirmChecklist()
      await Promise.resolve()
    })

    await act(async () => {
      currentChecklist.setEditingChecklist(false)
      currentChecklist.setAuthorGuidance('确认挂起期间追加的指导')
      currentChecklist.setEditingChecklist(false)
    })

    await act(async () => {
      releaseCreate()
      await confirmPromise
    })

    expect(currentChecklist.editingChecklist).toBe(false)
    expect(currentChecklist.authorGuidance).toBe('确认挂起期间追加的指导')
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(target, review.id)).toMatchObject({
      reviewSourceId: review.id,
      overallGuidance: '确认挂起期间追加的指导',
      editingChecklist: false,
    })
  })
})
