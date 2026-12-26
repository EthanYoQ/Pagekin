import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHumanConfirmedReviewSnapshot,
  serializeHumanConfirmedReviewSnapshot,
} from '../../../shared/human-confirmed-review'
import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import {
  makeChapterDraftEphemeralTarget,
  useChapterEphemeralDraftStore,
} from '../../../stores/chapter-ephemeral-draft-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useEditorStore } from '../../../stores/editor-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { AI_REVIEW, SESSION, chapterProject, createChapterBackend, generationModel } from '../../stage/chapter/__tests__/chapter-fixture'
import { useReviewChecklist, type ReviewChecklistInput } from '../review-checklist'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type ChecklistHandle = ReturnType<typeof useReviewChecklist>

const originalLocale = useLocaleStore.getState()
const originalProject = useProjectStore.getState()
const originalLLM = useLLMStore.getState()
const originalWorkflow = useWorkflowStore.getState()
const originalEditor = useEditorStore.getState()

let root: Root
let host: HTMLDivElement
let backend: ReturnType<typeof createChapterBackend>

beforeEach(() => {
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  backend = createChapterBackend()
  backend.install()
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: chapterProject() })
  useLLMStore.setState({ models: [generationModel('grok')], defaultModelId: 'grok', loaded: true })
  setActiveProjectSessionContext(SESSION)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await act(async () => root.unmount())
  host.remove()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useLocaleStore.setState(originalLocale, true)
  useProjectStore.setState(originalProject, true)
  useLLMStore.setState(originalLLM, true)
  useWorkflowStore.setState(originalWorkflow, true)
  useEditorStore.setState(originalEditor, true)
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

