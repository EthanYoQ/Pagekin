import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { actionToast } from '../../ui/ActionToast'
import { toast } from '../../ui/Toast'
import SkillSettings from '../SkillSettings'
import { leaveSettings } from '../unsaved-settings'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let container: HTMLDivElement | undefined
const invoke = vi.fn()
const inspectDroppedWritingSkill = vi.fn()
const originalProjectState = useProjectStore.getState()
const originalLocaleState = useLocaleStore.getState()

const localInspection = {
  candidateId: 'candidate-1',
  sourceKind: 'folder',
  sourceName: 'scene-voice',
  contentSha256: 'a'.repeat(64),
  metadata: { name: 'scene-voice', description: 'Keep a steady narrative voice', language: 'bilingual' },
  compatible: true,
  reasons: [],
  suggestedStage: 'drafting',
  utf8Bytes: 2048,
  bundledFiles: ['references/voice.md'],
  unbundledReferences: [] as string[],
  skippedFiles: ['scripts/lint.py'],
}

function ipcResult(channel: string) {
  if (channel === 'skills:list-user') return []
  if (channel === 'skills:list-project') return []
  if (channel === 'fs:list-dir') return []
  if (channel === 'fs:check-exists') return false
  if (channel === 'fs:read-file') return { success: false, content: '', error: 'missing' }
  if (channel === 'fs:write-file') return { success: true }
  if (channel === 'config:set') return { success: true }
  if (channel === 'skills:pick-local') return { success: true, cancelled: false, inspection: localInspection }
  if (channel === 'skills:install-local') return { success: true, skill: { name: 'scene-voice' } }
  if (channel === 'skills:inspect-github') return {
    success: true,
    inspection: {
      sourceUrl: 'https://github.com/acme/scene-craft',
      resolvedUrl: 'https://raw.githubusercontent.com/acme/scene-craft/main/SKILL.md',
      metadata: { name: 'scene-craft', description: 'Concrete scene craft', language: 'en-US' },
      compatible: true,
      reasons: [],
      suggestedStage: 'drafting',
      utf8Bytes: 128,
    },
  }
  throw new Error(`Unexpected IPC channel ${channel}`)
}

beforeEach(async () => {
  invoke.mockImplementation(async (channel: string) => ipcResult(channel))
  inspectDroppedWritingSkill.mockReset()
  inspectDroppedWritingSkill.mockResolvedValue({ success: true, cancelled: false, inspection: localInspection })
  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: { invoke, inspectDroppedWritingSkill, on: () => () => {}, once: () => {}, send: () => {} },
  })
  useLocaleStore.setState({ locale: 'en-US' })
  useProjectStore.setState({
    currentProject: {
      id: 'skill-project',
      name: 'Skill project',
      path: 'C:/novels/skill-project',
      sessionLease: 'skill-project-lease',
      novelConfig: {},
    } as never,
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(<SkillSettings />))
  await act(async () => {
    await vi.waitFor(() => expect(container?.querySelector('option[value^="builtin:"]')).not.toBeNull())
  })
})

afterEach(async () => {
  await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  useProjectStore.setState(originalProjectState)
  useLocaleStore.setState(originalLocaleState)
  vi.restoreAllMocks()
})

async function openImportDialog(locale: 'en-US' | 'zh-CN' = 'en-US') {
  const trigger = page.getByRole('button', { name: locale === 'zh-CN' ? '导入 Skill…' : 'Import skill…' })
  await act(async () => trigger.click())
  const dialog = page.getByRole('dialog', { name: locale === 'zh-CN' ? '导入 Skill' : 'Import skill' })
  await expect.element(dialog).toBeVisible()
  return dialog
}

async function clickCardMenuItem(displayLabel: string, itemLabel: string, locale: 'en-US' | 'zh-CN' = 'en-US') {
  const menuName = locale === 'zh-CN' ? `「${displayLabel}」更多操作` : `More actions for ${displayLabel}`
  await act(async () => page.getByRole('button', { name: menuName }).click())
  await act(async () => page.getByRole('menuitem', { name: itemLabel, exact: true }).click())
}

