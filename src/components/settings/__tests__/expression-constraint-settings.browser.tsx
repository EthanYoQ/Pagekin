import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { ProjectData } from '../../../shared/ipc-channels'
import { BUILTIN_EXPRESSION_CONSTRAINT_KEYS } from '../../../shared/expression-constraints'
import { getActiveProjectSessionContext, setActiveProjectSessionContext } from '../../../shared/project-session-context'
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
const CUSTOM_KEY = 'expression_constraint_user_frame'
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
let attempts: Saved[]
let deleteAttempts: Deleted[]
let projectWriteFailures: number
let projectDeleteFailures: number
let writeGate: Promise<void> | null

const filename = (key: string, language: string) => `${key}.${language}.json`

const customTemplate = (name: string, content: string): PromptTemplate => ({
  key: CUSTOM_KEY, writingLanguage: 'zh-CN', name, description: '自定义说明',
  content, variables: {}, enabled: true,
})

function holdNextWrite() {
  let release!: () => void
  writeGate = new Promise<void>(done => { release = done })
  return release
}

async function passWriteGate() {
  if (writeGate) {
    const gate = writeGate
    writeGate = null
    await gate
  }
}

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
        attempts.push({ scope: 'project', template: JSON.parse(content) as PromptTemplate })
      } else {
        const match = name.match(/^(.+)\.(zh-CN|en-US)\.json$/u)!
        deleteAttempts.push({ scope: 'project', key: match[1], writingLanguage: match[2] })
      }
      await passWriteGate()
      const sentSession = args[3] as { leaseId: string } | undefined
      if (sentSession && sentSession.leaseId !== getActiveProjectSessionContext()?.leaseId) return { success: false }
      if (content.trim()) {
        if (projectWriteFailures > 0) {
          projectWriteFailures -= 1
          return { success: false }
        }
        saves.push(attempts.at(-1)!)
        projectFiles.set(name, content)
      } else {
        if (projectDeleteFailures > 0) {
          projectDeleteFailures -= 1
          return { success: false }
        }
        deleted.push(deleteAttempts.at(-1)!)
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
  attempts = []
  deleteAttempts = []
  projectWriteFailures = 0
  projectDeleteFailures = 0
  writeGate = null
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

async function clickDeleteConfirm() {
  await button('删除约束').click()
  const dialog = document.querySelector('[role="dialog"]')!
  ;[...dialog.querySelectorAll('button')].find(item => item.textContent === '删除约束')!.click()
}

function customFrame(): string {
  const header = [...container!.querySelectorAll('button')].find(item => item.textContent?.includes('项目自定义'))
  if (!header) return 'no-row'
  const badge = header.querySelector('span.rounded-full')?.textContent ?? 'no-badge'
  const content = container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="约束指令"]')?.value
  return content === undefined ? badge : `${badge}|${content}`
}

