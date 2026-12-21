import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { ProjectData } from '../../../shared/ipc-channels'
import { BUILTIN_EXPRESSION_CONSTRAINT_KEYS } from '../../../shared/expression-constraints'
import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import { getBuiltinPromptTemplate, deleteCustomPrompt, deleteProjectCustomPrompt, saveCustomPrompt, saveProjectCustomPrompt, type PromptTemplate } from '../../../services/prompt-templates'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import ExpressionConstraintSettings from '../ExpressionConstraintSettings'
import { leaveSettings, settleSettingsLeave, useSettingsLeave } from '../unsaved-settings'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false

const ROOT = 'C:/novels/lighthouse'
const SESSION = { projectId: 'lighthouse', projectPath: ROOT, leaseId: 'lease-1' }
const PROMPTS_DIR = `${ROOT}/.ai-novel/prompts`
const KEY = 'expression_constraint_empty_summary'
const ROW = '避免空泛总结'
const builtin = getBuiltinPromptTemplate(KEY, 'zh-CN')!

type Saved = { scope: 'global' | 'project'; template: PromptTemplate }
type Deleted = { scope: 'global' | 'project'; key: string; writingLanguage: string }

let root: Root | undefined
let container: HTMLDivElement | undefined
let globalFiles: Map<string, PromptTemplate>
let projectFiles: Map<string, string>
let saves: Saved[]
let deleted: Deleted[]

const filename = (key: string, language: string) => `${key}.${language}.json`

function seedGlobal(template: PromptTemplate) {
  globalFiles.set(filename(template.key, template.writingLanguage), template)
}

async function seedOverrides(global: PromptTemplate, project: PromptTemplate) {
  setActiveProjectSessionContext(SESSION)
  await saveCustomPrompt(global)
  await saveProjectCustomPrompt(SESSION, project)
  saves.length = 0
  deleted.length = 0
}

function createInvoke() {
  return vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'prompt:load-global') return { templates: [...globalFiles.values()], diagnostics: [] }
    if (channel === 'prompt:save-global') {
      const template = args[0] as PromptTemplate
      saves.push({ scope: 'global', template })
      seedGlobal(template)
      return { success: true }
    }
    if (channel === 'prompt:delete-global') {
      const [key, writingLanguage = 'zh-CN'] = args as [string, string?]
      deleted.push({ scope: 'global', key, writingLanguage })
      globalFiles.delete(filename(key, writingLanguage))
      return { success: true }
    }
    if (channel === 'fs:check-exists') {
      const target = args[0] as string
      return target.endsWith('/prompts') || projectFiles.has(target.slice(PROMPTS_DIR.length + 1))
    }
    if (channel === 'fs:list-dir') {
      return [...projectFiles.keys()].map(name => ({ name, path: `${PROMPTS_DIR}/${name}`, isDir: false }))
    }
    if (channel === 'fs:read-file') {
      const target = args[0] as string
      return { success: true, content: projectFiles.get(target.slice(PROMPTS_DIR.length + 1)) ?? '' }
    }
    if (channel === 'fs:write-file') {
      const target = args[0] as string
      const content = args[1] as string
      const name = target.slice(PROMPTS_DIR.length + 1)
      if (content.trim()) {
        saves.push({ scope: 'project', template: JSON.parse(content) as PromptTemplate })
        projectFiles.set(name, content)
      } else {
        const match = name.match(/^(.+)\.(zh-CN|en-US)\.json$/u)!
        deleted.push({ scope: 'project', key: match[1], writingLanguage: match[2] })
        projectFiles.delete(name)
      }
      return { success: true }
    }
    if (channel === 'fs:retire-legacy-prompt') return { success: true }
    throw new Error(`Unexpected IPC channel: ${channel}`)
  })
}

beforeEach(() => {
  globalFiles = new Map()
  projectFiles = new Map()
  saves = []
  deleted = []
  ;(window as unknown as { aiNovelAPI: { invoke: ReturnType<typeof createInvoke>; on: () => () => void } }).aiNovelAPI = {
    invoke: createInvoke(),
    on: () => () => undefined,
  }
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: null })
  setActiveProjectSessionContext(null)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  setActiveProjectSessionContext(SESSION)
  const keys = new Set([...BUILTIN_EXPRESSION_CONSTRAINT_KEYS, ...saves.map(item => item.template.key), ...[...globalFiles.values()].map(item => item.key)])
  for (const key of keys) {
    for (const writingLanguage of ['zh-CN', 'en-US'] as const) {
      await deleteCustomPrompt(key, writingLanguage)
      await deleteProjectCustomPrompt(SESSION, key, writingLanguage)
    }
  }
  setActiveProjectSessionContext(null)
  useProjectStore.setState({ currentProject: null })
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  settleSettingsLeave(false)
})

