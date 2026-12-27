import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { ProjectData } from '../../../../shared/ipc-channels'
import type { CharacterRosterEntry } from '../../../../shared/character-roster'
import type { StorySecret } from '../../../../shared/story-secrets'
import { globalEventBus } from '../../../../shared/event-bus'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { EMPTY_CARD } from '../../../../stores/character-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import StorySecretsSection from '../StorySecretsSection'
import { clearRetainedStorySecretDrafts, setRetainedStorySecretDraft } from '../use-story-secrets'
import CharacterSecretsSummary from '../../characters/CharacterSecretsSummary'

const PROJECT_PATH = 'C:\\novels\\epistemic-secrets'
const SESSION = { projectId: 'epistemic-secrets', leaseId: 'epistemic-lease', projectPath: PROJECT_PATH }
const originalProject = useProjectStore.getState()

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let container: HTMLDivElement | undefined
let storedSecrets: StorySecret[]
let failGet: boolean
let rosterEntries: CharacterRosterEntry[]
let invoke: ReturnType<typeof vi.fn>

function project(overrides: Partial<ProjectData> = {}): ProjectData {
  return {
    id: SESSION.projectId,
    sessionLease: SESSION.leaseId,
    name: '雾港疑云',
    path: PROJECT_PATH,
    novelConfig: {
      genre: '悬疑',
      subGenre: '',
      targetAudience: '成人',
      totalChapters: 20,
      wordsPerChapter: 3000,
      plotStructure: 'three_act',
      narrativePOV: 'third_limited',
      coreOutline: '旧港悬案',
      worldSetting: '',
      goldenFinger: '',
      protagonistProfile: '',
      globalGuidance: '',
    },
    characterStates: '',
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

function installIpc() {
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'db:story-secrets-get') {
      if (failGet) throw new Error('SQLITE_BUSY')
      return storedSecrets
    }
    if (channel === 'db:story-secrets-save') {
      storedSecrets = args[0] as StorySecret[]
      return { success: true, secrets: storedSecrets }
    }
    if (channel === 'db:character-roster-read') {
      return {
        revision: 1,
        identityRevision: 1,
        status: 'ready',
        entries: rosterEntries,
      }
    }
    throw new Error(`unexpected IPC ${channel}`)
  })
  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: { invoke, on: vi.fn(() => () => {}), once: vi.fn(), send: vi.fn(), setZoomLevel: vi.fn(), setZoomFactor: vi.fn(), getZoomLevel: vi.fn(() => 0) },
  })
}

beforeEach(() => {
  storedSecrets = []
  failGet = false
  rosterEntries = [
    { ...EMPTY_CARD, characterId: 'c-lin', name: '林岚', relationships: [] },
    { ...EMPTY_CARD, characterId: 'c-shen', name: '沈舟', relationships: [] },
  ]
  clearRetainedStorySecretDrafts()
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  useProjectStore.setState({ currentProject: project() })
  setActiveProjectSessionContext(SESSION)
  installIpc()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  clearRetainedStorySecretDrafts()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject)
})