async function paintedFrames(action: () => unknown, until: (frames: string[]) => boolean): Promise<string[]> {
  const frames: string[] = []
  let running = true
  const tick = () => {
    if (!running) return
    frames.push(customFrame())
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  await action()
  await vi.waitFor(() => expect(until(frames)).toBe(true))
  for (let settle = 0; settle < 5; settle += 1) await new Promise(done => requestAnimationFrame(done))
  running = false
  return frames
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

it('discards an unsaved new-constraint form when a language switch is confirmed', async () => {
  await openExpressionConstraintsPage({ project: false })
  await createCustomConstraint('中文约束', '不要使用模板化转折。')
  const language = page.getByRole('combobox', { name: '编辑的写作语言' })
  await language.selectOptions('en-US')
  expect(useSettingsLeave.getState().kind).toBe('switch-language')
  settleSettingsLeave(true)
  await expect.element(language).toHaveValue('en-US')
  expect(page.getByRole('textbox', { name: '约束名称' }).query()).toBeNull()
  expect(container!.textContent).not.toContain('不要使用模板化转折。')
  expect(saves).toEqual([])

  await button('新建约束').click()
  await expect.element(page.getByRole('textbox', { name: '约束名称' })).toHaveValue('')
  await expect.element(page.getByRole('textbox', { name: '约束指令' })).toHaveValue('')
  await page.getByRole('textbox', { name: '约束名称' }).fill('English rule')
  await page.getByRole('textbox', { name: '约束指令' }).fill('Avoid stock twists.')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  expect(savedTo('global')[0]).toMatchObject({ name: 'English rule', content: 'Avoid stock twists.', writingLanguage: 'en-US' })
  expect(savedTo('global').some(item => item.content.includes('不要使用模板化转折'))).toBe(false)
})

it('keeps an unsaved new-constraint form when opening another row', async () => {
  await openExpressionConstraintsPage()
  await createCustomConstraint('切换行时的草稿', '切换行时的草稿指令。')
  await page.getByRole('button', { name: new RegExp(ROW) }).click()
  await expect.element(page.getByRole('checkbox', { name: /启用/ })).toBeChecked()
  await expect.element(page.getByRole('textbox', { name: '约束名称' }).first()).toHaveValue('切换行时的草稿')
  await expect.element(page.getByRole('textbox', { name: '约束指令' }).first()).toHaveValue('切换行时的草稿指令。')
  expect(button('新建约束').query()).toBeNull()
  expect(saves).toEqual([])

  await page.getByRole('button', { name: new RegExp(ROW) }).click()
  await expect.element(page.getByRole('textbox', { name: '约束名称' })).toHaveValue('切换行时的草稿')
  await button('取消').click()
  expect(page.getByRole('textbox', { name: '约束名称' }).query()).toBeNull()
})

it('keeps newer edits in the new-constraint form after the submitted draft is saved', async () => {
  await openExpressionConstraintsPage()
  const release = holdNextWrite()
  await createCustomConstraint('提交时的名字', '提交时的指令。')
  await button('保存到项目').click()
  await vi.waitFor(() => expect(attempts.length).toBe(1))
  await page.getByRole('textbox', { name: '约束名称' }).fill('保存期间改的名字')
  await page.getByRole('textbox', { name: '约束指令' }).fill('保存期间改的指令。')
  release()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))
  expect(savedTo('project')[0]).toMatchObject({ name: '提交时的名字', content: '提交时的指令。' })
  await expect.element(page.getByRole('textbox', { name: '约束名称' })).toHaveValue('保存期间改的名字')
  await expect.element(page.getByRole('textbox', { name: '约束指令' })).toHaveValue('保存期间改的指令。')
  await expect.element(page.getByText('已保存约束')).toBeVisible()
  expect(attempts).toHaveLength(1)
})

it('shows the validation message for a loaded custom record without name or description', async () => {
  await saveCustomPrompt({
    key: CUSTOM_KEY, writingLanguage: 'zh-CN', content: '没有名字的约束。', variables: {}, enabled: true,
  } as PromptTemplate)
  saves.length = 0
  await openExpressionConstraintsPage({ project: false })
  await page.getByRole('button', { name: '全局' }).click()
  await expect.element(page.getByRole('textbox', { name: '约束名称' })).toHaveValue('')
  await expect.element(page.getByRole('textbox', { name: '说明（可选）' })).toHaveValue('')
  await button('保存到全局').click()
  await expect.element(page.getByText('请填写约束名称和约束指令')).toBeVisible()
  expect(saves).toEqual([])

  await page.getByRole('textbox', { name: '约束名称' }).fill('补上的名字')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  expect(savedTo('global')[0]).toMatchObject({ key: CUSTOM_KEY, name: '补上的名字', description: '' })
})

it('does not publish a delayed new-constraint save notice in the new language scope', async () => {
  await openExpressionConstraintsPage()
  const release = holdNextWrite()
  await createCustomConstraint('原语言约束', '不要重复报出情绪名称。')
  await button('保存到项目').click()
  await vi.waitFor(() => expect(attempts.length).toBe(1))
  const language = page.getByRole('combobox', { name: '编辑的写作语言' })
  await language.selectOptions('en-US')
  settleSettingsLeave(true)
  await expect.element(language).toHaveValue('en-US')
  release()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))
  expect(savedTo('project')[0]).toMatchObject({
    name: '原语言约束', content: '不要重复报出情绪名称。', writingLanguage: 'zh-CN',
  })
  expect(page.getByText('已保存约束').query()).toBeNull()
  expect(page.getByRole('textbox', { name: '约束名称' }).query()).toBeNull()
})

