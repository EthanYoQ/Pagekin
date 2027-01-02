import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import '../../../../index.css'
import '../../../../styles/paper-ink/index.css'
import '../../stage.css'
import {
  clearPendingBlueprintRenameSync,
  getPendingBlueprintRenameRefreshSnapshot,
  hasPendingBlueprintRenameRefresh,
  isBlueprintRenameSaveBlocked,
  recordBlueprintRenameRefreshRequired,
} from '../../../../shared/blueprint-rename-refresh'
import { loadDirectoryBlueprints } from '../../../../services/workflows/directory-workflow'
import {
  type CharacterRenameImpact,
  type CharacterRosterCommitReceipt,
} from '../../../../shared/character-roster'
import { globalEventBus } from '../../../../shared/event-bus'
import {
  CHAPTER_CARD_TAB_ID,
  getChapterCardProjectDraft,
  parseChapterCardDraftLedger,
  persistChapterCardDraftLedger,
  updateChapterCardProjectDraft,
} from '../../../editor/chapter-card-draft-ledger'
import type { ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { EMPTY_CARD, useCharacterStore, type CharacterCard } from '../../../../stores/character-store'
import { useBlueprintRippleDraftStore } from '../../../../stores/blueprint-ripple-draft-store'
import { saveDirtyEditorChangesForExit, useEditorStore } from '../../../../stores/editor-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import StageBlueprint from '../../blueprint/StageBlueprint'
import StageCharacters from '../StageCharacters'
import { resizeViewport } from '../../../ui/__tests__/viewport'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: 'salt-harbor', projectPath: 'C:/novels/salt-harbor', leaseId: 'lease-1' }
const lujiu: CharacterCard = { ...EMPTY_CARD, characterId: 'c-lujiu', name: '陆九', role: 'protagonist' }
const shenqing: CharacterCard = { ...EMPTY_CARD, characterId: 'c-shenqing', name: '沈青', role: 'supporting' }

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}

const restores = [useProjectStore, useWorkflowStore, useStageStore, useLocaleStore, useEditorStore, useCharacterStore, useBlueprintRippleDraftStore]
  .map(store => snapshot(store as StoreApi<unknown>))

let root: Root | undefined
let host: HTMLDivElement | undefined
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>
let blueprintRows: Array<{
  chapterNumber: number
  title: string
  role: string
  purpose: string
  keyEvents: string
  characters: string[]
  suspenseHook: string
  userGuidance: string
  startState: string
  endState: string
  mustAvoid: string
  povCharacter: string
  notes: string
  notesUpdatedAt: string
}>

beforeEach(async () => {
  await resizeViewport(1280, 900)
  blueprintRows = [
    {
      chapterNumber: 1,
      title: '夜访盐港',
      role: 'opening',
      purpose: '码头会面',
      keyEvents: '陆九在雨夜码头拦住沈青。',
      characters: ['沈青', '陆九'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '陆九',
      notes: '',
      notesUpdatedAt: '',
    },
  ]

  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'db:character-roster-commit') {
      const request = args[0] as { entries: Array<Record<string, unknown>>; operationId: string }
      const renamed = request.entries.find(entry => entry.characterId === 'c-lujiu')
      const nextName = String(renamed?.name ?? '陆九')
      const syncedChapters = blueprintRows
        .filter(row => row.characters.includes('陆九') || row.povCharacter === '陆九')
        .map(row => row.chapterNumber)
      blueprintRows = blueprintRows.map(row => ({
        ...row,
        characters: row.characters.map(name => (name === '陆九' ? nextName : name)),
        povCharacter: row.povCharacter === '陆九' ? nextName : row.povCharacter,
      }))
      const renameImpact: CharacterRenameImpact = {
        renames: [{ characterId: 'c-lujiu', previousName: '陆九', newName: nextName }],
        approvedBlueprintReplacements: { 陆九: nextName },
        syncedBlueprintChapters: syncedChapters,
        syncedCharactersFieldCount: syncedChapters.length,
        syncedPovFieldCount: syncedChapters.length,
        skippedAmbiguousBlueprintChapters: [],
        remnants: {
          blueprintProseChapters: [1],
          coreFields: ['premise', 'synopsis'],
          characterProfileCount: 1,
          finalizedChapters: [1],
          draftChapters: [],
          continuityChapters: [1],
        },
      }
      const receipt: CharacterRosterCommitReceipt = {
        operationId: request.operationId,
        payloadHash: 'a'.repeat(64),
        revision: 2,
        idempotent: false,
        created: [],
        snapshot: {
          schemaVersion: 1,
          revision: 2,
          identityRevision: 2,
          migrationState: 'ready',
          status: 'ready',
          entries: request.entries as never,
          renderedMarkdown: '',
          projectionHash: 'p'.repeat(64),
          factHash: 'f'.repeat(64),
          nameOnlyFactHash: 'n'.repeat(64),
        },
        renameImpact,
      }
      return { success: true, receipt }
    }
    if (channel === 'db:blueprint-get-all') return structuredClone(blueprintRows)
    if (channel === 'db:blueprint-upsert') {
      const saved = args[0] as (typeof blueprintRows)[number]
      blueprintRows = blueprintRows.map(row => (row.chapterNumber === saved.chapterNumber ? structuredClone(saved) : row))
      return { success: true }
    }
    if (channel === 'db:draft-list-all') return []
    if (channel === 'db:blueprint-relationship-hints') return {}
    if (channel === 'db:character-continuity-preflight-nodes') return []
    if (channel === 'db:consistency-exemption-list') return []
    if (channel === 'db:character-continuity-timeline') return { nodes: [], chapterRange: { next: 1, last: 1 }, relations: [], unfinalizedChapters: [], stateUpdatedChapter: 0 }
    if (channel === 'finalized-character:list-relation-candidates') return []
    if (channel === 'character-proposal:list-pending-finalized') return []
    if (channel === 'character-proposal:list-pending-finalized-groups') return []
    if (channel === 'finalized-character:list-state-candidates') return []
    if (channel === 'character-avatar:read-batch') return { success: true, avatars: [] }
    if (channel === 'db:project-core-get') return null
    if (channel === 'db:story-secrets-get') return []
    if (channel === 'generation:find-blueprint-recovery') return null
    if (channel === 'generation:list') return []
    if (channel === 'db:chapter-trash-list') return { success: true, items: [] }
    if (channel === 'db:draft-authority-sequence') return { status: 'ready', nextChapterNumber: 1, gaps: [], duplicateChapterNumbers: [], finalizedChapterNumbers: [] }
    return null
  })

  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
  useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId, name: '盐港旧事', novelConfig: {} } as unknown as ProjectData })
  setActiveProjectSessionContext(session)
  useWorkflowStore.setState({ activeRuns: [], history: [], waitingRuns: {}, globalLogs: [] })
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} } as never)
  useCharacterStore.setState({
    characters: [lujiu, shenqing],
    dataProjectKey: session.projectPath,
    dataProjectSession: session,
    loadingProjectKey: null,
    loadingProjectSession: null,
    lastError: null,
    identityBusy: false,
    saving: false,
    loaded: true,
    selectedId: lujiu.characterId,
    rosterRevision: 1,
    identityRevision: 1,
  })
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 1200px; height: 900px; display: flex; flex-direction: column'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  clearPendingBlueprintRenameSync()
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
  vi.restoreAllMocks()
})