function openProject() {
  useProjectStore.setState({ currentProject: {
    id: SESSION.projectId, name: '灯塔', path: SESSION.projectPath,
    sessionLease: SESSION.leaseId, novelConfig: {},
  } as unknown as ProjectData })
  setActiveProjectSessionContext(SESSION)
}

async function openExpressionConstraintsPage({ project = true }: { project?: boolean } = {}) {
  if (project) openProject()
  container = document.createElement('div')
  container.className = 'paper-ink'
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(<ExpressionConstraintSettings />))
  await expect.element(page.getByRole('button', { name: new RegExp(ROW) })).toBeVisible()
}

const button = (name: string) => page.getByRole('button', { name, exact: true })
const savedTo = (scope: Saved['scope']) => saves.filter(item => item.scope === scope).map(item => item.template)
const badgeOf = (name: string) => [...container!.querySelectorAll('button')]
  .find(item => item.textContent?.includes(name))?.querySelector('span.rounded-full')?.textContent

async function createCustomConstraint(name: string, content: string) {
  await button('新建约束').click()
  await page.getByRole('textbox', { name: '约束名称' }).fill(name)
  await page.getByRole('textbox', { name: '约束指令' }).fill(content)
}

async function saveCustomConstraintGlobally() {
  await button('保存到全局').click()
}

async function confirmDeleteCustomConstraint() {
  await button('删除约束').click()
  const dialog = document.querySelector('[role="dialog"]')!
  ;[...dialog.querySelectorAll('button')].find(item => item.textContent === '删除约束')!.click()
  await vi.waitFor(() => expect(deleted.length).toBeGreaterThanOrEqual(2))
}

it('shows built-ins enabled and saves a toggle to the explicitly chosen scope', async () => {
  await openExpressionConstraintsPage()
  expect(badgeOf(ROW)).toBe('内置')
  await page.getByRole('button', { name: new RegExp(ROW) }).click()
  await expect.element(page.getByRole('checkbox', { name: /启用/ })).toBeChecked()
  await page.getByRole('checkbox', { name: /启用/ }).click()
  expect(saves).toEqual([])
  expect(deleted).toEqual([])

  await button('保存到项目').click()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))
  expect(savedTo('global')).toEqual([])
  expect(savedTo('project')[0]).toMatchObject({ key: KEY, enabled: false, writingLanguage: 'zh-CN' })
  expect(savedTo('project')[0].content).toBe(builtin.content)
  await expect.element(page.getByText('已保存到当前项目')).toBeVisible()
  await vi.waitFor(() => expect(badgeOf(ROW)).toBe('项目'))
})

it('creates and deletes a custom rule in the current language across both scopes', async () => {
  await openExpressionConstraintsPage()
  await createCustomConstraint('我的约束', '不要使用模板化转折。')
  await saveCustomConstraintGlobally()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  const customKey = savedTo('global')[0].key
  expect(customKey).toMatch(/^expression_constraint_user_[0-9a-f-]{36}$/u)
  expect(savedTo('global')[0]).toMatchObject({
    name: '我的约束', content: '不要使用模板化转折。', enabled: true, writingLanguage: 'zh-CN', variables: {},
  })
  await expect.element(page.getByRole('button', { name: /我的约束/ })).toBeVisible()

  await page.getByRole('button', { name: /我的约束/ }).click()
  expect(button('恢复默认').query()).toBeNull()
  await button('保存到项目').click()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))
  deleted.length = 0
  await confirmDeleteCustomConstraint()

  expect(deleted).toEqual(expect.arrayContaining([
    { scope: 'global', key: customKey, writingLanguage: 'zh-CN' },
    { scope: 'project', key: customKey, writingLanguage: 'zh-CN' },
  ]))
  expect(deleted.every(item => item.writingLanguage === 'zh-CN')).toBe(true)
  expect(globalFiles.has(filename(customKey, 'zh-CN'))).toBe(false)
  expect(projectFiles.has(filename(customKey, 'zh-CN'))).toBe(false)
  await vi.waitFor(() => expect(page.getByRole('button', { name: /我的约束/ }).query()).toBeNull())
})

