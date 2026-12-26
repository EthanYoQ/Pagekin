import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { ProjectData } from '../../../../shared/ipc-channels'
import type { StorySecret } from '../../../../shared/story-secrets'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { EMPTY_CARD } from '../../../../stores/character-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import StorySecretsSection from '../StorySecretsSection'
import CharacterSecretsSummary from '../../characters/CharacterSecretsSummary'

const PROJECT_PATH = 'C:\\novels\\epistemic-secrets'
const SESSION = { projectId: 'epistemic-secrets', leaseId: 'epistemic-lease', projectPath: PROJECT_PATH }
const originalProject = useProjectStore.getState()

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let container: HTMLDivElement | undefined
let storedSecrets: StorySecret[]
let invoke: ReturnType<typeof vi.fn>

function project(): ProjectData {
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
  }
}

function installIpc() {
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'db:story-secrets-get') return storedSecrets
    if (channel === 'db:story-secrets-save') {
      storedSecrets = args[0] as StorySecret[]
      return { success: true, secrets: storedSecrets }
    }
    if (channel === 'db:character-roster-read') {
      return {
        revision: 1,
        identityRevision: 1,
        status: 'ready',
        entries: [
          { ...EMPTY_CARD, characterId: 'c-lin', name: '林岚', relationships: [] },
          { ...EMPTY_CARD, characterId: 'c-shen', name: '沈舟', relationships: [] },
        ],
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
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject)
})

describe('故事秘密与角色知情视图', () => {
  it('空列表默认折叠，展开后可新增、编辑与删除秘密，并在角色知情视图按角色过滤', async () => {
    await act(async () => root?.render(
      <div className="paper-ink">
        <StorySecretsSection projectKey={PROJECT_PATH} />
        <CharacterSecretsSummary projectKey={PROJECT_PATH} characterId="c-lin" characterName="林岚" />
      </div>,
    ))

    const toggle = page.getByRole('button', { name: /故事秘密与信息差/ })
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(page.getByText('秘密知情视图').query()).toBeNull()

    await act(async () => toggle.click())
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'true')

    await act(async () => page.getByRole('button', { name: '添加秘密' }).click())
    await act(async () => page.getByRole('textbox', { name: '秘密标题' }).fill('沈舟是内鬼'))
    await act(async () => page.getByRole('textbox', { name: '真实情况' }).fill('沈舟暗中将密钥交给了黑潮会。'))
    await act(async () => page.getByRole('button', { name: '仅指定角色知晓' }).click())
    await act(async () => page.getByRole('button', { name: '沈舟', exact: true }).click())
    await act(async () => page.getByLabelText('计划揭晓章号（可选）').fill('12'))
    await act(async () => page.getByRole('button', { name: '保存秘密' }).click())

    await expect.element(page.getByText('沈舟是内鬼').first()).toBeVisible()
    await expect.element(page.getByText('计划第 12 章揭晓').first()).toBeVisible()
    expect(storedSecrets).toHaveLength(1)
    expect(storedSecrets[0]).toMatchObject({
      title: '沈舟是内鬼',
      visibility: 'selected',
      knownByCharacterIds: ['c-shen'],
      revealChapter: 12,
    })

    await expect.element(page.getByText('秘密知情视图')).toBeVisible()
    await expect.element(page.getByText('已知真相（0）')).toBeVisible()
    await expect.element(page.getByText('视角禁区（1）')).toBeVisible()

    await act(async () => page.getByRole('button', { name: '删除秘密「沈舟是内鬼」' }).click())
    await vi.waitFor(() => expect(storedSecrets).toHaveLength(0))
  })
})