describe('writing skill settings', () => {
  it('opens the 580px import dialog without a close ×, inspects a local skill folder, tucks file lists in details, and restores focus on close', async () => {
    const importTrigger = page.getByRole('button', { name: 'Import skill…' })
    const dialog = await openImportDialog('en-US')
    expect(dialog.element().querySelector('.pi-dialog-close')).toBeNull()

    await act(async () => dialog.getByRole('button', { name: 'Choose folder' }).click())
    const card = dialog.getByRole('group', { name: 'Skill to install' })
    await expect.element(card.getByText('scene-voice', { exact: true })).toBeVisible()
    await expect.element(card.getByText(/Bilingual/u)).toBeVisible()
    expect(card.element().textContent).not.toContain('bilingual')
    expect(card.element().textContent).not.toContain('KiB')

    await act(async () => card.getByText('Included files').click())
    await expect.element(card.getByText(/references\/voice\.md/u)).toBeVisible()
    await expect.element(card.getByText(/scripts\/lint\.py/u)).toBeVisible()
    expect(invoke).toHaveBeenCalledWith('skills:pick-local', 'folder')
    await expect.element(dialog.getByRole('button', { name: 'Install', exact: true })).toBeEnabled()

    await act(async () => dialog.getByRole('button', { name: 'Cancel', exact: true }).click())
    await vi.waitFor(() => expect(document.activeElement).toBe(importTrigger.element()))
  })

  it('lists links the skill cites but cannot install while still allowing installation', async () => {
    invoke.mockImplementation(async (channel: string) => channel === 'skills:pick-local'
      ? { success: true, cancelled: false, inspection: { ...localInspection, unbundledReferences: ['FORMS.md', 'image.png'] } }
      : ipcResult(channel))
    const dialog = await openImportDialog('en-US')
    await act(async () => dialog.getByRole('button', { name: 'Choose folder' }).click())
    const card = dialog.getByRole('group', { name: 'Skill to install' })
    await act(async () => card.getByText('Included files').click())
    await expect.element(card.getByText(/AI cannot see them: FORMS\.md, image\.png/u)).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: 'Install', exact: true })).toBeEnabled()

    await act(async () => useLocaleStore.getState().setLocale('zh-CN'))
    await act(async () => page.getByRole('button', { name: '选择文件夹' }).click())
    const zhCard = page.getByRole('group', { name: '待安装的 Skill' })
    await expect.element(zhCard.getByText(/AI 看不到：FORMS\.md、image\.png/u)).toBeVisible()
  })

  it('installs a local candidate by its id after the application confirmation', async () => {
    const dialog = await openImportDialog('en-US')
    await act(async () => dialog.getByRole('button', { name: 'Choose file' }).click())
    await expect.element(dialog.getByRole('group', { name: 'Skill to install' })).toBeVisible()
    await act(async () => dialog.getByRole('button', { name: 'Install', exact: true }).click())
    await act(async () => page.getByRole('dialog', { name: 'Install writing skill' }).getByRole('button', { name: 'Confirm' }).click())
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('skills:install-local', 'candidate-1'))
    expect(invoke).toHaveBeenCalledWith('skills:pick-local', 'file')
    expect(invoke).not.toHaveBeenCalledWith('skills:install-github', expect.anything())
    await vi.waitFor(() => expect(page.getByRole('dialog', { name: 'Import skill' }).query()).toBeNull())
  })

  it('drops the candidate the main process discarded when installation fails', async () => {
    let answerInstall: (result: { success: false; failure: object }) => void = () => {}
    const installRequested = new Promise<void>(requested => {
      invoke.mockImplementation(async (channel: string) => channel === 'skills:install-local'
        ? new Promise(answer => { answerInstall = answer; requested() })
        : ipcResult(channel))
    })
    const dialog = await openImportDialog('en-US')
    await act(async () => dialog.getByRole('button', { name: 'Choose folder' }).click())
    await act(async () => dialog.getByRole('button', { name: 'Install', exact: true }).click())
    await act(async () => page.getByRole('dialog', { name: 'Install writing skill' }).getByRole('button', { name: 'Confirm' }).click())
    await installRequested
    await act(async () => answerInstall({
      success: false,
      failure: { code: 'WRITING_SKILL_REJECTED', note: { key: 'error.writingSkillWriteFailed' } },
    }))

    expect(dialog.getByRole('alert').element()).toHaveTextContent('Not installed: the files could not be written. Check disk space, then choose or inspect the skill again.')
    expect(dialog.getByRole('group', { name: 'Skill to install' }).query()).toBeNull()
    const leave = vi.fn()
    leaveSettings(leave)
    expect(leave).toHaveBeenCalledOnce()
  })

  it('keeps the dialog unchanged when the picker is cancelled and shows main-process errors inside the dialog', async () => {
    invoke.mockImplementation(async (channel: string) => channel === 'skills:pick-local'
      ? { success: true, cancelled: true }
      : ipcResult(channel))
    const dialog = await openImportDialog('en-US')
    await act(async () => dialog.getByRole('button', { name: 'Choose folder' }).click())
    expect(dialog.getByRole('group', { name: 'Skill to install' }).query()).toBeNull()
    expect(dialog.getByRole('alert').query()).toBeNull()

    invoke.mockImplementation(async (channel: string) => channel === 'skills:pick-local'
      ? { success: false, failure: { code: 'WRITING_SKILL_REJECTED', note: { key: 'error.writingSkillSymlink' } } }
      : ipcResult(channel))
    await act(async () => dialog.getByRole('button', { name: 'Choose folder' }).click())
    await expect.element(dialog.getByRole('alert')).toHaveTextContent(/symbolic link/u)
  })

  it('marks an installed skill whose reference files were damaged and keeps it out of stage bindings', async () => {
    invoke.mockImplementation(async (channel: string) => channel === 'skills:list-user'
      ? [{
          name: 'scene-voice',
          baseDir: 'managed://skills/scene-voice',
          filePath: 'managed://skills/scene-voice/SKILL.md',
          content: '---\nname: scene-voice\ndescription: Keep a steady narrative voice\n---\nFollow references/voice.md.',
          bundle: { status: 'damaged' },
        }]
      : ipcResult(channel))
    await act(async () => root?.unmount())
    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))

    const library = page.getByRole('region', { name: 'Skill library' })
    await expect.element(library.getByText('Unavailable: bundled files damaged', { exact: true })).toBeVisible()
    await act(async () => library.getByText('View reason').click())
    await expect.element(library.getByText(/uninstall and import the skill again/u)).toBeVisible()
    expect(container?.querySelector('option[value="user:scene-voice"]')).toBeNull()
  })

  it('inspects a GitHub candidate inside the import dialog before offering installation', async () => {
    const dialog = await openImportDialog('en-US')
    await act(async () => {
      await dialog.getByText('Import from GitHub').click()
      await dialog.getByLabelText('GitHub skill URL').fill('https://github.com/acme/scene-craft')
      await dialog.getByRole('button', { name: 'Inspect', exact: true }).click()
    })
    await expect.element(dialog.getByText('scene-craft', { exact: true })).toBeVisible()
    await expect.element(dialog.getByRole('button', { name: 'Install', exact: true })).toBeEnabled()
    expect(invoke).toHaveBeenCalledWith('skills:inspect-github', 'https://github.com/acme/scene-craft')
  })

  it('uses the application confirmation dialog before installation', async () => {
    const dialog = await openImportDialog('en-US')
    await act(async () => {
      await dialog.getByText('Import from GitHub').click()
      await dialog.getByLabelText('GitHub skill URL').fill('https://github.com/acme/scene-craft')
      await dialog.getByRole('button', { name: 'Inspect', exact: true }).click()
      await dialog.getByRole('button', { name: 'Install', exact: true }).click()
    })
    const confirmDialog = page.getByRole('dialog', { name: 'Install writing skill' })
    await expect.element(confirmDialog).toBeVisible()
    expect(invoke).not.toHaveBeenCalledWith('skills:install-github', expect.anything())
    await act(async () => confirmDialog.getByRole('button', { name: 'Cancel' }).click())
    await vi.waitFor(() => expect(confirmDialog.query()).toBeNull())
  })

  it('shows four project stages and persists one selected skill id', async () => {
    await expect.element(page.getByLabelText('Planning skill')).toBeVisible()
    await expect.element(page.getByLabelText('Chapter drafting skill')).toBeVisible()
    await expect.element(page.getByLabelText('AI review skill')).toBeVisible()
    await expect.element(page.getByLabelText('Revision and pre-final polish skill')).toBeVisible()

    await act(async () => {
      await page.getByLabelText('Revision and pre-final polish skill')
        .selectOptions('builtin:natural-prose-refinement')
    })
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'fs:write-file',
      'C:/novels/skill-project/.ai-novel/writing-skills.json',
      expect.stringContaining('builtin:natural-prose-refinement'),
      'C:/novels/skill-project',
      expect.objectContaining({ projectId: 'skill-project', leaseId: 'skill-project-lease' }),
    ))
  })

  it('uses an English separator when one skill is enabled for multiple stages', async () => {
    await act(async () => {
      await page.getByLabelText('Planning skill').selectOptions('builtin:long-form-continuity')
    })
    await expect.element(page.getByLabelText('Chapter drafting skill')).toBeEnabled()
    await act(async () => {
      await page.getByLabelText('Chapter drafting skill').selectOptions('builtin:long-form-continuity')
    })

    const library = container?.querySelector('section[aria-labelledby="writing-skill-library-title"]')
    await vi.waitFor(() => expect(library?.textContent).toContain('Planning, Chapter drafting'))
    expect(library?.textContent).not.toContain('Planning、Chapter drafting')
  })

  it('localizes bundled skill metadata while preserving its Chinese copy', async () => {
    const library = container?.querySelector('section[aria-labelledby="writing-skill-library-title"]')
    const builtinOptions = () => [...(container?.querySelectorAll('select option') ?? [])]
      .filter(option => (option as HTMLOptionElement).value.startsWith('builtin:'))
      .map(option => option.textContent ?? '')
    const libraryAriaLabels = () => [...(library?.querySelectorAll('[aria-label]') ?? [])]
      .map(element => element.getAttribute('aria-label') ?? '')

    expect(library?.textContent).not.toMatch(/[\u3400-\u9fff]/u)
    expect(builtinOptions().join(' ')).not.toMatch(/[\u3400-\u9fff]/u)
    expect(libraryAriaLabels().join(' ')).not.toMatch(/[\u3400-\u9fff]/u)
    expect(library?.querySelector('button[aria-label="More actions for Natural Prose Refinement"]')).not.toBeNull()
    expect(library?.querySelector('button[aria-label="More actions for 自然语言润色"]')).toBeNull()

    await act(async () => useLocaleStore.getState().setLocale('ja-JP'))

    expect(library?.querySelector('button[aria-label="「自然な文章への推敲」のその他の操作"]')).not.toBeNull()
    expect(library?.querySelector('button[aria-label="「自然语言润色」のその他の操作"]')).toBeNull()

    await act(async () => useLocaleStore.getState().setLocale('zh-CN'))

    expect(library?.textContent).toContain('长篇连续性与场景推进')
    expect(builtinOptions()).toContain('自然语言润色')
    expect(library?.querySelector('button[aria-label="「自然语言润色」更多操作"]')).not.toBeNull()
  })

  it('displays both planning and drafting stages for builtin:long-form-continuity across trilingual library, viewer, forked editor, and import preview', async () => {
    const continuityCard = () => container?.querySelector('li[data-skill-card="builtin:long-form-continuity"]')
    expect(continuityCard()?.textContent).toContain('Best for Planning, Chapter drafting')

    await act(async () => useLocaleStore.getState().setLocale('ja-JP'))
    expect(continuityCard()?.textContent).toContain('設定と計画・章の本文向け')

    await act(async () => useLocaleStore.getState().setLocale('zh-CN'))
    expect(continuityCard()?.textContent).toContain('适合 设定与规划、章节正文')

    await act(async () => {
      await page.getByRole('button', { name: '查看 长篇连续性与场景推进', exact: true }).click()
    })
    const viewer = page.getByRole('dialog')
    await expect.element(viewer).toBeVisible()
    await expect.element(viewer).toHaveTextContent('适合 设定与规划、章节正文')

    await act(async () => {
      await viewer.getByRole('button', { name: '复制并编辑…', exact: true }).click()
    })
    const editor = page.getByRole('dialog')
    await expect.element(editor).toBeVisible()
    const editorTextarea = editor.getByLabelText('SKILL.md 内容').element() as HTMLTextAreaElement
    expect(editorTextarea.value).toContain('stage: "planning, drafting"')
    await expect.element(editor).toHaveTextContent('设定与规划、章节正文')

    await act(async () => {
      await editor.getByRole('button', { name: '取消', exact: true }).click()
    })

    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:pick-local') {
        return {
          success: true,
          cancelled: false,
          inspection: {
            ...localInspection,
            metadata: {
              ...localInspection.metadata,
              name: 'dual-stage-skill',
              stage: 'planning',
              stages: ['planning', 'drafting'],
            },
            suggestedStage: 'planning',
          },
        }
      }
      return ipcResult(channel)
    })

    const importDialog = await openImportDialog('zh-CN')
    await act(async () => importDialog.getByRole('button', { name: '选择文件夹' }).click())
    const candidateCard = importDialog.getByRole('group', { name: '待安装的 Skill' })
    await expect.element(candidateCard).toHaveTextContent('适合 设定与规划、章节正文')
  })

  it('keeps builtin skills listed and shows the error when the project skill folder cannot be checked (#964)', async () => {
    await act(async () => root?.unmount())
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-project') throw new Error('PROJECT_FILE_READ_FAILED')
      return ipcResult(channel)
    })
    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))

    await vi.waitFor(() => expect(container?.querySelector('[role="alert"]')?.textContent).toBeTruthy())
    const library = container?.querySelector('section[aria-labelledby="writing-skill-library-title"]')
    expect(library?.textContent).not.toContain('No skills available')
    expect(container?.querySelector('option[value^="builtin:"]')).not.toBeNull()
  })

  it('removes the project binding of a user skill uninstalled after the first load failed', async () => {
    await act(async () => root?.unmount())
    const bindingFile = 'C:/novels/skill-project/.ai-novel/writing-skills.json'
    let failFirstProjectList = true
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string, target?: string) => {
      if (channel === 'skills:list-user') return [{
        name: 'scene-voice',
        baseDir: 'managed://skills/scene-voice',
        filePath: 'managed://skills/scene-voice/SKILL.md',
        content: '---\nname: scene-voice\ndescription: Keep a steady narrative voice\n---\nKeep the voice steady.',
      }]
      if (channel === 'skills:list-project') {
        if (failFirstProjectList) {
          failFirstProjectList = false
          throw new Error('PROJECT_FILE_READ_FAILED')
        }
        return []
      }
      if (channel === 'fs:check-exists') return target === bindingFile
      if (channel === 'fs:read-file' && target === bindingFile) {
        return { success: true, content: JSON.stringify({ version: 1, bindings: { refinement: 'user:scene-voice' } }) }
      }
      if (channel === 'skills:uninstall-user') return { success: true }
      return ipcResult(channel)
    })
    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('[role="alert"]')?.textContent).toBeTruthy())

    await clickCardMenuItem('scene-voice', 'Uninstall…', 'en-US')
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('skills:uninstall-user', 'scene-voice'))
    const bindingWrites = invoke.mock.calls.filter(([channel, target]) => channel === 'fs:write-file' && target === bindingFile)
    expect(bindingWrites).toHaveLength(1)
    expect(bindingWrites[0][2]).not.toContain('user:scene-voice')
  })

  it('keeps a binding saved for the previous book off the book that opened while the save was in flight', async () => {
    let finishWrite!: () => void
    invoke.mockImplementation(async (channel: string) => channel === 'fs:write-file'
      ? new Promise(resolve => { finishWrite = () => resolve({ success: true }) })
      : ipcResult(channel))
    const drafting = () => container!.querySelector<HTMLSelectElement>('select[aria-label="Chapter drafting skill"]')!
    const skillId = [...drafting().options].map(option => option.value).find(value => value.startsWith('builtin:'))!
    await act(async () => {
      drafting().value = skillId
      drafting().dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => expect(invoke.mock.calls.some(([channel]) => channel === 'fs:write-file')).toBe(true))

    await act(async () => useProjectStore.setState({
      currentProject: { id: 'other-project', name: 'Other project', path: 'C:/novels/other-project', sessionLease: 'other-lease', novelConfig: {} } as never,
    }))
    await act(async () => finishWrite())

    await vi.waitFor(() => expect(drafting().disabled).toBe(false))
    expect(drafting().value).toBe('')
  })

  it('uninstalls a user skill using its disk directory name when frontmatter name differs', async () => {
    await act(async () => root?.unmount())
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-user') return [{
        name: 'legacy-dir',
        baseDir: 'managed://skills/legacy-dir',
        filePath: 'managed://skills/legacy-dir/SKILL.md',
        content: '---\nname: frontmatter-alias\ndescription: Distinct alias\n---\nKeep prose concrete.',
      }]
      if (channel === 'skills:uninstall-user') return { success: true }
      return ipcResult(channel)
    })
    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="More actions for frontmatter-alias"]')).not.toBeNull())

    await clickCardMenuItem('frontmatter-alias', 'Uninstall…', 'en-US')
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('skills:uninstall-user', 'legacy-dir'))
    expect(invoke).not.toHaveBeenCalledWith('skills:uninstall-user', 'frontmatter-alias')
  })

  it('marks a language-mismatched skill as unavailable in the library when a book is open and hides status when compatible (#1442)', async () => {
    await act(async () => root?.unmount())
    useLocaleStore.setState({ locale: 'zh-CN' })
    useProjectStore.setState({
      currentProject: {
        id: 'zh-book',
        name: '中文小说',
        path: 'C:/novels/zh-book',
        sessionLease: 'zh-book-lease',
        novelConfig: { writingLanguage: 'zh-CN' },
      } as never,
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-user') {
        return [
          {
            name: 'english-only',
            baseDir: 'managed://skills/english-only',
            filePath: 'managed://skills/english-only/SKILL.md',
            content: '---\nname: english-only\ndescription: English prose polish\nlanguage: en-US\n---\nPolish English prose.',
          },
          {
            name: 'damaged-en',
            baseDir: 'managed://skills/damaged-en',
            filePath: 'managed://skills/damaged-en/SKILL.md',
            content: '---\nname: damaged-en\ndescription: Damaged English bundle\nlanguage: en-US\n---\nFollow references/voice.md.',
            bundle: { status: 'damaged' },
          },
        ]
      }
      return ipcResult(channel)
    })
    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="「english-only」更多操作"]')).not.toBeNull())

    expect(container?.querySelector('option[value="user:english-only"]')).toBeNull()

    const findCard = (label: string) => {
      const button = container?.querySelector(`button[aria-label="「${label}」更多操作"]`)
      return button?.closest('li') ?? null
    }

    const englishCard = findCard('english-only')!
    expect(englishCard.textContent).toContain('全局库')
    expect(englishCard.textContent).toContain('英文')
    expect(englishCard.textContent).not.toContain('en-US')
    expect(englishCard.querySelector('.skills-card-warn-text')?.textContent).toBe('不能用：与当前作品语言不匹配')
    expect(englishCard.textContent).toContain('目标语言与当前作品写作语言不匹配')

    const damagedCard = findCard('damaged-en')!
    expect(damagedCard.querySelector('.skills-card-warn-text')?.textContent).toBe('不能用：附带文件已损坏')
    expect(damagedCard.textContent).toContain('安装的附带文件缺失或已被改动，请卸载后重新导入；目标语言与当前作品写作语言不匹配')

    await act(async () => useProjectStore.setState({ currentProject: null }))
    await vi.waitFor(() => expect(findCard('english-only')?.querySelector('.skills-card-warn')).toBeNull())
    expect(findCard('english-only')?.textContent).not.toContain('不能用')
    expect(findCard('english-only')?.textContent).not.toContain('兼容')
    expect(findCard('damaged-en')?.querySelector('.skills-card-warn-text')?.textContent).toBe('不能用：附带文件已损坏')
    expect(findCard('damaged-en')?.textContent).not.toContain('目标语言与当前作品写作语言不匹配')
  })

  it('supports drag-and-drop single item inspection via inspectDroppedWritingSkill and rejects multi-file drops', async () => {
    const dialog = await openImportDialog('en-US')
    const dropzone = dialog.element().querySelector<HTMLElement>('[data-testid="skill-dropzone"]')
    expect(dropzone).not.toBeNull()

    const firstFile = new File(['---\nname: one\n---\nOne.'], 'one.md', { type: 'text/markdown' })
    const secondFile = new File(['---\nname: two\n---\nTwo.'], 'two.md', { type: 'text/markdown' })

    const makeDropEvent = (type: string, files: File[]) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          files,
          types: ['Files'],
          dropEffect: 'none',
        },
      })
      return event
    }

    await act(async () => {
      dropzone!.dispatchEvent(makeDropEvent('dragover', [firstFile]))
    })
    expect(dropzone!.getAttribute('data-drag-over')).toBe('true')

    await act(async () => {
      dropzone!.dispatchEvent(makeDropEvent('drop', [firstFile, secondFile]))
    })
    expect(dropzone!.getAttribute('data-drag-over')).toBeNull()
    expect(inspectDroppedWritingSkill).not.toHaveBeenCalled()
    await expect.element(dialog.getByRole('alert')).toHaveTextContent(/Drop one file, archive, or folder at a time/u)

    await act(async () => {
      dropzone!.dispatchEvent(makeDropEvent('drop', [firstFile]))
    })
    expect(inspectDroppedWritingSkill).toHaveBeenCalledWith(firstFile)
    const card = dialog.getByRole('group', { name: 'Skill to install' })
    await expect.element(card.getByText('scene-voice', { exact: true })).toBeVisible()
  })

  it('switches candidate installation between global library and current book, disabling current book when no book is open', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:install-local') {
        return {
          success: true,
          skill: {
            name: 'scene-voice',
            directoryName: 'scene-voice',
            skillId: 'project:scene-voice',
            source: 'project',
            language: 'bilingual',
            compatible: true,
            utf8Bytes: 2048,
          },
        }
      }
      return ipcResult(channel)
    })

    const dialog = await openImportDialog('en-US')
    await act(async () => dialog.getByRole('button', { name: 'Choose folder' }).click())
    await expect.element(dialog.getByRole('button', { name: 'Global library' })).toHaveAttribute('aria-pressed', 'true')
    await act(async () => dialog.getByRole('button', { name: 'Current book' }).click())
    await expect.element(dialog.getByRole('button', { name: 'Current book' })).toHaveAttribute('aria-pressed', 'true')

    await act(async () => dialog.getByRole('button', { name: 'Install', exact: true }).click())
    const confirmDialog = page.getByRole('dialog', { name: 'Install writing skill' })
    await expect.element(confirmDialog).toHaveTextContent(/current book/iu)
    await act(async () => confirmDialog.getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'skills:install-local',
      'candidate-1',
      {
        scope: 'project',
        projectPath: 'C:/novels/skill-project',
        projectSession: {
          projectId: 'skill-project',
          projectPath: 'C:/novels/skill-project',
          leaseId: 'skill-project-lease',
        },
      },
    ))

    await act(async () => useProjectStore.setState({ currentProject: null }))
    const noBookDialog = await openImportDialog('en-US')
    await act(async () => noBookDialog.getByRole('button', { name: 'Choose folder' }).click())
    await expect.element(noBookDialog.getByRole('button', { name: 'Current book' })).toBeDisabled()
    await expect.element(noBookDialog.getByRole('button', { name: 'Global library' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('views stripped builtin skill guidance, tucks raw file in details, forks into live editor with limit warning & compatibility checks, and protects unsaved edits', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:save-custom') {
        return {
          success: true,
          skill: {
            name: 'Natural Prose Refinement (Custom)',
            directoryName: 'Natural Prose Refinement (Custom)',
            skillId: 'project:Natural Prose Refinement (Custom)',
            source: 'project',
            language: 'bilingual',
            compatible: true,
            utf8Bytes: 1800,
          },
        }
      }
      return ipcResult(channel)
    })

    const library = page.getByRole('region', { name: 'Skill library' })
    await expect.element(library.getByText('AI Writing Trace Review', { exact: true })).toBeVisible()

    await act(async () => page.getByRole('button', { name: 'View Natural Prose Refinement' }).click())
    const viewer = page.getByRole('dialog')
    await expect.element(viewer).toBeVisible()
    expect(viewer.element().querySelector('.pi-dialog-close')).toBeNull()
    const guidanceBody = viewer.element().querySelector('.skills-viewer-body')?.textContent ?? ''
    expect(guidanceBody).not.toMatch(/^---/u)
    expect(guidanceBody).toMatch(/避免机械重复|Mechanical repetition/u)

    await act(async () => viewer.getByRole('button', { name: 'Copy & edit…' }).click())
    const editor = page.getByRole('dialog')
    const textarea = editor.getByLabelText('SKILL.md content')
    await expect.element(textarea).toBeVisible()
    const forkedValue = (textarea.element() as HTMLTextAreaElement).value
    expect(forkedValue).toContain('自然语言润色（自定义）')
    expect(forkedValue).toContain('language: "zh-CN"')
    expect(forkedValue).not.toContain('language: "bilingual"')
    expect(editor.element().textContent).not.toContain('KiB')

    await act(async () => {
      await textarea.fill('---\nname: Natural Prose Refinement (Custom)\n---\nUse the read_file tool before revising.')
    })
    await expect.element(editor.getByText(/Requires external tool access/u)).toBeVisible()
    expect(textarea.element().getAttribute('aria-invalid')).toBe('true')
    await expect.element(editor.getByRole('button', { name: 'Save skill' })).toBeDisabled()

    await act(async () => {
      await textarea.fill(`---\nname: Natural Prose Refinement (Custom)\n---\n${'a'.repeat(55 * 1024)}`)
    })
    await expect.element(editor.getByText(/Approaching the length limit/u)).toBeVisible()

    await act(async () => {
      await textarea.fill(`---\nname: Natural Prose Refinement (Custom)\n---\n${'a'.repeat(65 * 1024)}`)
    })
    await expect.element(editor.getByText(/exceeds the length limit/u)).toBeVisible()
    await expect.element(editor.getByRole('button', { name: 'Save skill' })).toBeDisabled()

    const leave = vi.fn()
    leaveSettings(leave)
    expect(leave).not.toHaveBeenCalled()

    await act(async () => {
      await textarea.fill('---\nname: Natural Prose Refinement (Custom)\nstage: refinement\n---\nPrefer concrete action over summary.')
      await editor.getByRole('button', { name: 'Current book' }).click()
      await editor.getByRole('button', { name: 'Save skill' }).click()
    })

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'skills:save-custom',
      expect.objectContaining({
        scope: 'project',
        overwrite: false,
        deduplicateDirectoryName: true,
        projectPath: 'C:/novels/skill-project',
        markdown: expect.stringContaining('Prefer concrete action over summary.'),
      }),
    ))
  })

  it('edits an installed bundled skill in place while keeping its stage binding, and deletes a project-scoped skill after clearing its binding', async () => {
    await act(async () => root?.unmount())
    const bindingFile = 'C:/novels/skill-project/.ai-novel/writing-skills.json'
    let persistedBindings: Record<string, string> = {
      drafting: 'user:bundled-voice',
      review: 'project:book-audit',
    }
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string, target?: string, content?: string) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'bundled-voice',
          baseDir: 'managed://skills/bundled-voice',
          filePath: 'managed://skills/bundled-voice/SKILL.md',
          content: '---\nname: bundled-voice\ndescription: Voice bundle\n---\nFollow references/voice.md.',
          contentSha256: 'c'.repeat(64),
          bundle: { status: 'intact', files: [{ path: 'references/voice.md', content: 'Close third person.' }] },
          bundledFiles: [{ path: 'references/voice.md', content: 'Close third person.' }],
        }]
      }
      if (channel === 'skills:list-project') {
        return [{
          name: 'book-audit',
          baseDir: 'C:/novels/skill-project/.ai-novel/skills/book-audit',
          filePath: 'C:/novels/skill-project/.ai-novel/skills/book-audit/SKILL.md',
          content: '---\nname: book-audit\ndescription: Project review rule\nstage: review\n---\nCheck chapter hooks.',
          bundle: { status: 'intact', files: [] },
        }]
      }
      if (channel === 'fs:check-exists') return target === bindingFile
      if (channel === 'fs:read-file' && target === bindingFile) {
        return { success: true, content: JSON.stringify({ version: 1, bindings: persistedBindings }) }
      }
      if (channel === 'fs:write-file' && target === bindingFile && typeof content === 'string') {
        persistedBindings = (JSON.parse(content) as { bindings: Record<string, string> }).bindings
        return { success: true }
      }
      if (channel === 'skills:save-custom') {
        return {
          success: true,
          skill: {
            name: 'bundled-voice',
            directoryName: 'bundled-voice',
            skillId: 'user:bundled-voice',
            source: 'user',
            language: 'bilingual',
            compatible: true,
            utf8Bytes: 96,
          },
        }
      }
      if (channel === 'skills:uninstall-project') return { success: true }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="More actions for bundled-voice"]')).not.toBeNull())

    await clickCardMenuItem('bundled-voice', 'Edit…', 'en-US')
    const editor = page.getByRole('dialog')
    await expect.element(editor.getByText(/Retained reference files:\s*references\/voice\.md/u)).toBeVisible()
    const textarea = editor.getByLabelText('SKILL.md content')
    await act(async () => {
      await textarea.fill('---\nname: bundled-voice\ndescription: Updated voice bundle\n---\nNo bundled file cited now.')
    })
    await expect.element(editor.getByText(/Unreferenced and dropped on save:\s*references\/voice\.md/u)).toBeVisible()
    await act(async () => {
      await textarea.fill('---\nname: bundled-voice\ndescription: Updated voice bundle\n---\nFollow references/voice.md closely.')
      await editor.getByRole('button', { name: 'Save skill' }).click()
    })

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'skills:save-custom',
      expect.objectContaining({
        scope: 'user',
        overwrite: true,
        directoryName: 'bundled-voice',
        expectedContentSha256: 'c'.repeat(64),
        markdown: expect.stringContaining('Follow references/voice.md closely.'),
      }),
    ))
    const savedOverwritePayload = invoke.mock.calls.find(([channel]) => channel === 'skills:save-custom')?.[1] as { bundledFiles?: unknown } | undefined
    expect(savedOverwritePayload?.bundledFiles).toBeUndefined()
    expect(persistedBindings.drafting).toBe('user:bundled-voice')

    await clickCardMenuItem('book-audit', 'Delete…', 'en-US')
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'skills:uninstall-project',
      {
        name: 'book-audit',
        projectPath: 'C:/novels/skill-project',
        projectSession: {
          projectId: 'skill-project',
          projectPath: 'C:/novels/skill-project',
          leaseId: 'skill-project-lease',
        },
      },
    ))
    expect(persistedBindings.review).toBeUndefined()
    expect(persistedBindings.drafting).toBe('user:bundled-voice')
  })

  it('forbids in-place editing on a damaged bundle while still allowing viewing and uninstalling', async () => {
    await act(async () => root?.unmount())
    invoke.mockImplementation(async (channel: string) => channel === 'skills:list-user'
      ? [{
          name: 'damaged-voice',
          baseDir: 'managed://skills/damaged-voice',
          filePath: 'managed://skills/damaged-voice/SKILL.md',
          content: '---\nname: damaged-voice\ndescription: Damaged bundle\n---\nFollow references/voice.md.',
          bundle: { status: 'damaged' },
        }]
      : ipcResult(channel))
    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="More actions for damaged-voice"]')).not.toBeNull())

    await act(async () => page.getByRole('button', { name: 'More actions for damaged-voice' }).click())
    expect(page.getByRole('menuitem', { name: 'Edit…', exact: true }).query()).toBeNull()
    expect(page.getByRole('menuitem', { name: 'Uninstall…', exact: true }).query()).not.toBeNull()
    await act(async () => page.getByRole('button', { name: 'View damaged-voice' }).click())
    const viewer = page.getByRole('dialog')
    await expect.element(viewer).toBeVisible()
    expect(viewer.getByRole('button', { name: 'Edit…', exact: true }).query()).toBeNull()
  })

  it('hides stale project skills immediately when switching books, closes project viewer, and blocks cross-book overwrite', async () => {
    await act(async () => root?.unmount())
    const pendingBookBResolvers: Array<(entries: unknown[]) => void> = []
    const flushBookBLists = () => {
      for (const resolve of pendingBookBResolvers.splice(0)) {
        resolve([])
      }
    }
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string, projectPath?: string) => {
      if (channel === 'skills:list-project') {
        if (projectPath === 'C:/novels/skill-project') {
          return [{
            name: 'book-a-rule',
            baseDir: 'C:/novels/skill-project/.ai-novel/skills/book-a-rule',
            filePath: 'C:/novels/skill-project/.ai-novel/skills/book-a-rule/SKILL.md',
            content: '---\nname: book-a-rule\ndescription: Only for book A\n---\nKeep book A tone.',
            bundle: { status: 'intact', files: [] },
          }]
        }
        return new Promise(resolve => { pendingBookBResolvers.push(resolve) })
      }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    try {
      await act(async () => root?.render(<SkillSettings />))
      await vi.waitFor(() => expect(container?.querySelector('button[aria-label="More actions for book-a-rule"]')).not.toBeNull())

      await clickCardMenuItem('book-a-rule', 'Edit…', 'en-US')
      await expect.element(page.getByRole('dialog')).toBeVisible()

      await act(async () => useProjectStore.setState({
        currentProject: {
          id: 'book-b',
          name: 'Book B',
          path: 'C:/novels/book-b',
          sessionLease: 'book-b-lease',
          novelConfig: {},
        } as never,
      }))
      expect(page.getByRole('dialog').query()).toBeNull()
      await act(async () => flushBookBLists())

      await act(async () => useProjectStore.setState({
        currentProject: {
          id: 'skill-project',
          name: 'Skill project',
          path: 'C:/novels/skill-project',
          sessionLease: 'skill-project-lease',
          novelConfig: {},
        } as never,
      }))
      await vi.waitFor(() => expect(container?.querySelector('button[aria-label="More actions for book-a-rule"]')).not.toBeNull())
      expect(page.getByRole('dialog').query()).toBeNull()

      await clickCardMenuItem('book-a-rule', 'Edit…', 'en-US')
      const editor = page.getByRole('dialog')
      const textarea = editor.getByLabelText('SKILL.md content')
      await act(async () => {
        await textarea.fill('---\nname: book-a-rule\ndescription: Dirty edit\n---\nEdited while switching books.')
      })

      await act(async () => useProjectStore.setState({
        currentProject: {
          id: 'book-b',
          name: 'Book B',
          path: 'C:/novels/book-b',
          sessionLease: 'book-b-lease-2',
          novelConfig: {},
        } as never,
      }))

      expect(container?.querySelector('button[aria-label="More actions for book-a-rule"]')).toBeNull()
      expect(container?.querySelector('option[value="project:book-a-rule"]')).toBeNull()

      await act(async () => editor.getByRole('button', { name: 'Save skill' }).click())
      expect(invoke).not.toHaveBeenCalledWith('skills:save-custom', expect.anything())
      await expect.element(editor.getByText(/open book changed/iu)).toBeVisible()
    } finally {
      flushBookBLists()
    }
  })

  it('closes the editor and keeps controls busy during post-save refresh, surfacing toast error if reload throws', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
    await act(async () => root?.unmount())
    const bindingFile = 'C:/novels/skill-project/.ai-novel/writing-skills.json'
    let failBindingsAfterSave = false
    let holdPostSaveReload = false
    let releaseReload: (() => void) | null = null
    let savedMarkdown = '---\nname: existing-guide\ndescription: Original\n---\nOriginal guidance.'
    invoke.mockImplementation(async (channel: string, target?: string) => {
      if (channel === 'skills:list-user') {
        if (holdPostSaveReload) {
          await new Promise<void>((resolve) => {
            releaseReload = resolve
          })
        }
        return [{
          name: 'existing-guide',
          baseDir: 'managed://skills/existing-guide',
          filePath: 'managed://skills/existing-guide/SKILL.md',
          content: savedMarkdown,
        }]
      }
      if (channel === 'skills:save-custom') {
        return {
          success: true,
          skill: {
            name: 'existing-guide',
            directoryName: 'existing-guide',
            skillId: 'user:existing-guide',
            source: 'user',
            language: 'bilingual',
            compatible: true,
            utf8Bytes: 120,
          },
        }
      }
      if (channel === 'fs:check-exists' && target === bindingFile) return failBindingsAfterSave
      if (channel === 'fs:read-file' && target === bindingFile && failBindingsAfterSave) {
        return { success: true, content: '{not-valid-json' }
      }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="More actions for existing-guide"]')).not.toBeNull())

    await clickCardMenuItem('existing-guide', 'Edit…', 'en-US')
    const firstEditor = page.getByRole('dialog')
    await act(async () => {
      await firstEditor.getByLabelText('SKILL.md content').fill('---\nname: existing-guide\ndescription: Updated\n---\nUpdated guidance.')
    })
    savedMarkdown = '---\nname: existing-guide\ndescription: Updated\n---\nUpdated guidance.'
    holdPostSaveReload = true

    await act(async () => firstEditor.getByRole('button', { name: 'Save skill' }).click())
    await vi.waitFor(() => expect(page.getByRole('dialog').query()).toBeNull())
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="View existing-guide"]')?.disabled).toBe(true)
    expect(container?.querySelector<HTMLSelectElement>('select[aria-label="Planning skill"]')?.disabled).toBe(true)

    holdPostSaveReload = false
    await act(async () => releaseReload?.())
    await vi.waitFor(() => expect(container?.querySelector<HTMLButtonElement>('button[aria-label="View existing-guide"]')?.disabled).toBe(false))

    await clickCardMenuItem('existing-guide', 'Edit…', 'en-US')
    const reopenedTextarea = page.getByRole('dialog').getByLabelText('SKILL.md content').element() as HTMLTextAreaElement
    expect(reopenedTextarea.value).toContain('Updated guidance.')
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click())
    await vi.waitFor(() => expect(page.getByRole('dialog').query()).toBeNull())

    failBindingsAfterSave = true
    await act(async () => page.getByRole('button', { name: 'New skill…' }).click())
    const editor = page.getByRole('dialog')
    await expect.element(editor).toBeVisible()
    await act(async () => editor.getByRole('button', { name: 'Save skill' }).click())

    await vi.waitFor(() => expect(page.getByRole('dialog').query()).toBeNull())
    await vi.waitFor(() => expect(errorToast).toHaveBeenCalledWith(
      'Skill saved, but refreshing the list failed. The writing Skill binding file is damaged.',
    ))
  })

  it('keeps stage bindings intact when deletion fails, clears bindings after uninstall succeeds even if reload throws, and reports titledFailure via toast on a corrupted binding file', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
    const retryToast = vi.spyOn(actionToast, 'show').mockImplementation(() => () => {})
    await act(async () => root?.unmount())
    const bindingFile = 'C:/novels/skill-project/.ai-novel/writing-skills.json'
    let persistedContent = JSON.stringify({ version: 1, bindings: { review: 'project:book-audit' } })
    let uninstallProjectSucceeds = false
    let failProjectListOnReload = false
    let projectSkillDeleted = false
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string, target?: string, content?: string) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'user-voice',
          baseDir: 'managed://skills/user-voice',
          filePath: 'managed://skills/user-voice/SKILL.md',
          content: '---\nname: user-voice\ndescription: User voice\n---\nKeep voice steady.',
        }]
      }
      if (channel === 'skills:list-project') {
        if (failProjectListOnReload) {
          failProjectListOnReload = false
          throw new Error('PROJECT_FILE_READ_FAILED')
        }
        return projectSkillDeleted
          ? []
          : [{
              name: 'book-audit',
              baseDir: 'C:/novels/skill-project/.ai-novel/skills/book-audit',
              filePath: 'C:/novels/skill-project/.ai-novel/skills/book-audit/SKILL.md',
              content: '---\nname: book-audit\ndescription: Project review rule\nstage: review\n---\nCheck chapter hooks.',
              bundle: { status: 'intact', files: [] },
            }]
      }
      if (channel === 'fs:check-exists') return target === bindingFile
      if (channel === 'fs:read-file' && target === bindingFile) {
        return { success: true, content: persistedContent }
      }
      if (channel === 'fs:write-file' && target === bindingFile && typeof content === 'string') {
        persistedContent = content
        return { success: true }
      }
      if (channel === 'skills:uninstall-project') {
        if (!uninstallProjectSucceeds) {
          return { success: false, failure: { code: 'WRITING_SKILL_REJECTED', note: { key: 'error.writingSkillWriteFailed' } } }
        }
        projectSkillDeleted = true
        return { success: true }
      }
      if (channel === 'skills:uninstall-user') return { success: true }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    const reviewSelect = () => container!.querySelector<HTMLSelectElement>('select[aria-label="AI review skill"]')!
    await vi.waitFor(() => expect(reviewSelect().value).toBe('project:book-audit'))

    await clickCardMenuItem('book-audit', 'Delete…', 'en-US')
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(retryToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      actions: [expect.objectContaining({ label: 'Retry' })],
    })))
    expect(reviewSelect().value).toBe('project:book-audit')
    expect(JSON.parse(persistedContent)).toEqual({
      version: 1,
      bindings: { review: 'project:book-audit' },
    })

    uninstallProjectSucceeds = true
    failProjectListOnReload = true
    await clickCardMenuItem('book-audit', 'Delete…', 'en-US')
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(reviewSelect().value).toBe(''))
    expect(JSON.parse(persistedContent)).toEqual({ version: 1, bindings: {} })
    await vi.waitFor(() => expect(errorToast).toHaveBeenCalledWith(expect.stringMatching(/Skill deleted, but refreshing the list failed\./u)))

    persistedContent = '{corrupted-json'
    await clickCardMenuItem('user-voice', 'Uninstall…', 'en-US')
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('skills:uninstall-user', 'user-voice'))
    await vi.waitFor(() => expect(errorToast).toHaveBeenCalledWith(
      'Skill uninstalled, but clearing stage bindings failed. The writing Skill binding file is damaged.',
    ))
  })

  it('migrates legacy frontmatter-alias bindings to canonical directory IDs on in-place rename and requires confirmation before saving a language-mismatched bound skill', async () => {
    await act(async () => root?.unmount())
    const bindingFile = 'C:/novels/skill-project/.ai-novel/writing-skills.json'
    let currentFrontmatterName = 'frontmatter-alias'
    let currentSkillLanguage = 'bilingual'
    let persistedBindings: Record<string, string> = { drafting: 'user:frontmatter-alias' }
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string, target?: string, content?: string) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'legacy-dir',
          baseDir: 'managed://skills/legacy-dir',
          filePath: 'managed://skills/legacy-dir/SKILL.md',
          content: `---\nname: "${currentFrontmatterName}"\ndescription: Legacy bound skill\nlanguage: ${currentSkillLanguage}\n---\nKeep prose concrete.`,
        }]
      }
      if (channel === 'fs:check-exists') return target === bindingFile
      if (channel === 'fs:read-file' && target === bindingFile) {
        return { success: true, content: JSON.stringify({ version: 1, bindings: persistedBindings }) }
      }
      if (channel === 'fs:write-file' && target === bindingFile && typeof content === 'string') {
        persistedBindings = (JSON.parse(content) as { bindings: Record<string, string> }).bindings
        return { success: true }
      }
      if (channel === 'skills:save-custom' && target && typeof target === 'object') {
        const request = target as { markdown: string }
        currentFrontmatterName = 'renamed-voice'
        currentSkillLanguage = request.markdown.includes('language: en-US') ? 'en-US' : 'bilingual'
        return {
          success: true,
          skill: {
            name: 'renamed-voice',
            directoryName: 'legacy-dir',
            skillId: 'user:legacy-dir',
            source: 'user',
            language: currentSkillLanguage,
            compatible: true,
            utf8Bytes: 128,
          },
        }
      }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    const draftingSelect = () => container!.querySelector<HTMLSelectElement>('select[aria-label="Chapter drafting skill"]')!
    await vi.waitFor(() => expect(draftingSelect().value).toBe('user:legacy-dir'))

    await clickCardMenuItem('frontmatter-alias', 'Edit…', 'en-US')
    const editor = page.getByRole('dialog', { name: 'Edit “frontmatter-alias”' })
    const textarea = editor.getByLabelText('SKILL.md content')
    await act(async () => {
      await textarea.fill('---\nname: "renamed-voice"\nlanguage: en-US\n---\nKeep prose concrete.')
    })
    await expect.element(editor.getByText(/Mismatches current book language/u)).toBeVisible()

    await act(async () => editor.getByRole('button', { name: 'Save skill' }).click())
    const confirmDialog = page.getByRole('dialog', { name: 'Stage bindings will become invalid' })
    await expect.element(confirmDialog).toBeVisible()
    await expect.element(confirmDialog.getByText(/Chapter drafting/u)).toBeVisible()
    await act(async () => confirmDialog.getByRole('button', { name: 'Keep editing' }).click())
    await vi.waitFor(() => expect(confirmDialog.query()).toBeNull())
    expect(invoke).not.toHaveBeenCalledWith('skills:save-custom', expect.anything())
    await expect.element(editor).toBeVisible()

    await act(async () => {
      await textarea.fill('---\nname: "renamed-voice"\nlanguage: bilingual\n---\nKeep prose concrete.')
      await editor.getByRole('button', { name: 'Save skill' }).click()
    })

    await vi.waitFor(() => expect(persistedBindings.drafting).toBe('user:legacy-dir'))
    await vi.waitFor(() => expect(draftingSelect().value).toBe('user:legacy-dir'))
    expect(page.getByRole('alert', { name: 'Chapter drafting invalid binding' }).query()).toBeNull()

    await clickCardMenuItem('renamed-voice', 'Edit…', 'en-US')
    const secondEditor = page.getByRole('dialog', { name: 'Edit “renamed-voice”' })
    await act(async () => {
      await secondEditor.getByLabelText('SKILL.md content').fill('---\nname: "renamed-voice"\nlanguage: en-US\n---\nKeep prose concrete.')
      await secondEditor.getByRole('button', { name: 'Save skill' }).click()
    })
    const secondConfirm = page.getByRole('dialog', { name: 'Stage bindings will become invalid' })
    await expect.element(secondConfirm).toBeVisible()
    await act(async () => secondConfirm.getByRole('button', { name: 'Save anyway' }).click())

    await vi.waitFor(() => expect(secondEditor.query()).toBeNull())
    await expect.element(page.getByRole('alert', { name: 'Chapter drafting invalid binding' })).toBeVisible()
  })

  it('passes expectedContentSha256 on in-place edits and keeps the editor open with an error when the skill changed on disk (C5)', async () => {
    await act(async () => root?.unmount())
    const initialContent = '---\nname: external-race\ndescription: Guarded\n---\nOriginal text.'
    const initialSha256 = 'd'.repeat(64)
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'external-race',
          baseDir: 'managed://skills/external-race',
          filePath: 'managed://skills/external-race/SKILL.md',
          content: initialContent,
          contentSha256: initialSha256,
          bundle: { status: 'intact', files: [] },
        }]
      }
      if (channel === 'skills:save-custom') {
        return {
          success: false,
          failure: { code: 'WRITING_SKILL_REJECTED', note: { key: 'error.writingSkillChangedExternally' } },
        }
      }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="More actions for external-race"]')).not.toBeNull())

    await clickCardMenuItem('external-race', 'Edit…', 'en-US')
    const editor = page.getByRole('dialog')
    await act(async () => {
      await editor.getByLabelText('SKILL.md content').fill('---\nname: external-race\ndescription: Guarded\n---\nStale local edit.')
      await editor.getByRole('button', { name: 'Save skill' }).click()
    })

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'skills:save-custom',
      expect.objectContaining({
        scope: 'user',
        overwrite: true,
        directoryName: 'external-race',
        expectedContentSha256: initialSha256,
      }),
    ))
    await expect.element(editor).toBeVisible()
    await expect.element(editor.getByText('This skill was modified or deleted on disk. Reload and try again.')).toBeVisible()
  })

  it('invalidates a previously inspected GitHub candidate when the URL input changes', async () => {
    const urlA = 'https://github.com/example/skills/blob/main/skill-a/SKILL.md'
    const urlB = 'https://github.com/example/skills/blob/main/skill-b/SKILL.md'
    const inspectedUrls: string[] = []
    invoke.mockImplementation(async (channel: string, arg?: unknown) => {
      if (channel === 'skills:inspect-github' && typeof arg === 'string') {
        inspectedUrls.push(arg)
        return {
          success: true,
          inspection: {
            sourceUrl: arg,
            resolvedRawUrl: arg,
            metadata: { name: arg === urlA ? 'skill-a' : 'skill-b', description: 'Remote skill', language: 'bilingual' },
            suggestedStage: 'review',
            compatible: true,
            reasons: [],
            bundledFiles: [],
            utf8Bytes: 120,
          },
        }
      }
      return ipcResult(channel)
    })

    await act(async () => page.getByRole('button', { name: 'Import skill…' }).click())
    const dialog = page.getByRole('dialog', { name: 'Import skill' })
    await act(async () => dialog.getByText('Import from GitHub', { exact: true }).click())
    const urlInput = dialog.getByLabelText('GitHub skill URL')
    const installButton = dialog.getByRole('button', { name: 'Install', exact: true })

    await act(async () => { await urlInput.fill(urlA) })
    await act(async () => dialog.getByRole('button', { name: 'Inspect', exact: true }).click())
    await expect.element(dialog.getByText('skill-a')).toBeVisible()
    await expect.element(installButton).toBeEnabled()

    await act(async () => { await urlInput.fill(urlB) })
    await expect.element(installButton).toBeDisabled()
    expect(dialog.getByText('skill-a').query()).toBeNull()
    expect(invoke).not.toHaveBeenCalledWith('skills:install-github', expect.anything(), expect.anything())
    expect(inspectedUrls).toEqual([urlA])
  })

  it('restores keyboard focus to openers on Escape, Cancel, successful install after busy clears, and viewer-to-editor return', async () => {
    let releaseReload: (() => void) | null = null
    let holdReload = false
    invoke.mockImplementation(async (channel: string, arg?: unknown) => {
      if (channel === 'skills:list-user') {
        if (holdReload) {
          holdReload = false
          await new Promise<void>(resolve => { releaseReload = resolve })
        }
        return []
      }
      if (channel === 'skills:inspect-github' && typeof arg === 'string') {
        return {
          success: true,
          inspection: {
            sourceUrl: arg,
            resolvedRawUrl: arg,
            metadata: { name: 'focus-skill', description: 'Remote skill', language: 'bilingual' },
            suggestedStage: 'review',
            compatible: true,
            reasons: [],
            bundledFiles: [],
            utf8Bytes: 120,
          },
        }
      }
      if (channel === 'skills:install-github') return { success: true }
      return ipcResult(channel)
    })

    const importTrigger = page.getByRole('button', { name: 'Import skill…' })
    await act(async () => { (importTrigger.element() as HTMLButtonElement).focus() })
    await act(async () => importTrigger.click())
    await expect.element(page.getByRole('dialog', { name: 'Import skill' })).toBeVisible()
    await act(async () => userEvent.keyboard('{Escape}'))
    await vi.waitFor(() => expect(document.activeElement).toBe(importTrigger.element()))

    await act(async () => importTrigger.click())
    await act(async () => page.getByRole('dialog', { name: 'Import skill' }).getByRole('button', { name: 'Cancel' }).click())
    await vi.waitFor(() => expect(document.activeElement).toBe(importTrigger.element()))

    await act(async () => importTrigger.click())
    const importDialog = page.getByRole('dialog', { name: 'Import skill' })
    await act(async () => importDialog.getByText('Import from GitHub', { exact: true }).click())
    await act(async () => {
      await importDialog.getByLabelText('GitHub skill URL').fill('https://github.com/example/skills/blob/main/focus-skill/SKILL.md')
    })
    await act(async () => importDialog.getByRole('button', { name: 'Inspect', exact: true }).click())
    await expect.element(importDialog.getByText('focus-skill')).toBeVisible()
    holdReload = true
    await act(async () => importDialog.getByRole('button', { name: 'Install', exact: true }).click())
    await act(async () => page.getByRole('dialog', { name: 'Install writing skill' }).getByRole('button', { name: 'Confirm' }).click())
    await vi.waitFor(() => expect(page.getByRole('dialog').query()).toBeNull())
    expect((importTrigger.element() as HTMLButtonElement).disabled).toBe(true)
    await act(async () => releaseReload?.())
    await vi.waitFor(() => expect((importTrigger.element() as HTMLButtonElement).disabled).toBe(false))
    await vi.waitFor(() => expect(document.activeElement).toBe(importTrigger.element()))

    const externalFocusTarget = document.createElement('button')
    externalFocusTarget.type = 'button'
    externalFocusTarget.textContent = 'External control'
    container!.append(externalFocusTarget)
    try {
      await act(async () => importTrigger.click())
      const secondImport = page.getByRole('dialog', { name: 'Import skill' })
      await act(async () => secondImport.getByText('Import from GitHub', { exact: true }).click())
      await act(async () => {
        await secondImport.getByLabelText('GitHub skill URL').fill('https://github.com/example/skills/blob/main/focus-skill/SKILL.md')
      })
      await act(async () => secondImport.getByRole('button', { name: 'Inspect', exact: true }).click())
      await expect.element(secondImport.getByText('focus-skill')).toBeVisible()
      holdReload = true
      await act(async () => secondImport.getByRole('button', { name: 'Install', exact: true }).click())
      await act(async () => page.getByRole('dialog', { name: 'Install writing skill' }).getByRole('button', { name: 'Confirm' }).click())
      await vi.waitFor(() => expect(page.getByRole('dialog').query()).toBeNull())
      await act(async () => { externalFocusTarget.focus() })
      expect(document.activeElement).toBe(externalFocusTarget)
      await act(async () => releaseReload?.())
      await vi.waitFor(() => expect((importTrigger.element() as HTMLButtonElement).disabled).toBe(false))
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(document.activeElement).toBe(externalFocusTarget)
    } finally {
      externalFocusTarget.remove()
    }

    const viewButton = page.getByRole('button', { name: 'View Natural Prose Refinement' })
    await act(async () => { (viewButton.element() as HTMLButtonElement).focus() })
    await act(async () => viewButton.click())
    const viewer = page.getByRole('dialog', { name: 'Natural Prose Refinement' })
    await expect.element(viewer).toBeVisible()
    await act(async () => viewer.getByRole('button', { name: 'Copy & edit…' }).click())
    const editor = page.getByRole('dialog', { name: 'Copy and edit writing skill' })
    await expect.element(editor).toBeVisible()
    await act(async () => editor.getByRole('button', { name: 'Cancel' }).click())
    await vi.waitFor(() => expect(document.activeElement).toBe(viewButton.element()))
  })

  it('guards Retry on failed skill-library load against concurrent clicks and unhandled rejections', async () => {
    await act(async () => root?.unmount())
    const unhandled: unknown[] = []
    const onUnhandled = (event: PromiseRejectionEvent) => { unhandled.push(event.reason) }
    window.addEventListener('unhandledrejection', onUnhandled)

    let releaseRetry: (() => void) | null = null
    let projectListCalls = 0
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-project') {
        projectListCalls += 1
        if (projectListCalls === 1) throw new Error('PROJECT_FILE_READ_FAILED')
        await new Promise<void>(resolve => { releaseRetry = resolve })
        throw new Error('PROJECT_FILE_READ_FAILED')
      }
      return ipcResult(channel)
    })

    try {
      root = createRoot(container!)
      await act(async () => root?.render(<SkillSettings />))
      const retryButton = page.getByRole('button', { name: 'Retry', exact: true })
      await expect.element(retryButton).toBeVisible()

      await act(async () => { (retryButton.element() as HTMLButtonElement).click() })
      await vi.waitFor(() => expect((retryButton.element() as HTMLButtonElement).disabled).toBe(true))
      await act(async () => { (retryButton.element() as HTMLButtonElement).click() })
      expect(projectListCalls).toBe(2)

      await act(async () => releaseRetry?.())
      await vi.waitFor(() => expect((retryButton.element() as HTMLButtonElement).disabled).toBe(false))
      expect(container?.querySelector('[role="alert"]')).not.toBeNull()
      expect(unhandled).toEqual([])
    } finally {
      window.removeEventListener('unhandledrejection', onUnhandled)
    }
  })

  it('renders incompatible skill summary text in muted ink instead of warning color', async () => {
    await act(async () => root?.unmount())
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'script-skill',
          baseDir: 'managed://skills/script-skill',
          filePath: 'managed://skills/script-skill/SKILL.md',
          content: '---\nname: script-skill\ndescription: Uses scripts\ntools: bash\n---\nRun scripts.',
          bundle: { status: 'intact', files: [] },
        }]
      }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    const warnNode = await vi.waitFor(() => {
      const node = container?.querySelector<HTMLElement>('.skills-card-warn-text')
      if (!node) throw new Error('missing incompatible summary')
      return node
    })
    const probe = document.createElement('span')
    probe.style.color = 'var(--ink-3)'
    container!.append(probe)
    expect(getComputedStyle(warnNode).color).toBe(getComputedStyle(probe).color)
    probe.remove()
  })

  it('dismisses binding and uninstall retry toasts when SkillSettings unmounts', async () => {
    await act(async () => root?.unmount())
    const dismissBinding = vi.fn()
    const dismissUninstall = vi.fn()
    const showSpy = vi.spyOn(actionToast, 'show')
      .mockReturnValueOnce(dismissBinding)
      .mockReturnValueOnce(dismissUninstall)

    invoke.mockClear()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'custom-voice',
          baseDir: 'managed://skills/custom-voice',
          filePath: 'managed://skills/custom-voice/SKILL.md',
          content: '---\nname: custom-voice\ndescription: Custom voice\nlanguage: bilingual\n---\nKeep rhythm tight.',
          bundle: { status: 'intact', files: [] },
        }]
      }
      if (channel === 'fs:write-file') throw new Error('DISK_WRITE_FAILED')
      if (channel === 'skills:uninstall-user') return { success: false, error: 'UNINSTALL_LOCKED' }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('option[value="user:custom-voice"]')).not.toBeNull())

    const draftingSelect = page.getByRole('combobox', { name: 'Drafting' })
    await act(async () => draftingSelect.selectOptions('user:custom-voice'))
    await vi.waitFor(() => expect(showSpy).toHaveBeenCalledTimes(1))

    await clickCardMenuItem('custom-voice', 'Uninstall…', 'en-US')
    const confirmDialog = page.getByRole('dialog', { name: 'Uninstall writing skill' })
    await expect.element(confirmDialog).toBeVisible()
    await act(async () => confirmDialog.getByRole('button', { name: 'Confirm' }).click())
    await vi.waitFor(() => expect(showSpy).toHaveBeenCalledTimes(2))

    expect(dismissBinding).not.toHaveBeenCalled()
    expect(dismissUninstall).not.toHaveBeenCalled()

    await act(async () => root?.unmount())
    root = undefined
    expect(dismissBinding).toHaveBeenCalledTimes(1)
    expect(dismissUninstall).toHaveBeenCalledTimes(1)
  })

  it('defers retry toast clicks while another SkillSettings operation is busy and skips late retry toasts after unmount', async () => {
    await act(async () => root?.unmount())
    const capturedRetries: Array<() => void | Promise<void>> = []
    const showSpy = vi.spyOn(actionToast, 'show').mockImplementation(options => {
      if (options.actions?.[0]?.onClick) capturedRetries.push(options.actions[0].onClick)
      return () => {}
    })

    let writeCalls = 0
    let releaseSecondWrite: (() => void) | null = null
    let rejectLateWrite: ((err: Error) => void) | null = null
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'custom-voice',
          baseDir: 'managed://skills/custom-voice',
          filePath: 'managed://skills/custom-voice/SKILL.md',
          content: '---\nname: custom-voice\ndescription: Custom voice\nlanguage: bilingual\n---\nKeep rhythm tight.',
          bundle: { status: 'intact', files: [] },
        }]
      }
      if (channel === 'fs:write-file') {
        writeCalls += 1
        if (writeCalls === 1) throw new Error('DISK_WRITE_FAILED')
        if (writeCalls === 2) {
          await new Promise<void>(resolve => { releaseSecondWrite = resolve })
          return { success: true }
        }
        if (writeCalls === 3) return { success: true }
        await new Promise<void>((_, reject) => { rejectLateWrite = reject })
        return { success: true }
      }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('option[value="user:custom-voice"]')).not.toBeNull())

    const draftingSelect = page.getByRole('combobox', { name: 'Drafting' })
    const reviewSelect = page.getByRole('combobox', { name: 'Review' })
    await act(async () => draftingSelect.selectOptions('user:custom-voice'))
    await vi.waitFor(() => expect(capturedRetries).toHaveLength(1))

    await act(async () => reviewSelect.selectOptions('user:custom-voice'))
    await vi.waitFor(() => expect(writeCalls).toBe(2))
    expect((draftingSelect.element() as HTMLSelectElement).disabled).toBe(true)

    await act(async () => { void capturedRetries[0]?.() })
    expect(writeCalls).toBe(2)
    expect((draftingSelect.element() as HTMLSelectElement).disabled).toBe(true)

    await act(async () => releaseSecondWrite?.())
    await vi.waitFor(() => expect(writeCalls).toBe(3))
    await vi.waitFor(() => expect((draftingSelect.element() as HTMLSelectElement).disabled).toBe(false))

    const errorToastSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})
    await act(async () => draftingSelect.selectOptions(''))
    await vi.waitFor(() => expect(writeCalls).toBe(4))
    await act(async () => root?.unmount())
    root = undefined
    await act(async () => { rejectLateWrite?.(new Error('LATE_DISK_ERROR')) })
    expect(showSpy).toHaveBeenCalledTimes(1)
    expect(errorToastSpy).toHaveBeenCalledTimes(1)
  })

  it('queues multiple busy retries in FIFO order and blocks binding retry after switching books', async () => {
    await act(async () => root?.unmount())
    const capturedRetries: Array<() => void | Promise<void>> = []
    vi.spyOn(actionToast, 'show').mockImplementation(options => {
      if (options.actions?.[0]?.onClick) capturedRetries.push(options.actions[0].onClick)
      return () => {}
    })
    const errorToastSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})

    let writeCalls = 0
    let releaseBlocker: (() => void) | null = null
    let persistedBindingsJson = ''
    const savedPaths: string[] = []
    const savedStages: string[] = []
    const recordSavedStage = (rawContent: unknown) => {
      const previous = persistedBindingsJson ? JSON.parse(persistedBindingsJson) as { bindings?: Record<string, string> } : {}
      const next = JSON.parse(String(rawContent)) as { bindings?: Record<string, string> }
      const added = Object.keys(next.bindings ?? {}).find(stage => !(stage in (previous.bindings ?? {})))
      if (added) savedStages.push(added)
      persistedBindingsJson = String(rawContent)
    }
    invoke.mockClear()
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'skills:list-user') {
        return [{
          name: 'custom-voice',
          baseDir: 'managed://skills/custom-voice',
          filePath: 'managed://skills/custom-voice/SKILL.md',
          content: '---\nname: custom-voice\ndescription: Custom voice\nlanguage: bilingual\n---\nKeep rhythm tight.',
          bundle: { status: 'intact', files: [] },
        }]
      }
      if (channel === 'fs:read-file' && persistedBindingsJson) {
        return { success: true, content: persistedBindingsJson }
      }
      if (channel === 'fs:write-file') {
        writeCalls += 1
        if (writeCalls <= 2) throw new Error('DISK_WRITE_FAILED')
        if (writeCalls === 3) {
          await new Promise<void>(resolve => { releaseBlocker = resolve })
          savedPaths.push(String(args[0]))
          recordSavedStage(args[1])
          return { success: true }
        }
        savedPaths.push(String(args[0]))
        recordSavedStage(args[1])
        return { success: true }
      }
      return ipcResult(channel)
    })

    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))
    await vi.waitFor(() => expect(container?.querySelector('option[value="user:custom-voice"]')).not.toBeNull())

    const draftingSelect = page.getByRole('combobox', { name: 'Drafting' })
    const reviewSelect = page.getByRole('combobox', { name: 'Review' })
    const revisionSelect = page.getByRole('combobox', { name: 'Revision' })

    await act(async () => draftingSelect.selectOptions('user:custom-voice'))
    await act(async () => reviewSelect.selectOptions('user:custom-voice'))
    await vi.waitFor(() => expect(capturedRetries).toHaveLength(2))

    await act(async () => revisionSelect.selectOptions('user:custom-voice'))
    await vi.waitFor(() => expect(writeCalls).toBe(3))

    await act(async () => {
      void capturedRetries[0]?.()
      void capturedRetries[1]?.()
    })
    expect(writeCalls).toBe(3)

    await act(async () => releaseBlocker?.())
    await vi.waitFor(() => expect(writeCalls).toBe(5))
    expect(savedPaths).toHaveLength(3)
    expect(savedStages).toEqual(['refinement', 'drafting', 'review'])

    useProjectStore.setState({
      currentProject: {
        id: 'other-book',
        name: 'Other book',
        path: 'C:/novels/other-book',
        sessionLease: 'other-book-lease',
        novelConfig: {},
      } as never,
    })
    await act(async () => { void capturedRetries[0]?.() })
    expect(writeCalls).toBe(5)
    expect(errorToastSpy).toHaveBeenCalled()
  })
})