it('renders English built-ins and saves an English override in its own language', async () => {
  useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' })
  openProject()
  useProjectStore.setState({ currentProject: {
    id: SESSION.projectId, name: 'Lighthouse', path: SESSION.projectPath,
    sessionLease: SESSION.leaseId, novelConfig: { writingLanguage: 'en-US' },
  } as unknown as ProjectData })
  container = document.createElement('div')
  container.className = 'paper-ink'
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(<ExpressionConstraintSettings />))
  await expect.element(page.getByRole('button', { name: /Avoid empty summary/ })).toBeVisible()
  expect(container.textContent).not.toContain('避免空泛总结')

  await page.getByRole('button', { name: /Avoid empty summary/ }).click()
  const instruction = page.getByRole('textbox', { name: 'Constraint instruction' })
  await expect.element(instruction).toHaveValue(getBuiltinPromptTemplate(KEY, 'en-US')!.content)
  await page.getByRole('checkbox', { name: 'Enabled' }).click()
  await button('Save globally').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  expect(savedTo('global')[0]).toMatchObject({ key: KEY, enabled: false, writingLanguage: 'en-US' })
  expect(savedTo('global')[0].content).not.toMatch(/[\u3400-\u9fff]/u)
  expect(deleted).toEqual([])
})

it('guards draft-only switches and clears the draft when a language switch is confirmed', async () => {
  await openExpressionConstraintsPage()
  await page.getByRole('button', { name: new RegExp(ROW) }).click()
  await page.getByRole('checkbox', { name: /启用/ }).click()
  expect(saves).toEqual([])
  const left = vi.fn()
  leaveSettings(left)
  expect(left).not.toHaveBeenCalled()
  expect(useSettingsLeave.getState().pending).not.toBeNull()
  settleSettingsLeave(false)

  const language = page.getByRole('combobox', { name: '编辑的写作语言' })
  await language.selectOptions('en-US')
  expect(useSettingsLeave.getState().kind).toBe('switch-language')
  settleSettingsLeave(false)
  await expect.element(language).toHaveValue('zh-CN')
  await expect.element(page.getByRole('checkbox', { name: /启用/ })).not.toBeChecked()

  await language.selectOptions('en-US')
  settleSettingsLeave(true)
  await expect.element(language).toHaveValue('en-US')
  await expect.element(page.getByRole('button', { name: /Avoid empty summary/ })).toBeVisible()
  expect(saves).toEqual([])
})

it('restores the built-in default by clearing both scopes of the current language', async () => {
  await seedOverrides({ ...builtin, content: '全局改写过的约束。' }, { ...builtin, content: '项目改写过的约束。' })
  await openExpressionConstraintsPage()
  await vi.waitFor(() => expect(badgeOf(ROW)).toBe('项目'))
  await page.getByRole('button', { name: new RegExp(ROW) }).click()
  await expect.element(page.getByRole('textbox', { name: '约束指令' })).toHaveValue('项目改写过的约束。')

  deleted.length = 0
  await button('恢复默认').click()
  await vi.waitFor(() => expect(deleted).toEqual(expect.arrayContaining([
    { scope: 'global', key: KEY, writingLanguage: 'zh-CN' },
    { scope: 'project', key: KEY, writingLanguage: 'zh-CN' },
  ])))
  await expect.element(page.getByText('已恢复为内置默认')).toBeVisible()
  await expect.element(page.getByRole('textbox', { name: '约束指令' })).toHaveValue(builtin.content)
  await vi.waitFor(() => expect(badgeOf(ROW)).toBe('内置'))
  expect(saves).toEqual([])
})

it('saves globally with no project and leaves the project button disabled', async () => {
  await openExpressionConstraintsPage({ project: false })
  await page.getByRole('button', { name: new RegExp(ROW) }).click()
  await expect.element(button('保存到项目')).toBeDisabled()
  await page.getByRole('checkbox', { name: /启用/ }).click()
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  expect(savedTo('global')[0]).toMatchObject({ key: KEY, enabled: false, writingLanguage: 'zh-CN' })
  expect(savedTo('project')).toEqual([])

  await createCustomConstraint('没有项目的约束', '不要重复报出情绪名称。')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(2))
  expect(savedTo('global')[1]).toMatchObject({ name: '没有项目的约束', enabled: true })
  expect(savedTo('project')).toEqual([])
})

it('new custom rules require a name and an instruction and stay per writing language', async () => {
  await openExpressionConstraintsPage({ project: false })
  await button('新建约束').click()
  await page.getByRole('textbox', { name: '约束名称' }).fill('只有名字')
  await button('保存到全局').click()
  await expect.element(page.getByText('请填写约束名称和约束指令')).toBeVisible()
  expect(saves).toEqual([])

  await page.getByRole('textbox', { name: '约束指令' }).fill('不要用模板化转折。')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  const customKey = savedTo('global')[0].key
  await page.getByRole('combobox', { name: '编辑的写作语言' }).selectOptions('en-US')
  await vi.waitFor(() => expect(page.getByRole('button', { name: /只有名字/ }).query()).toBeNull())
  expect(globalFiles.has(filename(customKey, 'zh-CN'))).toBe(true)
  expect(deleted).toEqual([])
})