describe('角色改名影响提示与蓝图即时刷新', () => {
  it('改名保存后在角色页展示无白底框无横线的纸墨 Notice，蓝图页同步刷新为新名，并支持跳转蓝图与关闭', async () => {
    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const saveButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveButton.click())

    await vi.waitFor(() => {
      const notice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('已同步')
      expect(notice!.textContent).toContain('出场人物')
      expect(notice!.textContent).toContain('视角人物')
      expect(notice!.textContent).toContain('不会自动替换')
      expect(notice!.textContent).toContain('故事前提')
      expect(notice!.textContent).toContain('情节大纲')
      expect(notice!.textContent).toContain('已定稿正文')
      expect(notice!.textContent).toContain('章节要点与连续性记录（第 1 章）')
    })

    const notice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    const style = getComputedStyle(notice)
    expect(style.backgroundColor).toBe('rgba(0, 0, 0, 0)')
    expect(style.borderTopWidth).toBe('0px')
    expect(style.borderBottomWidth).toBe('0px')
    expect(host!.querySelectorAll('.cast-page .pi-btn--primary')).toHaveLength(1)

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
      const povSelect = host!.querySelector<HTMLSelectElement>('.stage-bp-pov')!
      expect(povSelect.value).toBe('陆沉')
    })

    const openBlueprint = [...notice.querySelectorAll('button')].find(btn => btn.textContent === '前往蓝图')!
    await act(async () => openBlueprint.click())
    expect(useEditorStore.getState().tabs.some(tab => tab.type === 'chapter-card' && tab.chapterNumber === 1)).toBe(true)

    const dismiss = [...notice.querySelectorAll('button')].find(btn => btn.textContent === '知道了')!
    await act(async () => dismiss.click())
    expect(host!.querySelector('.cast-profile-body .pi-notice')).toBeNull()
  })

  it.each([
    ['en-US', 'Characters', 'Point of view', 'not replaced automatically', 'Chapter notes and continuity records', 'Open blueprints', 'Dismiss'],
    ['ja-JP', '登場人物', '視点人物', '自動置換されません', '章の要点・整合性記録', 'ブループリントを開く', '閉じる'],
  ] as const)('支持 %s 界面文案且不出现实现黑话', async (locale, castLabel, povLabel, boundaryText, continuityLabel, openLabel, dismissLabel) => {
    useLocaleStore.setState({ locale: locale === 'ja-JP' ? 'en-US' : locale, interfaceLocale: locale })
    const impact: CharacterRenameImpact = {
      renames: [{ characterId: 'c-lujiu', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [1, 2],
      syncedCharactersFieldCount: 2,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [3],
      remnants: {
        blueprintProseChapters: [1, 2],
        coreFields: ['coreOutline', 'synopsis'],
        characterProfileCount: 1,
        finalizedChapters: [1],
        draftChapters: [2],
        continuityChapters: [1],
      },
    }
    useCharacterStore.setState({ renameImpact: { projectSession: session, impact } } as never)

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const notice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(notice).not.toBeNull()
    expect(notice.dataset.tone).toBe('warn')
    expect(notice.textContent).toContain(castLabel)
    expect(notice.textContent).toContain(povLabel)
    expect(notice.textContent).toContain(boundaryText)
    expect(notice.textContent).toContain(continuityLabel)
    expect(notice.textContent).not.toMatch(/SQLite|JSON|pov_character|project_core|blueprints\.|summary_snapshots/i)
    expect([...notice.querySelectorAll('button')].map(btn => btn.textContent)).toEqual([openLabel, dismissLabel])
  })

  it('无旧名残余且无同名冲突时使用 ok 语气，多段不连续章节折叠展示完整列表', async () => {
    const okImpact: CharacterRenameImpact = {
      renames: [{ characterId: 'c-lujiu', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [1, 3, 5, 7, 9, 11],
      syncedCharactersFieldCount: 6,
      syncedPovFieldCount: 2,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [],
        coreFields: [],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    useCharacterStore.setState({ renameImpact: { projectSession: session, impact: okImpact } } as never)

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const notice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(notice.dataset.tone).toBe('ok')
    expect(notice.textContent).toContain('第 1、3、5、7 章等共 6 章')
    expect(notice.textContent).not.toContain('仍保留旧名')
    const details = notice.querySelector<HTMLDetailsElement>('.cast-rename-details')!
    expect(details).not.toBeNull()
    expect(details.textContent).toContain('第 1、3、5、7、9、11 章')
  })

  it('同章部分同步且存在多段不连续同名跳过章时：只报已批准改名与实际同步字段、不承诺新草稿直接用新名，并在折叠详情展示全部跳过章号', async () => {
    const partialImpact: CharacterRenameImpact = {
      renames: [
        { characterId: 'c-shenqing', previousName: '沈青', newName: '沈砚' },
        { characterId: 'c-lujiu', previousName: '陆九', newName: '陆沉' },
      ],
      approvedBlueprintReplacements: { 沈青: '沈砚' },
      syncedBlueprintChapters: [1],
      syncedCharactersFieldCount: 1,
      syncedPovFieldCount: 0,
      skippedAmbiguousBlueprintChapters: [1, 3, 5, 7, 9, 11],
      remnants: {
        blueprintProseChapters: [],
        coreFields: [],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    useCharacterStore.setState({ renameImpact: { projectSession: session, impact: partialImpact } } as never)

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const notice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(notice.dataset.tone).toBe('warn')
    expect(notice.querySelector('.pi-notice-title')?.textContent).toBe('已同步 1 章蓝图的出场人物')
    expect(notice.textContent).toContain('已按 「沈青」→「沈砚」 同步更新第 1 章蓝图的「出场人物」。')
    expect(notice.textContent).not.toContain('「陆九」→「陆沉」')
    expect(notice.textContent).not.toContain('视角人物')
    expect(notice.textContent).not.toContain('新建草稿将直接使用新名')
    expect(notice.textContent).toContain('对应的同名引用未自动改写')
    expect(notice.textContent).not.toContain('未自动改写「出场人物」或「视角人物」')
    const details = notice.querySelector<HTMLDetailsElement>('.cast-rename-details')!
    expect(details).not.toBeNull()
    expect(details.textContent).toContain('同名未自动更新：第 1、3、5、7、9、11 章')

    const povOnlyImpact: CharacterRenameImpact = {
      ...partialImpact,
      syncedCharactersFieldCount: 0,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [],
    }
    await act(async () => {
      useCharacterStore.setState({ renameImpact: { projectSession: session, impact: povOnlyImpact } } as never)
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })
    const povNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(povNotice.dataset.tone).toBe('ok')
    expect(povNotice.querySelector('.pi-notice-title')?.textContent).toBe('已同步 1 章蓝图的视角人物')
    expect(povNotice.textContent).toContain('同步更新第 1 章蓝图的「视角人物」，新建草稿将直接使用新名。')
    expect(povNotice.textContent).not.toContain('出场人物')

    await act(async () => {
      useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
      useCharacterStore.setState({ renameImpact: { projectSession: session, impact: partialImpact } } as never)
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })
    const enNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(enNotice.querySelector('.pi-notice-title')?.textContent).toBe('Updated Characters in 1 blueprint chapter')
    expect(enNotice.textContent).toContain('Updated Characters in Chapter 1 ("沈青" to "沈砚").')
    expect(enNotice.textContent).not.toContain('Point of view')
    expect(enNotice.textContent).not.toContain('New drafts will use the updated name.')
  })

  it('蓝图存在未保存标题编辑时：角色改名保存后蓝图页保留未保存标题并即时更新出场与视角人物', async () => {
    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·未保存')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const saveButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')?.value).toBe('夜访盐港·未保存')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
      expect(host!.querySelector<HTMLSelectElement>('.stage-bp-pov')?.value).toBe('陆沉')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())

    await vi.waitFor(() => {
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        title: '夜访盐港·未保存',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
    })
  })

  it('账本协调后若蓝图页远端刷新失败：阻止保存把旧角色名写回 SQLite 或账本，重新加载后保留全部未保存标题再保存成功', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let failBlueprintRefresh = false
    let upsertCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-get-all' && failBlueprintRefresh) {
        throw new Error('IPC_BLUEPRINT_REFRESH_FAILED')
      }
      if (channel === 'db:blueprint-upsert') upsertCalls += 1
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·未保存')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    let getAllAfterCommit = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-commit') {
        const res = await baseInvoke(channel, ...args)
        failBlueprintRefresh = true
        return res
      }
      if (channel === 'db:blueprint-get-all' && failBlueprintRefresh) {
        getAllAfterCommit += 1
        if (getAllAfterCommit === 1) return baseInvoke(channel, ...args)
        throw new Error('IPC_BLUEPRINT_REFRESH_FAILED')
      }
      if (channel === 'db:blueprint-upsert') upsertCalls += 1
      return baseInvoke(channel, ...args)
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    await vi.waitFor(() => {
      const bpNotice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice')
      expect(bpNotice).not.toBeNull()
      expect(bpNotice!.textContent).toContain('重新加载蓝图')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())

    expect(upsertCalls).toBe(0)
    expect(blueprintRows[0]).toMatchObject({
      chapterNumber: 1,
      title: '夜访盐港',
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    })
    const ledgerAfterBlockedSave = getChapterCardProjectDraft(
      parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID]),
      session.projectPath,
    )
    expect(ledgerAfterBlockedSave?.blueprints[0]).toMatchObject({
      title: '夜访盐港·未保存',
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    })

    expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')?.disabled).toBe(true)
    expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')?.value).toBe('夜访盐港·未保存')
    const ledgerAfterBlockedEdit = getChapterCardProjectDraft(
      parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID]),
      session.projectPath,
    )
    expect(ledgerAfterBlockedEdit?.blueprints[0]).toMatchObject({
      title: '夜访盐港·未保存',
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    })
    await act(async () => saveChapterButton.click())
    expect(upsertCalls).toBe(0)
    expect(blueprintRows[0].characters).toEqual(['沈青', '陆沉'])

    failBlueprintRefresh = false
    const reloadButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice button')]
      .find(btn => btn.textContent === '重新加载蓝图')!
    await act(async () => reloadButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice')).toBeNull()
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')?.value).toBe('夜访盐港·未保存')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
      expect(host!.querySelector<HTMLSelectElement>('.stage-bp-pov')?.value).toBe('陆沉')
    })

    const freshTitleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(freshTitleInput, '夜访盐港·再改标题')
      freshTitleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        title: '夜访盐港·再改标题',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
    })
  })

  it('仅存在于未保存蓝图草稿中的旧角色名：角色改名后蓝图页即时更新为新名，保存时不把旧名写进数据库', async () => {
    blueprintRows = [
      {
        ...blueprintRows[0]!,
        characters: ['沈青'],
        povCharacter: '沈青',
      },
    ]

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('沈青')
    })

    const personInput = host!.querySelector<HTMLInputElement>('.stage-bp-person-input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(personInput, '陆九')
      personInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      personInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())

    await vi.waitFor(() => {
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        characters: ['沈青', '陆沉'],
        povCharacter: '沈青',
      })
    })
  })

  it('改名时蓝图页已挂载但未刷新直接关闭页签：重新打开蓝图并在草稿中合法输入旧名后重载，新草稿旧名不被过期协调闭包改写', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let failBlueprintRefresh = false
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-commit') {
        const res = await baseInvoke(channel, ...args)
        failBlueprintRefresh = true
        return res
      }
      if (channel === 'db:blueprint-get-all' && failBlueprintRefresh) {
        throw new Error('IPC_BLUEPRINT_REFRESH_FAILED')
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    await vi.waitFor(() => {
      const bpNotice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice')
      expect(bpNotice).not.toBeNull()
      expect(bpNotice!.textContent).toContain('重新加载蓝图')
    })

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    expect(getPendingBlueprintRenameRefreshSnapshot()).toBeNull()

    failBlueprintRefresh = false
    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
    })

    const personInput = host!.querySelector<HTMLInputElement>('.stage-bp-person-input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(personInput, '陆九')
      personInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      personInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const getAllCallsBeforeReload = invoke.mock.calls.filter(([channel]) => channel === 'db:blueprint-get-all').length
    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['blueprints'],
        projectPath: session.projectPath,
        projectSession: session,
      })
    })

    await vi.waitFor(() => {
      const getAllCallsAfterReload = invoke.mock.calls.filter(([channel]) => channel === 'db:blueprint-get-all').length
      expect(getAllCallsAfterReload).toBeGreaterThan(getAllCallsBeforeReload)
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
    })
  })

  it('后台 loadDirectoryBlueprints 成功后，挂载的 StageBlueprint 自身刷新失败仍保持拦截与警告条，直到自身重载成功才解除', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let failEditorRefresh = false
    let bgReadPending = false
    let upsertCalls = 0
    let resolveEditorRefresh!: () => void
    let editorRefreshDeferred: Promise<void> | null = null

    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-commit') {
        const res = await baseInvoke(channel, ...args)
        failEditorRefresh = true
        editorRefreshDeferred = new Promise<void>(resolve => {
          resolveEditorRefresh = resolve
        })
        return res
      }
      if (channel === 'db:blueprint-get-all') {
        if (bgReadPending) return baseInvoke(channel, ...args)
        if (failEditorRefresh && editorRefreshDeferred) {
          await editorRefreshDeferred
          throw new Error('IPC_EDITOR_REFRESH_FAILED')
        }
      }
      if (channel === 'db:blueprint-upsert') upsertCalls += 1
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    bgReadPending = true
    await loadDirectoryBlueprints(session.projectPath, session)
    bgReadPending = false

    await act(async () => {
      resolveEditorRefresh()
    })

    await vi.waitFor(() => {
      const bpNotice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice')
      expect(bpNotice).not.toBeNull()
      expect(bpNotice!.textContent).toContain('重新加载蓝图')
    })

    bgReadPending = true
    await loadDirectoryBlueprints(session.projectPath, session)
    bgReadPending = false

    expect(hasPendingBlueprintRenameRefresh(session)).toBe(true)
    expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice')?.textContent).toContain('重新加载蓝图')

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    expect(upsertCalls).toBe(0)

    failEditorRefresh = false
    editorRefreshDeferred = null
    const reloadButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice button')]
      .find(btn => btn.textContent === '重新加载蓝图')!
    await act(async () => reloadButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice')).toBeNull()
      expect(hasPendingBlueprintRenameRefresh(session)).toBe(false)
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
    })

    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
    })
  })

  it('改名前已发出的在途旧加载在改名后返回时，不会误解除改名后的刷新拦截', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let resolveInFlight!: (rows: typeof blueprintRows) => void
    let holdNextGetAll = false
    let upsertCalls = 0
    const preRenameRows = structuredClone(blueprintRows)

    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-get-all' && holdNextGetAll) {
        holdNextGetAll = false
        return new Promise(resolve => {
          resolveInFlight = resolve
        })
      }
      if (channel === 'db:blueprint-upsert') upsertCalls += 1
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    holdNextGetAll = true
    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['blueprints'],
        projectPath: session.projectPath,
        projectSession: session,
      })
    })

    await vi.waitFor(() => {
      expect(typeof resolveInFlight).toBe('function')
    })

    await act(async () => {
      recordBlueprintRenameRefreshRequired(session)
    })
    expect(hasPendingBlueprintRenameRefresh(session)).toBe(true)

    await act(async () => {
      resolveInFlight(preRenameRows)
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
    })

    expect(hasPendingBlueprintRenameRefresh(session)).toBe(true)
    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    expect(upsertCalls).toBe(0)
  })

  it('存在蓝图剧情描述或大纲旧名残余时首段不承诺直接用新名；区分世界观设定与架构；英文单复数与无同步回退句准确', async () => {
    const withRemnants: CharacterRenameImpact = {
      renames: [{ characterId: 'c-lujiu', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [1],
      syncedCharactersFieldCount: 1,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [3],
      remnants: {
        blueprintProseChapters: [1],
        coreFields: ['worldSetting', 'worldbuilding'],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    useCharacterStore.setState({ renameImpact: { projectSession: session, impact: withRemnants } } as never)

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const zhNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(zhNotice.textContent).toContain('写新章前建议一并核对')
    expect(zhNotice.textContent).not.toContain('新建草稿将直接使用新名')
    expect(zhNotice.textContent).toContain('世界观（设定）')
    expect(zhNotice.textContent).toContain('世界观（架构）')

    await act(async () => {
      useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const enNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(enNotice.textContent).toContain('Chapter 3 contains a name shared with another cast member')
    expect(enNotice.textContent).toContain('World (Setup)')
    expect(enNotice.textContent).toContain('World (Architecture)')
    expect(enNotice.textContent).not.toContain('New drafts will use the updated name.')

    const fallbackOnly: CharacterRenameImpact = {
      renames: [{ characterId: 'c-lujiu', previousName: '陆九', newName: '陆沉' }],
      syncedBlueprintChapters: [],
      syncedCharactersFieldCount: 0,
      syncedPovFieldCount: 0,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [],
        coreFields: [],
        characterProfileCount: 1,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    await act(async () => {
      useCharacterStore.setState({ renameImpact: { projectSession: session, impact: fallbackOnly } } as never)
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    expect(host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')?.textContent)
      .toContain('existing content still keeps the previous name')
  })

  it('刷新失败后尝试改字段、删另一章且再次重载失败：全部拦截、账本保留已协调新名、保存拦截与警告条持续生效，直至重载成功采纳', async () => {
    blueprintRows = [
      {
        ...blueprintRows[0]!,
        chapterNumber: 1,
        characters: ['陆九'],
        povCharacter: '陆九',
      },
      {
        ...blueprintRows[0]!,
        chapterNumber: 2,
        title: '北堤听潮',
        characters: ['沈青'],
        povCharacter: '沈青',
      },
    ]

    const baseInvoke = invoke.getMockImplementation()!
    let failBlueprintRefresh = false
    let getAllAfterCommit = 0
    let upsertCalls = 0
    let deleteCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-commit') {
        const res = await baseInvoke(channel, ...args)
        failBlueprintRefresh = true
        return res
      }
      if (channel === 'db:blueprint-get-all' && failBlueprintRefresh) {
        getAllAfterCommit += 1
        if (getAllAfterCommit === 1) return baseInvoke(channel, ...args)
        throw new Error('IPC_BLUEPRINT_REFRESH_FAILED')
      }
      if (channel === 'db:blueprint-upsert') upsertCalls += 1
      if (channel === 'db:blueprint-delete') {
        deleteCalls += 1
        blueprintRows = blueprintRows.filter(row => row.chapterNumber !== args[0])
        return { success: true }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const personInput = host!.querySelector<HTMLInputElement>('.stage-bp-person-input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(personInput, '路人')
      personInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      personInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('路人')
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    await vi.waitFor(() => {
      const bpNotice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice')
      expect(bpNotice).not.toBeNull()
      expect(bpNotice!.textContent).toContain('已暂停编辑与保存')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    expect(titleInput.disabled).toBe(true)
    expect(titleInput.value).toBe('夜访盐港')

    const ch2Button = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp-plan button')]
      .find(btn => btn.textContent?.includes('北堤听潮'))!
    await act(async () => ch2Button.click())
    const ch2More = host!.querySelector<HTMLButtonElement>('button[aria-label="第 2 章更多操作"]')!
    await act(async () => ch2More.click())
    const deleteMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find(item => item.textContent?.includes('删除此章'))!
    expect(deleteMenuItem.disabled).toBe(true)
    await act(async () => deleteMenuItem.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(deleteCalls).toBe(0)

    const retryReloadButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice button')]
      .find(btn => btn.textContent === '重新加载蓝图')!
    await act(async () => retryReloadButton.click())
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
    })

    expect(hasPendingBlueprintRenameRefresh(session)).toBe(true)
    expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice')?.textContent).toContain('重新加载蓝图')
    const ch1Button = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp-plan button')]
      .find(btn => btn.textContent?.includes('夜访盐港'))!
    await act(async () => ch1Button.click())
    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    expect(upsertCalls).toBe(0)

    const ledgerWhileStale = getChapterCardProjectDraft(
      parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID]),
      session.projectPath,
    )
    expect(ledgerWhileStale?.blueprints[0]?.characters).toEqual(['陆沉', '路人'])
    expect(ledgerWhileStale?.savedBlueprints?.[0]?.characters).toEqual(['陆沉'])

    failBlueprintRefresh = false
    await act(async () => retryReloadButton.click())
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice')).toBeNull()
      expect(hasPendingBlueprintRenameRefresh(session)).toBe(false)
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('路人')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
      expect(host!.querySelector<HTMLSelectElement>('.stage-bp-pov')?.value).toBe('陆沉')
    })

    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        characters: ['陆沉', '路人'],
        povCharacter: '陆沉',
      })
    })
  })

  it('刷新失败后尝试改标题再卸载重开：草稿账本未被过期编辑器覆写旧名，重开后完整保留未保存标题与新名', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let failBlueprintRefresh = false
    let getAllAfterCommit = 0
    let upsertCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-commit') {
        const res = await baseInvoke(channel, ...args)
        failBlueprintRefresh = true
        return res
      }
      if (channel === 'db:blueprint-get-all' && failBlueprintRefresh) {
        getAllAfterCommit += 1
        if (getAllAfterCommit === 1) return baseInvoke(channel, ...args)
        throw new Error('IPC_BLUEPRINT_REFRESH_FAILED')
      }
      if (channel === 'db:blueprint-upsert') upsertCalls += 1
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·未保存')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice')?.textContent).toContain('重新加载蓝图')
    })

    expect(titleInput.disabled).toBe(true)
    expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')?.value).toBe('夜访盐港·未保存')

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    const ledgerAfterUnmount = getChapterCardProjectDraft(
      parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID]),
      session.projectPath,
    )
    expect(ledgerAfterUnmount?.blueprints[0]).toMatchObject({
      title: '夜访盐港·未保存',
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    })

    failBlueprintRefresh = false
    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')?.value).toBe('夜访盐港·未保存')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
      expect(host!.querySelector<HTMLSelectElement>('.stage-bp-pov')?.value).toBe('陆沉')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        title: '夜访盐港·未保存',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
    })
  })

  it('蓝图锁定态真实禁用写稿、AI检查、批量创作、卡片编辑、单字段微调与菜单变更项，仅保留重新加载并可重载解锁', async () => {
    blueprintRows = [
      {
        ...blueprintRows[0]!,
        chapterNumber: 1,
        endState: '陆九离开码头。',
        notes: '已有章节要点。',
      },
      {
        ...blueprintRows[0]!,
        chapterNumber: 2,
        title: '北堤暗礁',
        startState: '',
        characters: ['沈青', '陆九'],
        povCharacter: '陆九',
        notes: '第二章要点。',
      },
    ]
    useBlueprintRippleDraftStore.getState().setDraft(session, {
      startChapter: 1,
      endChapter: 1,
      instruction: '调整开篇节奏',
      selectedModel: null,
      targetField: null,
      lockedChapters: [],
      lockedFields: [],
      result: {
        proposals: [{
          chapterNumber: 1,
          baseBlueprintHash: 'h1',
          reason: '收紧开篇',
          before: { purpose: '码头会面' },
          after: { purpose: '雨夜会面' },
        }],
        droppedChapters: 0,
        invalidFieldsDropped: 0,
        downstreamImpactWarning: null,
      },
      checkedFieldsByChapter: { 1: ['purpose'] },
      chapterStatus: { 1: 'pending' },
      appliedFieldsByChapter: {},
      activeChapterNumber: 1,
      activeField: 'purpose',
    })

    const baseInvoke = invoke.getMockImplementation()!
    let failBlueprintRefresh = false
    let getAllAfterCommit = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-commit') {
        const res = await baseInvoke(channel, ...args)
        failBlueprintRefresh = true
        return res
      }
      if (channel === 'db:blueprint-get-all' && failBlueprintRefresh) {
        getAllAfterCommit += 1
        if (getAllAfterCommit === 1) return baseInvoke(channel, ...args)
        throw new Error('IPC_BLUEPRINT_REFRESH_FAILED')
      }
      if (channel === 'db:draft-authority-sequence') {
        return {
          status: 'ready',
          nextChapterNumber: 1,
          gaps: [{ from: 3, to: 3, cause: 'deleted' }],
          duplicateChapterNumbers: [],
          finalizedChapterNumbers: [],
        }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageCharacters projectKey={session.projectPath} />
          </div>
          <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <StageBlueprint projectKey={session.projectPath} />
          </div>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')?.textContent).toContain('重新加载蓝图')
    })

    const bpButtons = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp button')]
    const findBpBtn = (label: string) => bpButtons.find(btn => btn.textContent?.includes(label))!
    expect(findBpBtn('写第 1 章').disabled).toBe(true)
    expect(host!.querySelector<HTMLButtonElement>('.stage-bp button[aria-label="本次写作选项"]')!.disabled).toBe(true)
    expect(findBpBtn('AI 检查').disabled).toBe(true)
    expect(findBpBtn('AI 生成蓝图').disabled).toBe(true)
    expect(findBpBtn('批量创作…').disabled).toBe(true)
    expect(findBpBtn('继续查看提案').disabled).toBe(true)
    expect(findBpBtn('补上第 3 章蓝图').disabled).toBe(true)
    expect(findBpBtn('按指令微调本章…').disabled).toBe(true)
    expect(findBpBtn('保存此章').disabled).toBe(true)
    expect(host!.querySelector<HTMLButtonElement>('.stage-bp button[aria-label="编辑章节要点"]')!.disabled).toBe(true)

    expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(true)
    expect(host!.querySelector<HTMLSelectElement>('.stage-bp-role select')!.disabled).toBe(true)
    expect(host!.querySelector<HTMLInputElement>('.stage-bp-person-input')!.disabled).toBe(true)
    expect([...host!.querySelectorAll<HTMLButtonElement>('.stage-bp-person button')].every(btn => btn.disabled)).toBe(true)
    expect([...host!.querySelectorAll<HTMLTextAreaElement>('.stage-bp-card textarea')].every(area => area.disabled)).toBe(true)
    expect(host!.querySelector<HTMLSelectElement>('.stage-bp-pov')!.disabled).toBe(true)
    const patchTriggers = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp-card .stage-field-patch-trigger')]
    expect(patchTriggers.length).toBeGreaterThan(0)
    expect(patchTriggers.every(btn => btn.disabled)).toBe(true)

    const ch2Button = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp-plan button')]
      .find(btn => btn.textContent?.includes('北堤暗礁'))!
    await act(async () => ch2Button.click())
    const carryButton = host!.querySelector<HTMLButtonElement>('.stage-bp-carry')!
    expect(carryButton.disabled).toBe(true)

    const moreMenuTrigger = host!.querySelector<HTMLButtonElement>('button[aria-label="更多蓝图操作"]')!
    await act(async () => moreMenuTrigger.click())
    const menuItems = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    const menuItem = (label: string) => menuItems.find(item => item.textContent?.includes(label))!
    expect(menuItem('新建章节').disabled).toBe(true)
    expect(menuItem('按指令微调多章…').disabled).toBe(true)
    expect(menuItem('保存全部').disabled).toBe(true)
    expect(menuItem('清空全部蓝图…').disabled).toBe(true)
    expect(menuItem('重新加载蓝图').disabled).toBe(false)
    await act(async () => moreMenuTrigger.click())

    failBlueprintRefresh = false
    const reloadButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '重新加载蓝图')!
    expect(reloadButton.disabled).toBe(false)
    await act(async () => reloadButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-person-input')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLButtonElement>('.stage-bp-carry')!.disabled).toBe(false)
    })
    const unlockedButtons = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp button')]
    expect(unlockedButtons.find(btn => btn.textContent?.includes('写第 1 章'))!.disabled).toBe(false)
    expect(unlockedButtons.find(btn => btn.textContent?.includes('AI 检查'))!.disabled).toBe(false)
    expect(unlockedButtons.find(btn => btn.textContent?.includes('批量创作…'))!.disabled).toBe(false)
    expect(unlockedButtons.find(btn => btn.textContent?.includes('保存此章'))!.disabled).toBe(false)
  })

  it('重载在途期间发生第二次改名使 revision 递增时，自动补刷最新 revision 并收敛解锁不卡死', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let resolveFirstReload!: (rows: typeof blueprintRows) => void
    let holdFirstReload = false
    let getAllCount = 0

    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-get-all') {
        getAllCount += 1
        if (holdFirstReload) {
          holdFirstReload = false
          return new Promise(resolve => {
            resolveFirstReload = resolve
          })
        }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const rowsAfterRename1 = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆渊'], povCharacter: '陆渊' }]

    holdFirstReload = true
    await act(async () => {
      recordBlueprintRenameRefreshRequired(session)
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['blueprints'],
        projectPath: session.projectPath,
        projectSession: session,
      })
    })
    await vi.waitFor(() => {
      expect(typeof resolveFirstReload).toBe('function')
    })

    const callsBeforeSecondRename = getAllCount
    await act(async () => {
      recordBlueprintRenameRefreshRequired(session)
    })
    await act(async () => {
      resolveFirstReload(rowsAfterRename1)
    })

    await vi.waitFor(() => {
      expect(getAllCount).toBeGreaterThan(callsBeforeSecondRename)
      expect(hasPendingBlueprintRenameRefresh(session)).toBe(false)
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆渊')
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
    })
  })

  it('改名后继续做不含改名的普通保存时，角色页改名影响 Notice 保持可见，且仅剩档案或连续性残余时首段不承诺直接用新名', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let commitSeq = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-commit') {
        commitSeq += 1
        const res = await baseInvoke(channel, ...args) as { success: true; receipt: CharacterRosterCommitReceipt }
        if (commitSeq === 2) {
          return { success: true, receipt: { ...res.receipt, revision: 3, renameImpact: undefined } }
        }
        return {
          success: true,
          receipt: {
            ...res.receipt,
            renameImpact: {
              ...res.receipt.renameImpact!,
              remnants: {
                blueprintProseChapters: [],
                coreFields: [],
                characterProfileCount: 1,
                finalizedChapters: [],
                draftChapters: [],
                continuityChapters: [1],
              },
            },
          },
        }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveButton.click())

    await vi.waitFor(() => {
      const notice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('写新章前建议一并核对')
      expect(notice!.textContent).not.toContain('新建草稿将直接使用新名')
      expect(notice!.textContent).toContain('角色档案文本（1 位）')
      expect(notice!.textContent).toContain('章节要点与连续性记录（第 1 章）')
    })

    const notesArea = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent?.includes('备注'))!
      .querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notesArea, '补充人物备注')
      notesArea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => saveButton.click())

    await vi.waitFor(() => {
      expect(commitSeq).toBe(2)
    })
    const persistedNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')
    expect(persistedNotice).not.toBeNull()
    expect(persistedNotice!.textContent).toContain('角色档案文本（1 位）')
  })

  it('0 章蓝图自动同步且仅残留在金手指或同名跳过时：中英日三语首段均清晰展示改名对照与金手指字段标签', async () => {
    const zeroSyncedImpact: CharacterRenameImpact = {
      renames: [
        { characterId: 'c-lujiu', previousName: '陆九', newName: '陆沉' },
        { characterId: 'c-shenqing', previousName: '沈青', newName: '沈砚' },
      ],
      approvedBlueprintReplacements: { 陆九: '陆沉' },
      syncedBlueprintChapters: [],
      syncedCharactersFieldCount: 0,
      syncedPovFieldCount: 0,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [],
        coreFields: ['goldenFinger'],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    useCharacterStore.setState({ renameImpact: { projectSession: session, impact: zeroSyncedImpact } } as never)

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const zhNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(zhNotice).not.toBeNull()
    expect(zhNotice.dataset.tone).toBe('info')
    expect(zhNotice.textContent).toContain('本次改名：「陆九」→「陆沉」、「沈青」→「沈砚」。')
    expect(zhNotice.textContent).toContain('设定与架构（金手指）')

    await act(async () => {
      useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })
    const enNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(enNotice.textContent).toContain('Renamed: "陆九" to "陆沉", "沈青" to "沈砚".')
    expect(enNotice.textContent).toContain('Setup and architecture (Core hook)')

    await act(async () => {
      useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })
    const jaNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(jaNotice.textContent).toContain('今回の変更：「陆九」→「陆沉」、「沈青」→「沈砚」。')
    expect(jaNotice.textContent).toContain('設定・構成（特殊能力）')

    const ambiguousZeroSync: CharacterRenameImpact = {
      ...zeroSyncedImpact,
      approvedBlueprintReplacements: {},
      skippedAmbiguousBlueprintChapters: [1],
      remnants: {
        blueprintProseChapters: [],
        coreFields: [],
        characterProfileCount: 0,
        finalizedChapters: [],
        draftChapters: [],
        continuityChapters: [],
      },
    }
    await act(async () => {
      useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
      useCharacterStore.setState({ renameImpact: { projectSession: session, impact: ambiguousZeroSync } } as never)
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })
    const warnNotice = host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')!
    expect(warnNotice.dataset.tone).toBe('warn')
    expect(warnNotice.textContent).toContain('本次改名：「陆九」→「陆沉」、「沈青」→「沈砚」。')
    expect(warnNotice.textContent).toContain('第 1 章蓝图存在同名角色')
  })

  it('蓝图编辑后切走卸载再在角色页改名并触发退出保存：拦截残留退出保存不把旧名写回数据库，重开蓝图页加载后退出保存成功写入新名', async () => {
    const baseInvoke = invoke.getMockImplementation()!
    let upsertManyCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-upsert-many') {
        upsertManyCalls += 1
        blueprintRows = structuredClone(args[0] as typeof blueprintRows)
        return { success: true }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·未保存标题')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    const nameInput = [...host!.querySelectorAll<HTMLElement>('.cast-field')]
      .find(field => field.querySelector('label')?.textContent === '姓名')!
      .querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '陆沉')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveCharacterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存角色'))!
    await act(async () => saveCharacterButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLElement>('.cast-profile-body .pi-notice')).not.toBeNull()
    })

    await expect(saveDirtyEditorChangesForExit(session.projectPath)).rejects.toMatchObject({
      code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED',
    })
    expect(upsertManyCalls).toBe(0)
    expect(blueprintRows[0]).toMatchObject({
      chapterNumber: 1,
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })
    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')?.value).toBe('夜访盐港·未保存标题')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
    })

    await expect(saveDirtyEditorChangesForExit(session.projectPath)).resolves.toBeUndefined()
    expect(upsertManyCalls).toBe(1)
    expect(blueprintRows[0]).toMatchObject({
      chapterNumber: 1,
      title: '夜访盐港·未保存标题',
      characters: ['沈青', '陆沉'],
      povCharacter: '陆沉',
    })
  })

  it('蓝图卸载期间延迟协调器连续抛错耗尽自动重试后：仍阻断脏草稿覆盖磁盘新名，重挂载锁定并提示，放弃未保存草稿确认后安全载入新名解锁', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const baseInvoke = invoke.getMockImplementation()!
    let upsertCalls = 0
    let upsertManyCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-upsert') {
        upsertCalls += 1
        return { success: true }
      }
      if (channel === 'db:blueprint-upsert-many') {
        upsertManyCalls += 1
        blueprintRows = structuredClone(args[0] as typeof blueprintRows)
        return { success: true }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·脏草稿')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    warnSpy.mockClear()
    let attempts = 0
    recordBlueprintRenameRefreshRequired(session, () => {
      attempts += 1
      throw new Error('CORRUPT_LEDGER_STATE')
    }, { keepWhenUnmounted: true })

    await loadDirectoryBlueprints(session.projectPath, session)
    await loadDirectoryBlueprints(session.projectPath, session)
    expect(attempts).toBe(2)
    expect(warnSpy.mock.calls.filter(([msg]) => String(msg).includes('blueprint rename ledger reconciliation failed'))).toHaveLength(2)
    expect(isBlueprintRenameSaveBlocked(session)).toBe(true)

    await expect(saveDirtyEditorChangesForExit(session.projectPath)).rejects.toMatchObject({
      code: 'BLUEPRINT_RENAME_REFRESH_REQUIRED',
    })
    expect(upsertManyCalls).toBe(0)
    expect(blueprintRows[0]).toMatchObject({ characters: ['沈青', '陆沉'], povCharacter: '陆沉' })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })

    await vi.waitFor(() => {
      const notice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('放弃未保存草稿…')
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(true)
    })
    expect(attempts).toBe(2)

    const reloadButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '重新加载蓝图')!
    await act(async () => reloadButton.click())
    await vi.waitFor(() => {
      expect(attempts).toBe(3)
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
    })
    expect(isBlueprintRenameSaveBlocked(session)).toBe(true)

    const discardButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '放弃未保存草稿…')!
    await act(async () => discardButton.click())

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('放弃未保存的蓝图草稿？')
    })
    const confirmDiscardButton = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find(btn => btn.textContent === '放弃未保存草稿')!
    await act(async () => confirmDiscardButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(session)).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.value).toBe('夜访盐港')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
    })
  })

  it('无未保存蓝图草稿时协调器耗尽自动重试：提示直接载入最新蓝图而非危险放弃确认，点击载入最新蓝图后安全解锁', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const baseInvoke = invoke.getMockImplementation()!
    let upsertCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-upsert') {
        upsertCalls += 1
        return { success: true }
      }
      return baseInvoke(channel, ...args)
    })

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    let attempts = 0
    recordBlueprintRenameRefreshRequired(session, () => {
      attempts += 1
      throw new Error('BROKEN_RECONCILER')
    }, { keepWhenUnmounted: true })

    await loadDirectoryBlueprints(session.projectPath, session)
    await loadDirectoryBlueprints(session.projectPath, session)
    expect(attempts).toBe(2)
    expect(isBlueprintRenameSaveBlocked(session)).toBe(true)

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })

    await vi.waitFor(() => {
      const notice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('载入最新蓝图')
      expect(notice!.textContent).not.toContain('放弃未保存草稿…')
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(true)
    })
    expect(attempts).toBe(2)

    const loadLatestButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '载入最新蓝图')!
    await act(async () => loadLatestButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(session)).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
    })
  })

  it('协调器耗尽自动重试后故障解除：点击重新加载蓝图执行显式重试并成功协调，保留未保存标题并更新新名后解锁保存', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const baseInvoke = invoke.getMockImplementation()!
    let upsertCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-upsert') {
        upsertCalls += 1
        blueprintRows = [structuredClone(args[0] as typeof blueprintRows[number])]
        return { success: true }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·保留未保存标题')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(async () => {
      root!.render(<StageCharacters projectKey={session.projectPath} />)
    })

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    let shouldFail = true
    let attempts = 0
    recordBlueprintRenameRefreshRequired(session, (remoteBlueprints) => {
      attempts += 1
      if (shouldFail) throw new Error('TRANSIENT_LEDGER_ERROR')
      const store = useEditorStore.getState()
      const ledger = parseChapterCardDraftLedger(store.draftLedgers[CHAPTER_CARD_TAB_ID])
      const draft = getChapterCardProjectDraft(ledger, session.projectPath)
      if (!draft) return
      const remoteByChapter = new Map(remoteBlueprints.map(item => [item.chapterNumber, item]))
      const nextBlueprints = draft.blueprints.map(item => {
        const remote = remoteByChapter.get(item.chapterNumber)
        return remote ? { ...item, characters: [...remote.characters], povCharacter: remote.povCharacter } : item
      })
      persistChapterCardDraftLedger(
        store,
        updateChapterCardProjectDraft(ledger, draft.projectKey, nextBlueprints, new Set(draft.dirtyChapterNumbers), remoteByChapter),
      )
    }, { keepWhenUnmounted: true })

    await loadDirectoryBlueprints(session.projectPath, session)
    await loadDirectoryBlueprints(session.projectPath, session)
    expect(attempts).toBe(2)
    expect(isBlueprintRenameSaveBlocked(session)).toBe(true)

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })

    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')?.textContent).toContain('重新加载蓝图')
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(true)
    })
    expect(attempts).toBe(2)

    shouldFail = false
    const reloadButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '重新加载蓝图')!
    await act(async () => reloadButton.click())

    await vi.waitFor(() => {
      expect(attempts).toBe(3)
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(session)).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.value).toBe('夜访盐港·保留未保存标题')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        title: '夜访盐港·保留未保存标题',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
    })
  })

  it('编辑器重载遇协调失败且在等待可写章节期间后台重试成功：绝不凭旧名脏草稿提前解锁，自动重载采纳新名并保留未保存标题', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const baseInvoke = invoke.getMockImplementation()!
    let holdNextAuthority = false
    let resolveAuthority!: () => void
    let authorityHeld = false
    let upsertCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:draft-authority-sequence' && holdNextAuthority) {
        holdNextAuthority = false
        authorityHeld = true
        await new Promise<void>(resolve => {
          resolveAuthority = resolve
        })
      }
      if (channel === 'db:blueprint-upsert') {
        upsertCalls += 1
        blueprintRows = [structuredClone(args[0] as typeof blueprintRows[number])]
        return { success: true }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·竞态保标题')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    let attempts = 0
    recordBlueprintRenameRefreshRequired(session, (remoteBlueprints) => {
      attempts += 1
      if (attempts === 1) throw new Error('TRANSIENT_RECONCILE_ERROR')
      const store = useEditorStore.getState()
      const ledger = parseChapterCardDraftLedger(store.draftLedgers[CHAPTER_CARD_TAB_ID])
      const draft = getChapterCardProjectDraft(ledger, session.projectPath)
      if (!draft) return
      const remoteByChapter = new Map(remoteBlueprints.map(item => [item.chapterNumber, item]))
      const nextBlueprints = draft.blueprints.map(item => {
        const remote = remoteByChapter.get(item.chapterNumber)
        return remote ? { ...item, characters: [...remote.characters], povCharacter: remote.povCharacter } : item
      })
      persistChapterCardDraftLedger(
        store,
        updateChapterCardProjectDraft(ledger, draft.projectKey, nextBlueprints, new Set(draft.dirtyChapterNumbers), remoteByChapter),
      )
    }, { keepWhenUnmounted: true })

    holdNextAuthority = true
    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['blueprints'],
        projectPath: session.projectPath,
        projectSession: session,
      })
    })
    await vi.waitFor(() => {
      expect(authorityHeld).toBe(true)
      expect(attempts).toBe(1)
    })
    expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')

    await act(async () => {
      await loadDirectoryBlueprints(session.projectPath, session)
    })
    expect(attempts).toBe(2)

    await act(async () => {
      resolveAuthority()
    })

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(session)).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.value).toBe('夜访盐港·竞态保标题')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
      expect(host!.querySelector<HTMLSelectElement>('.stage-bp-pov')!.value).toBe('陆沉')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        title: '夜访盐港·竞态保标题',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
    })
  })

  it('编辑器首次重载遇协调失败落锁后，后台目录加载重试成功时自动重载采纳最新协调数据并平滑解锁，绝不无提示锁死', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const baseInvoke = invoke.getMockImplementation()!
    let upsertCalls = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-upsert') {
        upsertCalls += 1
        blueprintRows = [structuredClone(args[0] as typeof blueprintRows[number])]
        return { success: true }
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·后台平滑解锁')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    let attempts = 0
    recordBlueprintRenameRefreshRequired(session, (remoteBlueprints) => {
      attempts += 1
      if (attempts === 1) throw new Error('TRANSIENT_RECONCILE_ERROR')
      const store = useEditorStore.getState()
      const ledger = parseChapterCardDraftLedger(store.draftLedgers[CHAPTER_CARD_TAB_ID])
      const draft = getChapterCardProjectDraft(ledger, session.projectPath)
      if (!draft) return
      const remoteByChapter = new Map(remoteBlueprints.map(item => [item.chapterNumber, item]))
      const nextBlueprints = draft.blueprints.map(item => {
        const remote = remoteByChapter.get(item.chapterNumber)
        return remote ? { ...item, characters: [...remote.characters], povCharacter: remote.povCharacter } : item
      })
      persistChapterCardDraftLedger(
        store,
        updateChapterCardProjectDraft(ledger, draft.projectKey, nextBlueprints, new Set(draft.dirtyChapterNumbers), remoteByChapter),
      )
    }, { keepWhenUnmounted: true })

    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['blueprints'],
        projectPath: session.projectPath,
        projectSession: session,
      })
    })
    await vi.waitFor(() => {
      expect(attempts).toBe(1)
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
      expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')?.textContent).toContain('重新加载蓝图')
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(true)
    })

    await act(async () => {
      await loadDirectoryBlueprints(session.projectPath, session)
    })
    expect(attempts).toBe(2)

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(session)).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.value).toBe('夜访盐港·后台平滑解锁')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
      expect(host!.querySelector<HTMLSelectElement>('.stage-bp-pov')!.value).toBe('陆沉')
    })

    const saveChapterButton = [...host!.querySelectorAll('button')].find(btn => btn.textContent === '保存此章')!
    await act(async () => saveChapterButton.click())
    await vi.waitFor(() => {
      expect(upsertCalls).toBe(1)
      expect(blueprintRows[0]).toMatchObject({
        chapterNumber: 1,
        title: '夜访盐港·后台平滑解锁',
        characters: ['沈青', '陆沉'],
        povCharacter: '陆沉',
      })
    })
  })

  it('后台目录重试成功触发自动重载若再次遇远端读取失败：不死循环，始终保持清晰恢复提示并可手动点击重新加载解锁', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const baseInvoke = invoke.getMockImplementation()!
    let allowNextBgRead = false
    let failEditorAutoReload = false
    let editorAutoReloadFailures = 0
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:blueprint-get-all' && failEditorAutoReload) {
        if (allowNextBgRead) {
          allowNextBgRead = false
          return baseInvoke(channel, ...args)
        }
        editorAutoReloadFailures += 1
        throw new Error('IPC_AUTO_RELOAD_FAILED')
      }
      return baseInvoke(channel, ...args)
    })

    await act(async () => {
      root!.render(<StageBlueprint projectKey={session.projectPath} />)
    })
    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆九')
    })

    const titleInput = host!.querySelector<HTMLInputElement>('.stage-bp-title')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '夜访盐港·降级提示保底')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    let attempts = 0
    recordBlueprintRenameRefreshRequired(session, (remoteBlueprints) => {
      attempts += 1
      if (attempts === 1) throw new Error('TRANSIENT_RECONCILE_ERROR')
      const store = useEditorStore.getState()
      const ledger = parseChapterCardDraftLedger(store.draftLedgers[CHAPTER_CARD_TAB_ID])
      const draft = getChapterCardProjectDraft(ledger, session.projectPath)
      if (!draft) return
      const remoteByChapter = new Map(remoteBlueprints.map(item => [item.chapterNumber, item]))
      const nextBlueprints = draft.blueprints.map(item => {
        const remote = remoteByChapter.get(item.chapterNumber)
        return remote ? { ...item, characters: [...remote.characters], povCharacter: remote.povCharacter } : item
      })
      persistChapterCardDraftLedger(
        store,
        updateChapterCardProjectDraft(ledger, draft.projectKey, nextBlueprints, new Set(draft.dirtyChapterNumbers), remoteByChapter),
      )
    }, { keepWhenUnmounted: true })

    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['blueprints'],
        projectPath: session.projectPath,
        projectSession: session,
      })
    })
    await vi.waitFor(() => {
      expect(attempts).toBe(1)
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
      expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')?.textContent).toContain('重新加载蓝图')
    })

    failEditorAutoReload = true
    allowNextBgRead = true
    await act(async () => {
      await loadDirectoryBlueprints(session.projectPath, session)
    })
    expect(attempts).toBe(2)

    await vi.waitFor(() => {
      expect(editorAutoReloadFailures).toBe(1)
      expect(host!.querySelector('.stage-bp')?.getAttribute('aria-busy')).toBe('false')
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(true)
      expect(isBlueprintRenameSaveBlocked(session)).toBe(true)
      expect(host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')?.textContent).toContain('重新加载蓝图')
    })
    expect(editorAutoReloadFailures).toBe(1)

    failEditorAutoReload = false
    const reloadButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '重新加载蓝图')!
    await act(async () => reloadButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(session)).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.value).toBe('夜访盐港·降级提示保底')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
    })
  })

  it('区分大小写路径的两部作品同在蓝图草稿账本中：在 /books/Novel 确认放弃未保存草稿仅清理自身，保留 /books/novel 草稿且不误报脏草稿', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const upperSession = { projectId: 'book-upper', projectPath: '/books/Novel', leaseId: 'lease-upper' }
    const lowerProjectKey = '/books/novel'
    useProjectStore.setState({
      currentProject: {
        id: upperSession.projectId,
        path: upperSession.projectPath,
        sessionLease: upperSession.leaseId,
        name: 'Novel',
        novelConfig: {},
      } as unknown as ProjectData,
    })
    setActiveProjectSessionContext(upperSession)

    const upperDraftBlueprint = { ...blueprintRows[0]!, title: 'Novel·未保存草稿' }
    const lowerDraftBlueprint = { ...blueprintRows[0]!, title: 'novel·另一部作品未保存草稿', characters: ['沈青'], povCharacter: '沈青' }
    const store = useEditorStore.getState()
    const ledgerWithUpper = updateChapterCardProjectDraft(
      parseChapterCardDraftLedger(undefined),
      upperSession.projectPath,
      [upperDraftBlueprint],
      new Set([1]),
      new Map([[1, structuredClone(blueprintRows[0]!)]]),
    )
    const seededLedger = updateChapterCardProjectDraft(
      ledgerWithUpper,
      lowerProjectKey,
      [lowerDraftBlueprint],
      new Set([1]),
      new Map([[1, structuredClone(lowerDraftBlueprint)]]),
    )
    persistChapterCardDraftLedger(store, seededLedger)

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆沉'], povCharacter: '陆沉' }]
    let attempts = 0
    recordBlueprintRenameRefreshRequired(upperSession, () => {
      attempts += 1
      throw new Error('CORRUPT_LEDGER_STATE')
    }, { keepWhenUnmounted: true })

    await loadDirectoryBlueprints(upperSession.projectPath, upperSession)
    await loadDirectoryBlueprints(upperSession.projectPath, upperSession)
    expect(attempts).toBe(2)
    expect(isBlueprintRenameSaveBlocked(upperSession)).toBe(true)

    await act(async () => {
      root!.render(<StageBlueprint projectKey={upperSession.projectPath} />)
    })

    await vi.waitFor(() => {
      const notice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('放弃未保存草稿…')
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(true)
    })

    const discardButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '放弃未保存草稿…')!
    await act(async () => discardButton.click())

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('放弃未保存的蓝图草稿？')
    })
    const confirmDiscardButton = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find(btn => btn.textContent === '放弃未保存草稿')!
    await act(async () => confirmDiscardButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(upperSession)).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.disabled).toBe(false)
      expect(host!.querySelector<HTMLInputElement>('.stage-bp-title')!.value).toBe('夜访盐港')
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆沉')
      expect(host!.querySelector('.stage-bp-people')?.textContent).not.toContain('陆九')
    })

    const ledgerAfterDiscard = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
    expect(getChapterCardProjectDraft(ledgerAfterDiscard, upperSession.projectPath)).toBeUndefined()
    const lowerDraftAfterDiscard = getChapterCardProjectDraft(ledgerAfterDiscard, lowerProjectKey)
    expect(lowerDraftAfterDiscard).toBeDefined()
    expect(lowerDraftAfterDiscard!.dirtyChapterNumbers).toEqual([1])
    expect(lowerDraftAfterDiscard!.blueprints[0]).toMatchObject({
      chapterNumber: 1,
      title: 'novel·另一部作品未保存草稿',
      characters: ['沈青'],
      povCharacter: '沈青',
    })

    await act(async () => {
      root!.render(<StageCharacters projectKey={upperSession.projectPath} />)
    })

    blueprintRows = [{ ...blueprintRows[0]!, characters: ['沈青', '陆渊'], povCharacter: '陆渊' }]
    let secondAttempts = 0
    recordBlueprintRenameRefreshRequired(upperSession, () => {
      secondAttempts += 1
      throw new Error('CORRUPT_LEDGER_STATE_SECOND')
    }, { keepWhenUnmounted: true })

    await loadDirectoryBlueprints(upperSession.projectPath, upperSession)
    await loadDirectoryBlueprints(upperSession.projectPath, upperSession)
    expect(secondAttempts).toBe(2)

    await act(async () => {
      root!.render(<StageBlueprint projectKey={upperSession.projectPath} />)
    })

    await vi.waitFor(() => {
      const notice = host!.querySelector<HTMLElement>('.stage-bp .pi-notice[data-tone="warn"]')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('载入最新蓝图')
      expect(notice!.textContent).not.toContain('放弃未保存草稿…')
    })

    const loadLatestButton = [...host!.querySelectorAll<HTMLButtonElement>('.stage-bp .pi-notice[data-tone="warn"] button')]
      .find(btn => btn.textContent === '载入最新蓝图')!
    await act(async () => loadLatestButton.click())

    await vi.waitFor(() => {
      expect(host!.querySelector('.stage-bp .pi-notice[data-tone="warn"]')).toBeNull()
      expect(isBlueprintRenameSaveBlocked(upperSession)).toBe(false)
      expect(host!.querySelector('.stage-bp-people')?.textContent).toContain('陆渊')
    })

    const ledgerAfterLoadLatest = parseChapterCardDraftLedger(useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID])
    expect(getChapterCardProjectDraft(ledgerAfterLoadLatest, lowerProjectKey)?.blueprints[0]?.title).toBe('novel·另一部作品未保存草稿')
  })
})