describe('useReviewChecklist 确认快照、在途编辑与删除后重确认契约（#1413）', () => {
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

  async function mountChecklistWithCreateGate(options?: { gateCreate?: boolean }) {
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review = backend.addReview(draft, AI_REVIEW)
    const target = makeChapterDraftEphemeralTarget(SESSION, 3, draft.id)!

    let releaseCreate = () => {}
    let createGate = options?.gateCreate === false
      ? Promise.resolve()
      : new Promise<void>(resolve => {
        releaseCreate = resolve
      })
    const armCreateGate = () => {
      createGate = new Promise<void>(resolve => {
        releaseCreate = resolve
      })
    }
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
    let checklist!: ChecklistHandle
    const renderChecklist = async (nextInput: ReviewChecklistInput = input) => {
      const nextSourceId = nextInput.reviewId
      const nextTarget = nextInput.draftId && nextInput.chapterNumber
        ? makeChapterDraftEphemeralTarget(SESSION, nextInput.chapterNumber, nextInput.draftId)
        : null
      const hasEphemeralDraft = nextTarget && nextSourceId
        ? useChapterEphemeralDraftStore.getState().getReviewDraft(nextTarget, nextSourceId) !== null
        : false
      const latestRead = hasEphemeralDraft || nextInput.initialSnapshot ? Promise.resolve() : waitNextLatestRead()
      await act(async () => {
        root.render(<ChecklistHarness input={nextInput} onChecklist={value => { checklist = value }} />)
      })
      await act(async () => {
        await latestRead
      })
    }

    await renderChecklist()
    return {
      draft,
      review,
      target,
      input,
      get checklist() {
        return checklist
      },
      armCreateGate,
      releaseCreate: () => releaseCreate(),
      rerender: renderChecklist,
      remount: async () => {
        await act(async () => {
          root.unmount()
        })
        root = createRoot(host)
        await renderChecklist()
      },
    }
  }

  it('confirmChecklist 按 expectedRevision 清理暂存草稿，重挂载后恢复已确认快照且 editingChecklist 为 false', async () => {
    const fixture = await mountChecklistWithCreateGate()

    expect(fixture.checklist.editingChecklist).toBe(true)
    expect(fixture.checklist.confirmed).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(fixture.target, fixture.review.id)).toBeNull()

    await act(async () => {
      fixture.checklist.updateItem('ai-2', { decision: 'ignore' })
      fixture.checklist.setAuthorGuidance('确认前的修稿指导')
    })

    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(fixture.target, fixture.review.id)).toMatchObject({
      reviewSourceId: fixture.review.id,
      overallGuidance: '确认前的修稿指导',
    })

    let confirmPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      confirmPromise = fixture.checklist.confirmChecklist()
      await Promise.resolve()
    })
    expect(fixture.checklist.confirming).toBe(true)

    let confirmedResult: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      fixture.releaseCreate()
      confirmedResult = await confirmPromise
    })

    expect(confirmedResult).not.toBeNull()
    expect(fixture.checklist.confirmed?.reviewSourceId).toBe(confirmedResult!.reviewSourceId)
    expect(fixture.checklist.editingChecklist).toBe(false)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(fixture.target, fixture.review.id)).toBeNull()
    expect(useChapterEphemeralDraftStore.getState().byDraft).toEqual({})

    await fixture.remount()
    expect(fixture.checklist.confirmed?.reviewSourceId).toBe(confirmedResult!.reviewSourceId)
    expect(fixture.checklist.editingChecklist).toBe(false)
    expect(fixture.checklist.authorGuidance).toBe('确认前的修稿指导')
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(fixture.target, fixture.review.id)).toBeNull()
  })

  it('confirmChecklist 异步在途期间编辑条目、新增意见或修改指导会保持 editingChecklist 为 true，保留新暂存并要求重新确认', async () => {
    const startWorkflow = vi.spyOn(useWorkflowStore.getState(), 'startWorkflow').mockResolvedValue('run-blocked')
    const fixture = await mountChecklistWithCreateGate()

    await act(async () => {
      fixture.checklist.setAuthorGuidance('初版指导')
    })

    let confirmPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      confirmPromise = fixture.checklist.confirmChecklist()
      await Promise.resolve()
    })
    expect(fixture.checklist.confirming).toBe(true)

    await act(async () => {
      fixture.checklist.updateItem('ai-2', { decision: 'ignore' })
      fixture.checklist.addAuthorItem()
    })
    const addedItem = fixture.checklist.items.find(item => item.origin === 'author')!
    await act(async () => {
      fixture.checklist.updateItem(addedItem.id, { description: '确认在途期间新增的人工意见' })
      fixture.checklist.setAuthorGuidance('确认挂起期间追加的指导')
    })

    let inFlightConfirmed: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      fixture.releaseCreate()
      inFlightConfirmed = await confirmPromise
    })

    expect(inFlightConfirmed).toBeNull()
    expect(fixture.checklist.confirmed).toBeNull()
    expect(fixture.checklist.checklistError).toBe('请先确认审稿清单，再修稿。')
    expect(fixture.checklist.editingChecklist).toBe(true)
    expect(fixture.checklist.authorGuidance).toBe('确认挂起期间追加的指导')
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(fixture.target, fixture.review.id)).toMatchObject({
      reviewSourceId: fixture.review.id,
      overallGuidance: '确认挂起期间追加的指导',
    })

    let reviseError: string | null = null
    await act(async () => {
      reviseError = await fixture.checklist.startConfirmedRevision('grok')
    })
    expect(reviseError).toBe('请先确认审稿清单，再修稿。')
    expect(startWorkflow).not.toHaveBeenCalled()

    await fixture.remount()
    expect(fixture.checklist.editingChecklist).toBe(true)
    expect(fixture.checklist.authorGuidance).toBe('确认挂起期间追加的指导')
    expect(fixture.checklist.items.some(item => item.description === '确认在途期间新增的人工意见')).toBe(true)
  })

  it('确认后对人工新增条目调用 removeItem 立即将 editingChecklist 置回 true，禁止跳过重确认把已删条目送入修稿', async () => {
    const startWorkflow = vi.spyOn(useWorkflowStore.getState(), 'startWorkflow').mockResolvedValue('run-refine')
    const fixture = await mountChecklistWithCreateGate({ gateCreate: false })

    await act(async () => {
      fixture.checklist.addAuthorItem()
    })
    const authorItem = fixture.checklist.items.find(item => item.origin === 'author')!
    await act(async () => {
      fixture.checklist.updateItem(authorItem.id, { description: '已决定撤回的人工意见' })
    })

    let firstConfirmed: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      firstConfirmed = await fixture.checklist.confirmChecklist()
    })
    expect(firstConfirmed).not.toBeNull()
    expect(firstConfirmed!.snapshot.items.some(item => item.description === '已决定撤回的人工意见')).toBe(true)
    expect(fixture.checklist.editingChecklist).toBe(false)

    await act(async () => {
      fixture.checklist.removeItem(authorItem.id)
    })

    expect(fixture.checklist.items.some(item => item.id === authorItem.id)).toBe(false)
    expect(fixture.checklist.editingChecklist).toBe(true)
    expect(useChapterEphemeralDraftStore.getState().getReviewDraft(fixture.target, fixture.review.id)?.items.some(
      item => item.description === '已决定撤回的人工意见',
    )).toBe(false)

    let staleDefaultReviseError: string | null = null
    let staleExplicitReviseError: string | null = null
    await act(async () => {
      staleDefaultReviseError = await fixture.checklist.startConfirmedRevision('grok')
      staleExplicitReviseError = await fixture.checklist.startConfirmedRevision('grok', firstConfirmed)
    })
    expect(staleDefaultReviseError).toBe('请先确认审稿清单，再修稿。')
    expect(staleExplicitReviseError).toBe('请先确认审稿清单，再修稿。')
    expect(startWorkflow).not.toHaveBeenCalled()

    fixture.armCreateGate()
    let secondInFlightPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      secondInFlightPromise = fixture.checklist.confirmChecklist()
      await Promise.resolve()
    })
    expect(fixture.checklist.confirming).toBe(true)

    await act(async () => {
      fixture.checklist.addAuthorItem()
    })
    const transientItem = fixture.checklist.items.find(item => item.origin === 'author')!
    await act(async () => {
      fixture.checklist.removeItem(transientItem.id)
    })

    let secondInFlightResult: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    let staleAfterInFlightError: string | null = null
    await act(async () => {
      fixture.releaseCreate()
      secondInFlightResult = await secondInFlightPromise
      staleAfterInFlightError = await fixture.checklist.startConfirmedRevision('grok', firstConfirmed)
    })
    expect(secondInFlightResult).toBeNull()
    expect(staleAfterInFlightError).toBe('请先确认审稿清单，再修稿。')
    expect(startWorkflow).not.toHaveBeenCalled()

    let secondConfirmed: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    let singleTurnReviseError: string | null = 'not-run'
    await act(async () => {
      secondConfirmed = await fixture.checklist.confirmChecklist()
      singleTurnReviseError = await fixture.checklist.startConfirmedRevision('grok', secondConfirmed)
    })
    expect(secondConfirmed).not.toBeNull()
    expect(secondConfirmed!.reviewSourceId).not.toBe(firstConfirmed!.reviewSourceId)
    expect(secondConfirmed!.snapshot.items.some(item => item.description === '已决定撤回的人工意见')).toBe(false)
    expect(fixture.checklist.editingChecklist).toBe(false)
    expect(singleTurnReviseError).toBeNull()
    expect(startWorkflow).toHaveBeenCalledTimes(1)

    fixture.armCreateGate()
    let crossSlotConfirmPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      crossSlotConfirmPromise = fixture.checklist.confirmChecklist()
      await Promise.resolve()
    })

    const otherDraft = backend.addDraft({ status: 'draft', chapterNumber: 4 })
    const otherReview = backend.addReview(otherDraft, AI_REVIEW)
    await fixture.rerender({
      ...fixture.input,
      reportText: otherReview.content,
      draftPath: `ai-novel://draft/${otherDraft.id}`,
      draftId: otherDraft.id,
      chapterNumber: 4,
      chapterDir: 'ai-novel://draft/ch4',
      reviewId: otherReview.id,
      cycle: backend.state.cycles.get(otherReview.id) ?? null,
    })

    let crossSlotInFlightConfirmed: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    let crossSlotReviseError: string | null = null
    await act(async () => {
      fixture.releaseCreate()
      crossSlotInFlightConfirmed = await crossSlotConfirmPromise
      crossSlotReviseError = await fixture.checklist.startConfirmedRevision('grok', secondConfirmed)
    })
    expect(crossSlotInFlightConfirmed).toBeNull()
    expect(crossSlotReviseError).toBe('请先确认审稿清单，再修稿。')
    expect(startWorkflow).toHaveBeenCalledTimes(1)

    await fixture.rerender(fixture.input)

    await act(async () => {
      fixture.checklist.updateItem('ai-1', { description: '确认后直接修改条目说明' })
    })
    expect(fixture.checklist.editingChecklist).toBe(true)

    await act(async () => {
      await fixture.checklist.confirmChecklist()
    })
    expect(fixture.checklist.editingChecklist).toBe(false)

    await act(async () => {
      fixture.checklist.setAuthorGuidance('确认后直接补充总体指导')
    })
    expect(fixture.checklist.editingChecklist).toBe(true)
  })

  it('写库前发生编辑或切槽位会中止 db:review-create，并发新确认 C2 不被旧请求污染，且阻断 db:review-get-latest 晚到分裂', async () => {
    const startWorkflow = vi.spyOn(useWorkflowStore.getState(), 'startWorkflow').mockResolvedValue('run-c2')
    const draftA = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const reviewA = backend.addReview(draftA, AI_REVIEW)
    const draftB = backend.addDraft({ status: 'draft', chapterNumber: 4 })
    const reviewB = backend.addReview(draftB, AI_REVIEW)

    const staleSnapshot = createHumanConfirmedReviewSnapshot({
      sourceReviewId: reviewA.id,
      sourceDraft: {
        id: draftA.id,
        chapterNumber: 3,
        version: draftA.version,
        status: 'draft',
        content: draftA.content,
      },
      summary: '旧确认摘要',
      authorGuidance: '过期历史指导',
      items: [
        {
          category: '前后矛盾',
          severity: 'error',
          description: '历史确认条目',
          decision: 'apply',
          origin: 'ai',
        },
      ],
    })!

    let holdLatest = true
    let releaseLatest!: () => void
    const latestGate = new Promise<void>(resolve => { releaseLatest = resolve })
    let holdNextIndex = false
    let markNextIndexEntered = () => {}
    let releaseNextIndex!: () => void
    let nextIndexGate = Promise.resolve()
    const armNextIndexGate = () => {
      holdNextIndex = true
      nextIndexGate = new Promise<void>(resolve => { releaseNextIndex = resolve })
      return new Promise<void>(resolve => { markNextIndexEntered = resolve })
    }
    let holdFirstCreate = false
    let markFirstCreateEntered = () => {}
    let releaseFirstCreate!: () => void
    let firstCreateGate = Promise.resolve()
    const armFirstCreateGate = () => {
      holdFirstCreate = true
      firstCreateGate = new Promise<void>(resolve => { releaseFirstCreate = resolve })
      return new Promise<void>(resolve => { markFirstCreateEntered = resolve })
    }

    const answer = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:review-get-latest' && args[0] === draftA.id && holdLatest) {
        holdLatest = false
        await latestGate
        return {
          id: reviewA.id + 500,
          baseDraftId: draftA.id,
          reviewIndex: 2,
          content: serializeHumanConfirmedReviewSnapshot(staleSnapshot),
          createdAt: '2026-10-12 20:00:00',
        }
      }
      if (channel === 'db:review-next-index' && holdNextIndex) {
        holdNextIndex = false
        markNextIndexEntered()
        await nextIndexGate
      }
      if (channel === 'db:review-create' && holdFirstCreate) {
        holdFirstCreate = false
        const created = await answer(channel, ...args)
        markFirstCreateEntered()
        await firstCreateGate
        return created
      }
      return answer(channel, ...args)
    })

    const inputA: ReviewChecklistInput = {
      reportText: reviewA.content,
      draftPath: `ai-novel://draft/${draftA.id}`,
      draftId: draftA.id,
      chapterNumber: 3,
      chapterDir: 'ai-novel://draft/ch3',
      reviewId: reviewA.id,
      projectKey: SESSION.projectPath,
      initialSnapshot: null,
      cycle: backend.state.cycles.get(reviewA.id) ?? null,
    }
    const inputB: ReviewChecklistInput = {
      reportText: reviewB.content,
      draftPath: `ai-novel://draft/${draftB.id}`,
      draftId: draftB.id,
      chapterNumber: 4,
      chapterDir: 'ai-novel://draft/ch4',
      reviewId: reviewB.id,
      projectKey: SESSION.projectPath,
      initialSnapshot: null,
      cycle: backend.state.cycles.get(reviewB.id) ?? null,
    }

    let checklist!: ChecklistHandle
    await act(async () => {
      root.render(<ChecklistHarness input={inputA} onChecklist={value => { checklist = value }} />)
    })

    const firstCreateEntered = armFirstCreateGate()
    let initialConfirmPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      initialConfirmPromise = checklist.confirmChecklist()
      await firstCreateEntered
    })
    await act(async () => {
      releaseLatest()
      await Promise.resolve()
    })
    let initialSaved: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      releaseFirstCreate()
      initialSaved = await initialConfirmPromise
    })
    expect(initialSaved).not.toBeNull()
    expect(checklist.authorGuidance).toBe('')
    expect(checklist.confirmed?.reviewSourceId).toBe(initialSaved!.reviewSourceId)
    expect(checklist.editingChecklist).toBe(false)
    expect(backend.writes('db:review-create')).toHaveLength(1)

    await act(async () => {
      checklist.setAuthorGuidance('准备确认第一版')
    })
    const editNextIndexEntered = armNextIndexGate()
    let editBeforeWritePromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      editBeforeWritePromise = checklist.confirmChecklist()
      await editNextIndexEntered
    })
    expect(checklist.confirming).toBe(true)

    await act(async () => {
      checklist.setAuthorGuidance('写库前又改了指导')
    })
    let editBeforeWriteResult: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      releaseNextIndex()
      editBeforeWriteResult = await editBeforeWritePromise
    })
    expect(editBeforeWriteResult).toBeNull()
    expect(backend.writes('db:review-create')).toHaveLength(1)
    expect(checklist.checklistError).toBe('请先确认审稿清单，再修稿。')
    expect(checklist.confirming).toBe(false)

    const slotNextIndexEntered = armNextIndexGate()
    let slotSwitchPromise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      slotSwitchPromise = checklist.confirmChecklist()
      await slotNextIndexEntered
    })
    expect(checklist.confirming).toBe(true)

    await act(async () => {
      root.render(<ChecklistHarness input={inputB} onChecklist={value => { checklist = value }} />)
    })
    expect(checklist.confirming).toBe(false)
    expect(checklist.checklistError).toBeNull()

    const originalDraftAContent = draftA.content
    draftA.content = '槽位 A 已失活且源草稿变化'
    let slotSwitchResult: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      releaseNextIndex()
      slotSwitchResult = await slotSwitchPromise
    })
    expect(slotSwitchResult).toBeNull()
    expect(backend.writes('db:review-create')).toHaveLength(1)
    expect(checklist.checklistError).toBeNull()
    expect(checklist.confirming).toBe(false)
    draftA.content = originalDraftAContent

    await act(async () => {
      root.render(<ChecklistHarness input={inputA} onChecklist={value => { checklist = value }} />)
    })
    await act(async () => {
      checklist.setAuthorGuidance('C1 待取代指导')
    })
    const c1CreateEntered = armFirstCreateGate()
    let c1Promise!: Promise<Awaited<ReturnType<ChecklistHandle['confirmChecklist']>>>
    await act(async () => {
      c1Promise = checklist.confirmChecklist()
      await c1CreateEntered
    })
    expect(checklist.confirming).toBe(true)

    await act(async () => {
      checklist.setAuthorGuidance('C2 最终生效指导')
    })
    let c2Saved: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      c2Saved = await checklist.confirmChecklist()
    })
    expect(c2Saved).not.toBeNull()
    expect(checklist.confirmed?.reviewSourceId).toBe(c2Saved!.reviewSourceId)
    expect(checklist.editingChecklist).toBe(false)
    expect(checklist.confirming).toBe(false)

    let c1Result: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    let reviseOmittedArgError: string | null = 'not-run'
    await act(async () => {
      releaseFirstCreate()
      c1Result = await c1Promise
      reviseOmittedArgError = await checklist.startConfirmedRevision('grok')
    })
    expect(c1Result).toBeNull()
    expect(checklist.confirmed?.reviewSourceId).toBe(c2Saved!.reviewSourceId)
    expect(checklist.authorGuidance).toBe('C2 最终生效指导')
    expect(checklist.editingChecklist).toBe(false)
    expect(checklist.checklistError).toBeNull()
    expect(checklist.confirming).toBe(false)
    expect(reviseOmittedArgError).toBeNull()
    expect(startWorkflow).toHaveBeenCalledTimes(1)
  })

  it('confirmChecklist 与 startConfirmedRevision 在编辑器有未保存修改时先自动保存，保存失败则中止且不写库或启动修稿（#1462）', async () => {
    const startWorkflow = vi.spyOn(useWorkflowStore.getState(), 'startWorkflow').mockResolvedValue('run-autosave')
    const draft = backend.addDraft({ status: 'draft', chapterNumber: 3 })
    const review = backend.addReview(draft, AI_REVIEW)
    const draftPath = `ai-novel://draft/${draft.id}`
    useEditorStore.setState({
      tabs: [{
        id: 'tab-autosave',
        name: '第 3 章',
        type: 'chapter',
        filePath: draftPath,
        projectKey: SESSION.projectPath,
        draftId: draft.id,
        content: draft.content,
        savedContent: draft.content,
        dirty: true,
      }],
      activeTabId: 'tab-autosave',
    })

    let failSave = true
    const saveDraft = vi.fn(async () => {
      if (failSave) throw new Error('disk full')
      useEditorStore.setState(state => ({
        tabs: state.tabs.map(tab => tab.id === 'tab-autosave' ? { ...tab, dirty: false } : tab),
      }))
    })

    let checklist!: ChecklistHandle
    const input: ReviewChecklistInput = {
      reportText: review.content,
      draftPath,
      draftId: draft.id,
      chapterNumber: 3,
      chapterDir: 'ai-novel://draft/ch3',
      reviewId: review.id,
      projectKey: SESSION.projectPath,
      initialSnapshot: null,
      cycle: backend.state.cycles.get(review.id) ?? null,
      saveDraft,
    }
    await act(async () => {
      root.render(<ChecklistHarness input={input} onChecklist={value => { checklist = value }} />)
    })

    let failedConfirm: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      failedConfirm = await checklist.confirmChecklist()
    })
    expect(saveDraft).toHaveBeenCalledTimes(1)
    expect(failedConfirm).toBeNull()
    expect(checklist.checklistError).toMatch(/保存|disk full/)
    expect(backend.writes('db:review-create')).toEqual([])

    failSave = false
    let okConfirm: Awaited<ReturnType<ChecklistHandle['confirmChecklist']>> = null
    await act(async () => {
      okConfirm = await checklist.confirmChecklist()
    })
    expect(saveDraft).toHaveBeenCalledTimes(2)
    expect(okConfirm).not.toBeNull()
    expect(useEditorStore.getState().tabs[0]?.dirty).toBe(false)

    useEditorStore.setState(state => ({
      tabs: state.tabs.map(tab => tab.id === 'tab-autosave' ? { ...tab, dirty: true } : tab),
    }))
    let reviseErr: string | null = 'init'
    await act(async () => {
      reviseErr = await checklist.startConfirmedRevision('grok', okConfirm)
    })
    expect(saveDraft).toHaveBeenCalledTimes(3)
    expect(reviseErr).toBeNull()
    expect(startWorkflow).toHaveBeenCalledTimes(1)
  })
})