describe('故事秘密与角色知情视图', () => {
  it('空列表和已有秘密默认均折叠，展开后可新增、严格校验章号、禁用保存中输入并删除，角色视图识别已定稿揭晓', async () => {
    storedSecrets = [{
      id: 'sec-existing',
      title: '旧案密匣',
      truth: '灯室下方藏着旧船账簿。',
      visibility: 'nobody',
      knownByCharacterIds: [],
      revealChapter: 8,
      revealedInFinalizedChapter: 3,
    }]
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
        <CharacterSecretsSummary projectKey={PROJECT_PATH} characterId="c-lin" characterName="林岚" />
      </div>,
    ))

    const toggle = page.getByRole('button', { name: /故事秘密与信息差/ })
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect.element(page.getByText('1 条')).toBeVisible()

    await expect.element(page.getByText('秘密知情视图')).toBeVisible()
    await expect.element(page.getByText('已知真相（1）')).toBeVisible()
    await expect.element(page.getByText('第 3 章已揭晓')).toBeVisible()
    await expect.element(page.getByText('视角禁区（0）')).toBeVisible()

    await act(async () => toggle.click())
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'true')

    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    expect(page.getByRole('button', { name: '编辑秘密「旧案密匣」' }).element().hasAttribute('disabled')).toBe(true)
    expect(page.getByRole('button', { name: '删除秘密「旧案密匣」' }).element().hasAttribute('disabled')).toBe(true)
    await act(async () => page.getByRole('textbox', { name: '秘密标题' }).fill('沈舟是内鬼'))
    await act(async () => page.getByRole('textbox', { name: '真实情况' }).fill('沈舟暗中将密钥交给了黑潮会。'))
    await act(async () => page.getByRole('button', { name: '仅指定角色知晓' }).click())
    await act(async () => page.getByRole('button', { name: '沈舟', exact: true }).click())

    await act(async () => page.getByLabelText('计划揭晓章号（可选）').fill('1.5'))
    await act(async () => page.getByRole('button', { name: '保存秘密' }).click())
    await expect.element(page.getByText('计划揭晓章号须为大于 0 的整数。')).toBeVisible()

    await act(async () => page.getByLabelText('计划揭晓章号（可选）').fill('1e2'))
    await act(async () => page.getByRole('button', { name: '保存秘密' }).click())
    await expect.element(page.getByText('计划揭晓章号须为大于 0 的整数。')).toBeVisible()

    await act(async () => page.getByLabelText('计划揭晓章号（可选）').fill('12'))
    let finishSave!: () => void
    const originalSave = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementationOnce(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-save') {
        await new Promise<void>(resolve => { finishSave = resolve })
        storedSecrets = args[0] as StorySecret[]
        return { success: true, secrets: storedSecrets }
      }
      return originalSave(channel, ...args)
    })

    await act(async () => {
      await page.getByRole('button', { name: '保存秘密' }).click()
    })
    await vi.waitFor(() => expect(page.getByRole('textbox', { name: '秘密标题' }).element().hasAttribute('disabled')).toBe(true))
    expect(page.getByRole('textbox', { name: '真实情况' }).element().hasAttribute('disabled')).toBe(true)

    await act(async () => finishSave())
    await expect.element(page.getByText('沈舟是内鬼').first()).toBeVisible()
    await expect.element(page.getByText('计划第 12 章揭晓').first()).toBeVisible()
    expect(storedSecrets).toHaveLength(2)
    expect(storedSecrets[1]?.id).toMatch(/^secret-[0-9a-f-]{36}$/iu)
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:story-secrets-get')).toHaveLength(2)

    await expect.element(page.getByText('视角禁区（1）')).toBeVisible()
    await act(async () => page.getByRole('button', { name: '删除秘密「沈舟是内鬼」' }).click())
    const deleteDialog = page.getByRole('dialog', { name: '删除这条故事秘密？' })
    await expect.element(deleteDialog).toBeVisible()
    expect(deleteDialog.element().classList.contains('pi-dialog--marked')).toBe(true)
    expect(document.querySelector('.stage-secret-delete-confirm')).toBeNull()
    await expect.element(deleteDialog.getByText('删除后无法恢复。')).toBeVisible()
    expect(storedSecrets).toHaveLength(2)
    await act(async () => deleteDialog.getByRole('button', { name: '取消' }).click())
    expect(storedSecrets).toHaveLength(2)
    await expect.element(deleteDialog).not.toBeInTheDocument()

    await act(async () => page.getByRole('button', { name: '删除秘密「沈舟是内鬼」' }).click())
    await expect.element(page.getByRole('dialog', { name: '删除这条故事秘密？' })).toBeVisible()
    await act(async () => page.getByRole('dialog', { name: '删除这条故事秘密？' }).getByRole('button', { name: '确认删除' }).click())
    await vi.waitFor(() => expect(storedSecrets).toHaveLength(1))
  })

  it('初始读取失败时展示错误提示与重试按钮并阻断写入，重试成功后恢复可用', async () => {
    failGet = true
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    const toggle = page.getByRole('button', { name: /故事秘密与信息差/ })
    await act(async () => toggle.click())
    await expect.element(page.getByText('故事秘密读取失败')).toBeVisible()
    expect(page.getByRole('button', { name: '添加秘密' }).element().hasAttribute('disabled')).toBe(true)

    failGet = false
    await act(async () => page.getByRole('button', { name: '重试' }).click())
    await vi.waitFor(() => expect(page.getByRole('button', { name: '添加秘密' }).element().hasAttribute('disabled')).toBe(false))
  })

  it('切换标签卸载重挂时保留未保存秘密草稿，关闭项目后清空，并限制最多选择 50 名知情角色', async () => {
    rosterEntries = Array.from({ length: 52 }, (_, index) => ({
      ...EMPTY_CARD,
      characterId: `c-${index + 1}`,
      name: `角色${index + 1}`,
      relationships: [],
    }))
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await act(async () => page.getByRole('button', { name: /故事秘密与信息差/ }).click())
    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('textbox', { name: '秘密标题' }).fill('切页保留草稿'))
    await act(async () => page.getByRole('button', { name: '仅指定角色知晓' }).click())
    for (let index = 1; index <= 50; index += 1) {
      await act(async () => page.getByRole('button', { name: `角色${index}`, exact: true }).click())
    }
    expect(page.getByRole('button', { name: '角色51', exact: true }).element().hasAttribute('disabled')).toBe(true)

    await act(async () => root?.render(<div className="paper-ink" />))
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await expect.element(page.getByRole('button', { name: /故事秘密与信息差/ })).toHaveAttribute('aria-expanded', 'true')
    await expect.element(page.getByRole('textbox', { name: '秘密标题' })).toHaveValue('切页保留草稿')

    await act(async () => {
      useProjectStore.setState({ currentProject: null })
      setActiveProjectSessionContext(null)
    })
    await act(async () => root?.render(<div className="paper-ink" />))
    await act(async () => {
      useProjectStore.setState({ currentProject: project({ sessionLease: 'new-lease' }) })
      setActiveProjectSessionContext({ ...SESSION, leaseId: 'new-lease' })
    })
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))
    await expect.element(page.getByRole('button', { name: /故事秘密与信息差/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it('保存期间并发触发角色名册刷新时，保存失败错误不会被吞掉且草稿保留', async () => {
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await act(async () => page.getByRole('button', { name: /故事秘密与信息差/ }).click())
    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('textbox', { name: '秘密标题' }).fill('并发失败秘密'))
    await act(async () => page.getByRole('textbox', { name: '真实情况' }).fill('保存将被数据库忙拦截。'))

    let rejectSave!: () => void
    const baseImpl = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-save') {
        await new Promise<void>(resolve => { rejectSave = resolve })
        return { success: false, failure: { code: 'STORY_SECRETS_INVALID' } }
      }
      return baseImpl(channel, ...args)
    })

    await act(async () => {
      await page.getByRole('button', { name: '保存秘密' }).click()
    })
    await vi.waitFor(() => expect(rejectSave).toBeTypeOf('function'))

    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['characterCards'],
        projectPath: PROJECT_PATH,
        projectSession: SESSION,
      })
    })
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'db:character-roster-read').length).toBeGreaterThanOrEqual(2))

    await act(async () => rejectSave())
    await expect.element(page.getByRole('alert')).toBeVisible()
    await expect.element(page.getByRole('textbox', { name: '秘密标题' })).toHaveValue('并发失败秘密')
  })

  it('保存秘密先成功后，并发在途的角色名册刷新结果仍会生效且不重复读取秘密', async () => {
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await act(async () => page.getByRole('button', { name: /故事秘密与信息差/ }).click())
    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('textbox', { name: '秘密标题' }).fill('灯塔暗号'))
    await act(async () => page.getByRole('textbox', { name: '真实情况' }).fill('钟楼三响代表撤离。'))

    const initialSecretsGets = invoke.mock.calls.filter(([channel]) => channel === 'db:story-secrets-get').length
    let finishSave!: () => void
    let finishRoster!: () => void
    const baseImpl = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-save') {
        await new Promise<void>(resolve => { finishSave = resolve })
        storedSecrets = args[0] as StorySecret[]
        return { success: true, secrets: storedSecrets }
      }
      if (channel === 'db:character-roster-read') {
        await new Promise<void>(resolve => { finishRoster = resolve })
        return {
          revision: 2,
          identityRevision: 2,
          status: 'ready',
          entries: [
            ...rosterEntries,
            { ...EMPTY_CARD, characterId: 'c-gu', name: '顾长风', relationships: [] },
          ],
        }
      }
      return baseImpl(channel, ...args)
    })

    await act(async () => {
      await page.getByRole('button', { name: '保存秘密' }).click()
    })
    await vi.waitFor(() => expect(finishSave).toBeTypeOf('function'))

    await act(async () => {
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['characterCards'],
        projectPath: PROJECT_PATH,
        projectSession: SESSION,
      })
    })
    await vi.waitFor(() => expect(finishRoster).toBeTypeOf('function'))

    await act(async () => finishSave())
    await expect.element(page.getByText('灯塔暗号')).toBeVisible()

    await act(async () => finishRoster())
    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('button', { name: '仅指定角色知晓' }).click())
    const guButton = page.getByRole('button', { name: '顾长风', exact: true })
    await expect.element(guButton).toBeVisible()
    await act(async () => guButton.click())
    await expect.element(guButton).toHaveAttribute('aria-pressed', 'true')
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:story-secrets-get')).toHaveLength(initialSecretsGets)
  })

  it('保存中途切页卸载重挂后仍保持保存中状态，保存完成后自动收起草稿且不再残留', async () => {
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await act(async () => page.getByRole('button', { name: /故事秘密与信息差/ }).click())
    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('textbox', { name: '秘密标题' }).fill('跨页保存秘密'))
    await act(async () => page.getByRole('textbox', { name: '真实情况' }).fill('保存请求在切换标签期间仍在进行。'))

    let finishSave!: () => void
    const baseImpl = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:story-secrets-save') {
        await new Promise<void>(resolve => { finishSave = resolve })
        storedSecrets = args[0] as StorySecret[]
        return { success: true, secrets: storedSecrets }
      }
      return baseImpl(channel, ...args)
    })

    await act(async () => {
      await page.getByRole('button', { name: '保存秘密' }).click()
    })
    await vi.waitFor(() => expect(finishSave).toBeTypeOf('function'))

    await act(async () => root?.render(<div className="paper-ink" />))
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await vi.waitFor(() => {
      expect(page.getByRole('textbox', { name: '秘密标题' }).element().hasAttribute('disabled')).toBe(true)
      expect(page.getByRole('button', { name: '保存中…' }).element().hasAttribute('disabled')).toBe(true)
    })

    await act(async () => finishSave())

    await vi.waitFor(() => {
      expect(container?.querySelectorAll('.stage-secret-item')).toHaveLength(1)
    })
    await expect.element(page.getByText('跨页保存秘密')).toBeVisible()
    const addButton = page.getByRole('button', { name: '添加秘密' })
    await expect.element(addButton).toBeVisible()
    expect(addButton.element().hasAttribute('disabled')).toBe(false)

    await act(async () => root?.render(<div className="paper-ink" />))
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))
    await expect.element(page.getByRole('button', { name: /故事秘密与信息差/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it('新建模式草稿 ID 与已有已揭晓秘密碰撞时，生成全新唯一 ID 追加保存且保留原秘密不动', async () => {
    const existingSecret: StorySecret = {
      id: 'sec-existing',
      title: '旧案密匣',
      truth: '灯室下方藏着旧船账簿。',
      visibility: 'nobody',
      knownByCharacterIds: [],
      revealChapter: 8,
      revealedInFinalizedChapter: 3,
    }
    storedSecrets = [existingSecret]
    setRetainedStorySecretDraft(PROJECT_PATH, SESSION.leaseId, {
      mode: 'create',
      id: 'sec-existing',
      title: '新发现的密道',
      truth: '北塔地下另有通往码头的暗渠。',
      visibility: 'selected',
      knownByCharacterIds: ['c-shen'],
      revealChapter: '15',
    })
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await expect.element(page.getByRole('textbox', { name: '秘密标题' })).toHaveValue('新发现的密道')
    await act(async () => page.getByRole('button', { name: '保存秘密' }).click())

    await vi.waitFor(() => expect(storedSecrets).toHaveLength(2))
    expect(storedSecrets[0]).toEqual(existingSecret)
    expect(storedSecrets[1]?.id).not.toBe('sec-existing')
    expect(storedSecrets[1]?.id).toMatch(/^secret-[0-9a-f-]{36}$/iu)
    expect(storedSecrets[1]).toMatchObject({
      title: '新发现的密道',
      truth: '北塔地下另有通往码头的暗渠。',
      visibility: 'selected',
      knownByCharacterIds: ['c-shen'],
      revealChapter: 15,
      revealedInFinalizedChapter: null,
    })
  })

  it('角色名册读取失败或未就绪时展示不可用提示与重试按钮，重试成功后恢复角色选择药丸', async () => {
    let rosterMode: 'error' | 'legacy' | 'ready' = 'error'
    const baseImpl = invoke.getMockImplementation() as (channel: string, ...args: unknown[]) => Promise<unknown>
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:character-roster-read') {
        if (rosterMode === 'error') throw new Error('SQLITE_BUSY')
        if (rosterMode === 'legacy') {
          return { revision: 1, identityRevision: 1, status: 'legacy_repair_required', entries: [] }
        }
        return { revision: 1, identityRevision: 1, status: 'ready', entries: rosterEntries }
      }
      return baseImpl(channel, ...args)
    })

    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
      </div>,
    ))

    await act(async () => page.getByRole('button', { name: /故事秘密与信息差/ }).click())
    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('button', { name: '仅指定角色知晓' }).click())

    await expect.element(page.getByText('角色档案暂时无法读取')).toBeVisible()
    expect(page.getByText('作品还没有角色档案').query()).toBeNull()

    rosterMode = 'legacy'
    await act(async () => page.getByRole('button', { name: '重试读取' }).click())
    await expect.element(page.getByText('角色档案暂时无法读取')).toBeVisible()
    expect(page.getByText('作品还没有角色档案').query()).toBeNull()

    rosterMode = 'ready'
    await act(async () => page.getByRole('button', { name: '重试读取' }).click())
    await expect.element(page.getByRole('button', { name: '林岚', exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '沈舟', exact: true })).toBeVisible()
  })

  it('支持分别填写读者可见章、全员公开章与单角色知情起始章，且角色知情视图将后期才知晓的角色归入视角禁区', async () => {
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
        <CharacterSecretsSummary projectKey={PROJECT_PATH} characterId="c-lin" characterName="林岚" />
      </div>,
    ))

    await act(async () => page.getByRole('button', { name: /故事秘密与信息差/ }).click())
    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('textbox', { name: '秘密标题' }).fill('师父是真凶'))
    await act(async () => page.getByRole('textbox', { name: '真实情况' }).fill('师父正是当年灭门案真凶。'))
    await act(async () => page.getByRole('button', { name: '仅指定角色知晓' }).click())
    await act(async () => page.getByRole('button', { name: '沈舟', exact: true }).click())
    await act(async () => page.getByRole('button', { name: '林岚', exact: true }).click())
    await act(async () => page.getByLabelText('计划揭晓章号（可选）').fill('20'))
    await act(async () => page.getByLabelText('读者可见章号（可选）').fill('20'))
    await act(async () => page.getByLabelText('林岚 知情起始章（留空表示开篇已知）').fill('80'))
    await act(async () => page.getByRole('button', { name: '保存秘密' }).click())

    await vi.waitFor(() => expect(storedSecrets).toHaveLength(1))
    expect(storedSecrets[0]).toMatchObject({
      title: '师父是真凶',
      visibility: 'selected',
      knownByCharacterIds: ['c-shen', 'c-lin'],
      knownByFromChapter: { 'c-lin': 80 },
      revealChapter: 20,
      readerRevealedChapter: 20,
      revealedInFinalizedChapter: null,
    })
    await expect.element(page.getByText('读者第 20 章可见')).toBeVisible()
    await expect.element(page.getByText('林岚（第 80 章起）')).toBeVisible()
    await expect.element(page.getByText('视角禁区（1）')).toBeVisible()
    await expect.element(page.getByText('第 80 章起知晓')).toBeVisible()
  })

  it('角色知情视图将第 1 章起全员公开归入已知真相，并在全员公开早于单角色起始章时显示较早章号', async () => {
    storedSecrets = [
      {
        id: 'sec-public-ch1',
        title: '雾港封锁令',
        truth: '开篇第一章起全城皆知港务局封港。',
        visibility: 'nobody',
        knownByCharacterIds: [],
        revealChapter: 1,
        publiclyKnownFromChapter: 1,
        revealedInFinalizedChapter: null,
      },
      {
        id: 'sec-public-before-personal',
        title: '旧灯塔密道',
        truth: '第20章起全员公开，早于林岚单独标记的第80章。',
        visibility: 'selected',
        knownByCharacterIds: ['c-lin'],
        knownByFromChapter: { 'c-lin': 80 },
        revealChapter: 20,
        publiclyKnownFromChapter: 20,
        revealedInFinalizedChapter: null,
      },
    ]

    await act(async () => root?.render(
      <div className="paper-ink">
        <CharacterSecretsSummary projectKey={PROJECT_PATH} characterId="c-lin" characterName="林岚" />
      </div>,
    ))

    await expect.element(page.getByText('已知真相（1）')).toBeVisible()
    await expect.element(page.getByText('雾港封锁令')).toBeVisible()
    await expect.element(page.getByText('第 1 章起公开')).toBeVisible()
    await expect.element(page.getByText('视角禁区（1）')).toBeVisible()
    await expect.element(page.getByText('旧灯塔密道')).toBeVisible()
    await expect.element(page.getByText('第 20 章起公开')).toBeVisible()
    expect(page.getByText('第 80 章起知晓').query()).toBeNull()
  })
})
