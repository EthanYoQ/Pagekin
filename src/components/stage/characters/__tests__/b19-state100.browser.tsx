import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { userEvent } from 'vitest/browser'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import '../../../../index.css'
import '../../../../styles/paper-ink/index.css'
import '../../stage.css'
import type { ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { EMPTY_CARD, useCharacterStore, type CharacterCard } from '../../../../stores/character-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import StageCharacters from '../StageCharacters'
import { resizeViewport } from '../../../ui/__tests__/viewport'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: '别名与策略测试', projectPath: 'C:/novels/state100', leaseId: 'lease-1' }

const linzhou: CharacterCard = {
  ...EMPTY_CARD,
  characterId: 'c-linzhou',
  name: '林舟',
  aliases: ['阿舟'],
  contextInclusion: 'on_mention',
  role: 'protagonist',
}
const suwan: CharacterCard = {
  ...EMPTY_CARD,
  characterId: 'c-suwan',
  name: '苏晚',
  aliases: ['晚娘', '青衣客'],
  contextInclusion: 'always',
  role: 'supporting',
}

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}

const restores = [
  useProjectStore,
  useWorkflowStore,
  useStageStore,
  useLocaleStore,
  useEditorStore,
  useCharacterStore,
  useLLMStore,
].map(store => snapshot(store as StoreApi<unknown>))

let root: Root | undefined
let host: HTMLDivElement | undefined

async function render() {
  await act(async () => root!.render(<StageCharacters projectKey={session.projectPath} />))
}

beforeEach(async () => {
  await resizeViewport(1280, 960)
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'db:character-continuity-timeline') {
      return { nodes: [], chapterRange: { next: 1, last: 1 }, relations: [], unfinalizedChapters: [], stateUpdatedChapter: 0 }
    }
    if (channel === 'finalized-character:list-relation-candidates') return []
    if (channel === 'character-proposal:list-pending-finalized') return []
    if (channel === 'character-proposal:list-pending-finalized-groups') return []
    if (channel === 'finalized-character:list-state-candidates') return []
    if (channel === 'character-avatar:read-batch') return { success: true, avatars: [] }
    if (channel === 'db:project-core-get') return null
    throw new Error(`未配置调用：${channel}`)
  })
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
  useProjectStore.setState({
    currentProject: {
      id: session.projectId,
      path: session.projectPath,
      sessionLease: session.leaseId,
      name: '百章测试',
      novelConfig: {},
    } as unknown as ProjectData,
  })
  setActiveProjectSessionContext(session)
  useWorkflowStore.setState({ activeRuns: [], history: [], waitingRuns: {}, globalLogs: [] })
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  useCharacterStore.setState({
    characters: [structuredClone(linzhou), structuredClone(suwan)],
    dataProjectKey: session.projectPath,
    dataProjectSession: session,
    loadingProjectKey: null,
    lastError: null,
    identityBusy: false,
    saving: false,
    selectedId: linzhou.characterId,
    rosterRevision: 1,
    saveAll: vi.fn(async () => undefined),
    deleteCharacter: vi.fn(async () => true),
    load: vi.fn(async () => undefined),
  } as never)
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 1200px; height: 900px; display: flex'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
  vi.restoreAllMocks()
})

describe('B07 别名标签编辑器与搜索 + E01 出场带入策略', () => {
  it('支持回车添加别名、拦截与主名/已有别名重复、移除别名，并按别名检索名册', async () => {
    await render()

    const aliasInput = host!.querySelector<HTMLInputElement>('input[placeholder="输入别名后按回车添加"]')!
    expect(aliasInput).toBeTruthy()

    await userEvent.fill(aliasInput, '林舟')
    await userEvent.keyboard('{Enter}')
    expect(host!.querySelector('.cast-alias-error')?.textContent).toBe('别名不能与主名相同')

    await userEvent.fill(aliasInput, '阿舟')
    await userEvent.keyboard('{Enter}')
    expect(host!.querySelector('.cast-alias-error')?.textContent).toBe('该别名已存在')

    await userEvent.fill(aliasInput, '青霜剑客')
    await userEvent.keyboard('{Enter}')
    expect(host!.querySelector('.cast-alias-error')).toBeNull()
    expect(useCharacterStore.getState().characters[0]?.aliases).toEqual(['阿舟', '青霜剑客'])

    const removeBtn = host!.querySelector<HTMLButtonElement>('button[aria-label="移除别名「阿舟」"]')!
    await act(async () => removeBtn.click())
    expect(useCharacterStore.getState().characters[0]?.aliases).toEqual(['青霜剑客'])

    const searchInput = host!.querySelector<HTMLInputElement>('input[aria-label="搜索角色"]')!
    await userEvent.fill(searchInput, '青衣客')
    const rows = [...host!.querySelectorAll('.cast-row-name')].map(el => el.textContent)
    expect(rows).toEqual(['苏晚'])
  })

  it('三段式出场带入策略切换更新角色 contextInclusion、显示对应说明并响应忙态禁用与大小写主名校验', async () => {
    await render()

    const group = host!.querySelector('[role="group"][aria-label="出场带入策略"]')!
    expect(group).toBeTruthy()
    const field = group.closest('.cast-field')!
    const hint = () => field.querySelector('.cast-field-hint')?.textContent ?? ''
    const alwaysBtn = [...group.querySelectorAll('button')].find(btn => btn.textContent === '每章常驻')!
    const neverBtn = [...group.querySelectorAll('button')].find(btn => btn.textContent === '不带入上下文')!

    expect(hint()).toContain('蓝图点名或提及主名/别名时带入')

    await act(async () => alwaysBtn.click())
    expect(useCharacterStore.getState().characters[0]?.contextInclusion).toBe('always')
    expect(hint()).toContain('每章写稿都会带入')

    await act(async () => neverBtn.click())
    expect(useCharacterStore.getState().characters[0]?.contextInclusion).toBe('never')
    expect(hint()).toContain('即使蓝图点名也不会带入')

    await act(async () => {
      useCharacterStore.setState({ identityBusy: true })
    })
    expect([...group.querySelectorAll('button')].every(btn => btn.disabled)).toBe(true)

    await act(async () => {
      useCharacterStore.setState({
        identityBusy: false,
        characters: [{ ...structuredClone(linzhou), name: 'Alice', aliases: [] }, structuredClone(suwan)],
      })
    })
    const aliasInput = host!.querySelector<HTMLInputElement>('input[placeholder="输入别名后按回车添加"]')!
    await userEvent.fill(aliasInput, 'ALICE')
    await userEvent.keyboard('{Enter}')
    expect(host!.querySelector('.cast-alias-error')?.textContent).toBe('别名不能与主名相同')
  })
})