it('does not publish a delayed delete-failure notice in the new language scope', async () => {
  await openExpressionConstraintsPage()
  await createCustomConstraint('待删除约束', '不要留半条记录。')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  const customKey = savedTo('global')[0].key
  await page.getByRole('button', { name: /待删除约束/ }).click()
  await button('保存到项目').click()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))

  deleted.length = 0
  deleteAttempts.length = 0
  projectDeleteFailures = 1
  const release = holdNextWrite()
  await clickDeleteConfirm()
  await vi.waitFor(() => expect(deleteAttempts.length).toBe(1))
  const language = page.getByRole('combobox', { name: '编辑的写作语言' })
  await language.selectOptions('en-US')
  settleSettingsLeave(true)
  await expect.element(language).toHaveValue('en-US')
  release()
  await vi.waitFor(() => expect(projectDeleteFailures).toBe(0))
  expect(deleted).toEqual([{ scope: 'global', key: customKey, writingLanguage: 'zh-CN' }])
  expect(projectFiles.has(filename(customKey, 'zh-CN'))).toBe(true)
  expect(page.getByText('删除失败').query()).toBeNull()
})

it('reuses one key when a failed project save is retried', async () => {
  await openExpressionConstraintsPage()
  projectWriteFailures = 1
  await createCustomConstraint('重试约束', '不要重复转折。')
  await button('保存到项目').click()
  await expect.element(page.getByText('保存失败')).toBeVisible()
  expect(saves).toEqual([])
  expect(attempts).toHaveLength(1)
  const key = attempts[0].template.key

  await button('保存到项目').click()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))
  expect(attempts.map(item => item.template.key)).toEqual([key, key])
  expect(savedTo('project')[0].key).toBe(key)
  expect([...projectFiles.keys()].filter(name => name.includes('user_'))).toHaveLength(1)
  await expect.element(page.getByRole('button', { name: /重试约束/ })).toBeVisible()
})

it('reports a partially failed custom deletion and clears both scopes on retry', async () => {
  await openExpressionConstraintsPage()
  await createCustomConstraint('残留约束', '不要留半条记录。')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  const customKey = savedTo('global')[0].key
  await page.getByRole('button', { name: /残留约束/ }).click()
  await button('保存到项目').click()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))

  deleted.length = 0
  deleteAttempts.length = 0
  projectDeleteFailures = 1
  await clickDeleteConfirm()
  await expect.element(page.getByText('删除失败')).toBeVisible()
  expect(deleteAttempts).toEqual([{ scope: 'project', key: customKey, writingLanguage: 'zh-CN' }])
  expect(deleted).toEqual([{ scope: 'global', key: customKey, writingLanguage: 'zh-CN' }])
  await vi.waitFor(() => expect(badgeOf('残留约束')).toBe('项目'))
  expect(projectFiles.has(filename(customKey, 'zh-CN'))).toBe(true)
  expect(globalFiles.has(filename(customKey, 'zh-CN'))).toBe(false)
  await expect.element(page.getByRole('button', { name: /残留约束/ })).toBeVisible()

  await clickDeleteConfirm()
  await vi.waitFor(() => expect(page.getByRole('button', { name: /残留约束/ }).query()).toBeNull())
  await expect.element(page.getByText('删除失败')).not.toBeInTheDocument()
  expect(deleteAttempts).toHaveLength(2)
  expect(projectFiles.has(filename(customKey, 'zh-CN'))).toBe(false)
})

it('does not report a stale project deletion as a successful two-scope deletion', async () => {
  await openExpressionConstraintsPage()
  await createCustomConstraint('会话删除约束', '不要只删一半。')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  const customKey = savedTo('global')[0].key
  await page.getByRole('button', { name: /会话删除约束/ }).click()
  await button('保存到项目').click()
  await vi.waitFor(() => expect(savedTo('project').length).toBe(1))

  deleted.length = 0
  deleteAttempts.length = 0
  const release = holdNextWrite()
  await clickDeleteConfirm()
  await vi.waitFor(() => expect(deleteAttempts.length).toBe(1))
  setActiveProjectSessionContext({ ...SESSION, leaseId: 'lease-2' })
  release()

  await expect.element(page.getByText('删除失败')).toBeVisible()
  expect(page.getByText('已删除约束').query()).toBeNull()
  expect(deleteAttempts).toEqual([{ scope: 'project', key: customKey, writingLanguage: 'zh-CN' }])
  expect(deleted).toEqual([{ scope: 'global', key: customKey, writingLanguage: 'zh-CN' }])
  expect(projectFiles.has(filename(customKey, 'zh-CN'))).toBe(true)
  expect(globalFiles.has(filename(customKey, 'zh-CN'))).toBe(false)

  await act(async () => root!.unmount())
  container!.remove()
  await openExpressionConstraintsPage()
  await vi.waitFor(() => expect(badgeOf('会话删除约束')).toBe('项目'))
  await page.getByRole('button', { name: /会话删除约束/ }).click()
  await expect.element(button('删除约束')).toBeEnabled()
})

it('requires a name and an instruction when editing an existing custom row', async () => {
  await openExpressionConstraintsPage({ project: false })
  await createCustomConstraint('可编辑约束', '不要模板化。')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global').length).toBe(1))
  await page.getByRole('button', { name: /可编辑约束/ }).click()

  const name = page.getByRole('textbox', { name: '约束名称' })
  await name.fill('   ')
  await button('保存到全局').click()
  await expect.element(page.getByText('请填写约束名称和约束指令')).toBeVisible()
  expect(savedTo('global')).toHaveLength(1)

  await name.fill('改过的名字')
  await page.getByRole('textbox', { name: '约束指令' }).fill(' ')
  await button('保存到全局').click()
  await expect.element(page.getByText('请填写约束名称和约束指令')).toBeVisible()
  expect(savedTo('global')).toHaveLength(1)

  await page.getByRole('textbox', { name: '约束指令' }).fill('新的指令。')
  await button('保存到全局').click()
  await vi.waitFor(() => expect(savedTo('global')).toHaveLength(2))
  expect(savedTo('global')[1]).toMatchObject({ name: '改过的名字', content: '新的指令。' })
})

it('keeps a custom row and its editor stable across frames while saving', async () => {
  await seedOverrides(customTemplate('全局自定义', '全局指令'), customTemplate('项目自定义', '项目指令'))
  await openExpressionConstraintsPage()
  await vi.waitFor(() => expect(customFrame()).toBe('项目'))
  await page.getByRole('button', { name: /项目自定义/ }).click()
  await expect.element(page.getByRole('textbox', { name: '约束指令' })).toHaveValue('项目指令')
  await page.getByRole('textbox', { name: '约束指令' }).fill('改过的指令')

  const frames = await paintedFrames(
    () => button('保存到项目').click(),
    seen => seen.at(-1) === '项目|改过的指令' && seen.length > 10,
  )
  expect(new Set(frames)).toEqual(new Set(['项目|改过的指令']))
  expect(savedTo('project').at(-1)?.content).toBe('改过的指令')
})

it('recovers the new form when the project session goes stale during a save', async () => {
  await openExpressionConstraintsPage()
  projectWriteFailures = 1
  const release = holdNextWrite()
  await createCustomConstraint('会话表单', '会话中的草稿。')
  await button('保存到项目').click()
  await vi.waitFor(() => expect(attempts.length).toBe(1))
  setActiveProjectSessionContext({ ...SESSION, leaseId: 'lease-2' })
  release()

  await vi.waitFor(() => expect(page.getByText('保存失败').query()).toBeNull())
  expect(saves).toEqual([])
  await expect.element(button('保存到项目')).toBeEnabled()
  await expect.element(page.getByRole('textbox', { name: '约束名称' })).toHaveValue('会话表单')
})

it('recovers a custom row when the project session goes stale during a save', async () => {
  await seedOverrides(customTemplate('行会话表单', '会话前的指令'), customTemplate('行会话表单', '会话前的指令'))
  await openExpressionConstraintsPage()
  attempts.length = 0
  await page.getByRole('button', { name: /行会话表单/ }).click()
  await page.getByRole('textbox', { name: '约束指令' }).fill('会话中的指令。')
  projectWriteFailures = 1
  const release = holdNextWrite()
  await button('保存到项目').click()
  await vi.waitFor(() => expect(attempts.length).toBe(1))
  setActiveProjectSessionContext({ ...SESSION, leaseId: 'lease-2' })
  release()

  await expect.element(button('保存到项目')).toBeEnabled()
  expect(saves).toEqual([])
  expect(projectFiles.get(filename(CUSTOM_KEY, 'zh-CN'))).toContain('会话前的指令')
})
