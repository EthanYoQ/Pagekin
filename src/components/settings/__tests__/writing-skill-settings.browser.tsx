import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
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

describe('writing skill settings', () => {
  it('inspects a local skill folder picked in the main process and lists what it merges and skips', async () => {
    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    const card = page.getByRole('group', { name: 'Skill to install' })
    await expect.element(card.getByText('scene-voice', { exact: true })).toBeVisible()
    await expect.element(card.getByText(/references\/voice\.md/u)).toBeVisible()
    await expect.element(card.getByText(/scripts\/lint\.py/u)).toBeVisible()
    expect(invoke).toHaveBeenCalledWith('skills:pick-local', 'folder')
    await expect.element(page.getByRole('button', { name: 'Confirm install' })).toBeEnabled()
  })

  it('lists links the skill cites but cannot install while still allowing installation', async () => {
    invoke.mockImplementation(async (channel: string) => channel === 'skills:pick-local'
      ? { success: true, cancelled: false, inspection: { ...localInspection, unbundledReferences: ['FORMS.md', 'image.png'] } }
      : ipcResult(channel))
    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    const card = page.getByRole('group', { name: 'Skill to install' })
    await expect.element(card.getByText(/the model cannot see them: FORMS\.md, image\.png/u)).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Confirm install' })).toBeEnabled()

    useLocaleStore.setState({ locale: 'zh-CN' })
    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    await expect.element(page.getByRole('group', { name: '待安装的 Skill' })
      .getByText('SKILL.md 引用了这些文件，但它们不会随 Skill 安装，模型看不到：FORMS.md、image.png')).toBeVisible()
  })

  it('installs a local candidate by its id after the application confirmation', async () => {
    await act(async () => page.getByRole('button', { name: 'Choose file' }).click())
    await expect.element(page.getByRole('group', { name: 'Skill to install' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: 'Confirm install' }).click())
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('skills:install-local', 'candidate-1'))
    expect(invoke).toHaveBeenCalledWith('skills:pick-local', 'file')
    expect(invoke).not.toHaveBeenCalledWith('skills:install-github', expect.anything())
    await vi.waitFor(() => expect(page.getByRole('group', { name: 'Skill to install' }).query()).toBeNull())
  })

  it('drops the candidate the main process discarded when installation fails', async () => {
    let answerInstall: (result: { success: false; failure: object }) => void = () => {}
    const installRequested = new Promise<void>(requested => {
      invoke.mockImplementation(async (channel: string) => channel === 'skills:install-local'
        ? new Promise(answer => { answerInstall = answer; requested() })
        : ipcResult(channel))
    })
    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    await act(async () => page.getByRole('button', { name: 'Confirm install' }).click())
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())
    await installRequested
    await act(async () => answerInstall({
      success: false,
      failure: { code: 'WRITING_SKILL_REJECTED', note: { key: 'error.writingSkillWriteFailed' } },
    }))

    expect(page.getByRole('alert').element()).toHaveTextContent('Not installed: the files could not be written. Check disk space, then choose or inspect the skill again.')
    expect(page.getByRole('group', { name: 'Skill to install' }).query()).toBeNull()
    const leave = vi.fn()
    leaveSettings(leave)
    expect(leave).toHaveBeenCalledOnce()
  })

  it('keeps the page unchanged when the picker is cancelled and shows main-process errors', async () => {
    invoke.mockImplementation(async (channel: string) => channel === 'skills:pick-local'
      ? { success: true, cancelled: true }
      : ipcResult(channel))
    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    expect(page.getByRole('group', { name: 'Skill to install' }).query()).toBeNull()
    expect(page.getByRole('alert').query()).toBeNull()

    invoke.mockImplementation(async (channel: string) => channel === 'skills:pick-local'
      ? { success: false, failure: { code: 'WRITING_SKILL_REJECTED', note: { key: 'error.writingSkillSymlink' } } }
      : ipcResult(channel))
    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    await expect.element(page.getByRole('alert')).toHaveTextContent(/symbolic link/u)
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
    await expect.element(library.getByText('Damaged', { exact: true })).toBeVisible()
    await expect.element(library.getByText(/uninstall and import the skill again/u)).toBeVisible()
    expect(container?.querySelector('option[value="user:scene-voice"]')).toBeNull()
  })

  it('inspects a GitHub candidate before offering installation', async () => {
    await act(async () => {
      await page.getByLabelText('GitHub skill URL').fill('https://github.com/acme/scene-craft')
      await page.getByRole('button', { name: 'Inspect' }).click()
    })
    await expect.element(page.getByText('scene-craft', { exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Confirm install' })).toBeEnabled()
    expect(invoke).toHaveBeenCalledWith('skills:inspect-github', 'https://github.com/acme/scene-craft')
  })

  it('uses the application confirmation dialog before installation', async () => {
    await act(async () => {
      await page.getByLabelText('GitHub skill URL').fill('https://github.com/acme/scene-craft')
      await page.getByRole('button', { name: 'Inspect' }).click()
      await page.getByRole('button', { name: 'Confirm install' }).click()
    })
    await expect.element(page.getByRole('dialog')).toBeVisible()
    expect(invoke).not.toHaveBeenCalledWith('skills:install-github', expect.anything())
    await act(async () => page.getByRole('button', { name: 'Cancel' }).click())
    await vi.waitFor(() => expect(page.getByRole('dialog').query()).toBeNull())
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

    expect(library?.textContent).not.toMatch(/[\u3400-\u9fff]/u)
    expect(builtinOptions().join(' ')).not.toMatch(/[\u3400-\u9fff]/u)

    await act(async () => useLocaleStore.getState().setLocale('zh-CN'))

    expect(library?.textContent).toContain('长篇连续性与场景推进')
    expect(builtinOptions()).toContain('自然语言润色')
  })

  it('keeps builtin skills listed and shows the error when the project skill folder cannot be checked (#964)', async () => {
    await act(async () => root?.unmount())
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list-project') throw new Error('PROJECT_FILE_READ_FAILED')
      return ipcResult(channel)
    })
    root = createRoot(container!)
    await act(async () => root?.render(<SkillSettings />))

    await vi.waitFor(() => expect(container?.querySelector('p[role="alert"]')?.textContent).toBeTruthy())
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
    await vi.waitFor(() => expect(container?.querySelector('p[role="alert"]')?.textContent).toBeTruthy())

    await act(async () => page.getByRole('button', { name: /^Uninstall / }).click())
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
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="Uninstall frontmatter-alias"]')).not.toBeNull())

    await act(async () => page.getByRole('button', { name: 'Uninstall frontmatter-alias' }).click())
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('skills:uninstall-user', 'legacy-dir'))
    expect(invoke).not.toHaveBeenCalledWith('skills:uninstall-user', 'frontmatter-alias')
  })

  it('marks a language-mismatched skill as incompatible in the library when a book is open and compatible when no book is open (#1442)', async () => {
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
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="卸载 english-only"]')).not.toBeNull())

    expect(container?.querySelector('option[value="user:english-only"]')).toBeNull()

    const findCard = (label: string) => {
      const button = container?.querySelector(`button[aria-label="卸载 ${label}"]`)
      return button?.parentElement ?? null
    }

    const englishCard = findCard('english-only')
    expect(englishCard?.textContent).toContain('不兼容')
    expect(englishCard?.textContent).not.toContain('已损坏')
    expect(englishCard?.textContent).toContain('目标语言与当前作品写作语言不匹配')
    expect(englishCard?.querySelector('.text-\\[var\\(--warn\\)\\]')?.textContent).toBe('不兼容')

    const damagedCard = findCard('damaged-en')
    expect(damagedCard?.textContent).toContain('已损坏')
    expect(damagedCard?.textContent).toContain('安装的附带文件缺失或已被改动，请卸载后重新导入；目标语言与当前作品写作语言不匹配')

    await act(async () => useProjectStore.setState({ currentProject: null }))
    await vi.waitFor(() => expect(findCard('english-only')?.textContent).toContain('兼容'))
    expect(findCard('english-only')?.textContent).not.toContain('不兼容')
    expect(findCard('english-only')?.textContent).not.toContain('目标语言与当前作品写作语言不匹配')
    expect(findCard('english-only')?.querySelector('.text-\\[var\\(--ok\\)\\]')?.textContent).toBe('兼容')
    expect(findCard('damaged-en')?.textContent).toContain('已损坏')
    expect(findCard('damaged-en')?.textContent).not.toContain('目标语言与当前作品写作语言不匹配')
  })

  it('supports drag-and-drop single item inspection via inspectDroppedWritingSkill and rejects multi-file drops', async () => {
    const dropzone = container!.querySelector<HTMLElement>('[data-testid="skill-dropzone"]')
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
    await expect.element(page.getByRole('alert')).toHaveTextContent(/Drop one file, archive, or folder at a time/u)

    await act(async () => {
      dropzone!.dispatchEvent(makeDropEvent('drop', [firstFile]))
    })
    expect(inspectDroppedWritingSkill).toHaveBeenCalledWith(firstFile)
    const card = page.getByRole('group', { name: 'Skill to install' })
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

    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    const card = page.getByRole('group', { name: 'Skill to install' })
    await expect.element(card.getByRole('button', { name: 'Global library' })).toHaveAttribute('aria-pressed', 'true')
    await act(async () => card.getByRole('button', { name: 'Current book' }).click())
    await expect.element(card.getByRole('button', { name: 'Current book' })).toHaveAttribute('aria-pressed', 'true')

    await act(async () => page.getByRole('button', { name: 'Confirm install' }).click())
    const confirmDialog = page.getByRole('dialog')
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
    await act(async () => page.getByRole('button', { name: 'Choose folder' }).click())
    const noBookCard = page.getByRole('group', { name: 'Skill to install' })
    await expect.element(noBookCard.getByRole('button', { name: 'Current book' })).toBeDisabled()
    await expect.element(noBookCard.getByRole('button', { name: 'Global library' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('views full builtin skill markdown, forks it into the live editor with byte counter & compatibility checks, and protects unsaved edits', async () => {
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
    await expect.element(viewer.getByText(/避免机械重复|Mechanical repetition/u)).toBeVisible()

    await act(async () => viewer.getByRole('button', { name: 'Copy & edit…' }).click())
    const editor = page.getByRole('dialog')
    const textarea = editor.getByLabelText('SKILL.md content')
    await expect.element(textarea).toBeVisible()
    const forkedValue = (textarea.element() as HTMLTextAreaElement).value
    expect(forkedValue).toContain('自然语言润色（自定义）')
    expect(forkedValue).toContain('language: "zh-CN"')
    expect(forkedValue).not.toContain('language: "bilingual"')
    await expect.element(editor.getByText(/\/ 64 KiB/u)).toBeVisible()

    await act(async () => {
      await textarea.fill('---\nname: Natural Prose Refinement (Custom)\n---\nUse the read_file tool before revising.')
    })
    await expect.element(editor.getByText(/Requires tool calls/u)).toBeVisible()
    await expect.element(editor.getByRole('button', { name: 'Save skill' })).toBeDisabled()

    await act(async () => {
      await textarea.fill(`---\nname: Natural Prose Refinement (Custom)\n---\n${'a'.repeat(65 * 1024)}`)
    })
    await expect.element(editor.getByText(/Content exceeds 64 KiB/u)).toBeVisible()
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
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="Edit bundled-voice"]')).not.toBeNull())

    await act(async () => page.getByRole('button', { name: 'Edit bundled-voice', exact: true }).click())
    const editor = page.getByRole('dialog')
    await expect.element(editor.getByText(/Retained reference files:\s*references\/voice\.md/u)).toBeVisible()
    const textarea = editor.getByLabelText('SKILL.md content')
    await act(async () => {
      await textarea.fill('---\nname: bundled-voice\ndescription: Updated voice bundle\n---\nNo bundled file cited now.')
    })
    await expect.element(editor.getByText(/Unreferenced in SKILL\.md and dropped on save:\s*references\/voice\.md/u)).toBeVisible()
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

    await act(async () => page.getByRole('button', { name: 'Delete book-audit' }).click())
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
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="Uninstall damaged-voice"]')).not.toBeNull())

    expect(container?.querySelector('button[aria-label="Edit damaged-voice"]')).toBeNull()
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
      await vi.waitFor(() => expect(container?.querySelector('button[aria-label="Edit book-a-rule"]')).not.toBeNull())

      await act(async () => page.getByRole('button', { name: 'Edit book-a-rule', exact: true }).click())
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
      await vi.waitFor(() => expect(container?.querySelector('button[aria-label="Edit book-a-rule"]')).not.toBeNull())
      expect(page.getByRole('dialog').query()).toBeNull()

      await act(async () => page.getByRole('button', { name: 'Edit book-a-rule', exact: true }).click())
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

      expect(container?.querySelector('button[aria-label="Delete book-a-rule"]')).toBeNull()
      expect(container?.querySelector('option[value="project:book-a-rule"]')).toBeNull()

      await act(async () => editor.getByRole('button', { name: 'Save skill' }).click())
      expect(invoke).not.toHaveBeenCalledWith('skills:save-custom', expect.anything())
      await expect.element(editor.getByText(/open book changed/iu)).toBeVisible()
    } finally {
      flushBookBLists()
    }
  })

  it('closes the editor and keeps controls busy during post-save refresh, surfacing both saved confirmation and underlying cause if reload throws', async () => {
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
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="Edit existing-guide"]')).not.toBeNull())

    await act(async () => page.getByRole('button', { name: 'Edit existing-guide', exact: true }).click())
    const firstEditor = page.getByRole('dialog')
    await act(async () => {
      await firstEditor.getByLabelText('SKILL.md content').fill('---\nname: existing-guide\ndescription: Updated\n---\nUpdated guidance.')
    })
    savedMarkdown = '---\nname: existing-guide\ndescription: Updated\n---\nUpdated guidance.'
    holdPostSaveReload = true

    await act(async () => firstEditor.getByRole('button', { name: 'Save skill' }).click())
    await vi.waitFor(() => expect(page.getByRole('dialog').query()).toBeNull())
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Edit existing-guide"]')?.disabled).toBe(true)
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="View existing-guide"]')?.disabled).toBe(true)
    expect(container?.querySelector<HTMLSelectElement>('select[aria-label="Planning skill"]')?.disabled).toBe(true)

    holdPostSaveReload = false
    await act(async () => releaseReload?.())
    await vi.waitFor(() => expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Edit existing-guide"]')?.disabled).toBe(false))

    await act(async () => page.getByRole('button', { name: 'Edit existing-guide', exact: true }).click())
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
    await expect.element(page.getByRole('alert')).toHaveTextContent(
      'Skill saved, but refreshing the list failed. The writing Skill binding file is damaged.',
    )
  })

  it('keeps stage bindings intact when deletion fails, clears bindings after uninstall succeeds even if reload throws, and reports titledFailure on a corrupted binding file', async () => {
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

    await act(async () => page.getByRole('button', { name: 'Delete book-audit' }).click())
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await expect.element(page.getByRole('alert')).toBeVisible()
    expect(reviewSelect().value).toBe('project:book-audit')
    expect(JSON.parse(persistedContent)).toEqual({
      version: 1,
      bindings: { review: 'project:book-audit' },
    })

    uninstallProjectSucceeds = true
    failProjectListOnReload = true
    await act(async () => page.getByRole('button', { name: 'Delete book-audit' }).click())
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(reviewSelect().value).toBe(''))
    expect(JSON.parse(persistedContent)).toEqual({ version: 1, bindings: {} })
    await expect.element(page.getByRole('alert')).toHaveTextContent(/Skill deleted, but refreshing the list failed\./u)

    persistedContent = '{corrupted-json'
    await act(async () => page.getByRole('button', { name: 'Uninstall user-voice' }).click())
    await act(async () => page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click())

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('skills:uninstall-user', 'user-voice'))
    await expect.element(page.getByRole('alert')).toHaveTextContent(
      'Skill uninstalled, but clearing stage bindings failed. The writing Skill binding file is damaged.',
    )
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

    await act(async () => page.getByRole('button', { name: 'Edit frontmatter-alias', exact: true }).click())
    const editor = page.getByRole('dialog', { name: 'Edit “frontmatter-alias”' })
    const textarea = editor.getByLabelText('SKILL.md content')
    await act(async () => {
      await textarea.fill('---\nname: "renamed-voice"\nlanguage: en-US\n---\nKeep prose concrete.')
    })
    await expect.element(editor.getByText(/Skill target language does not match the current book writing language/u)).toBeVisible()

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

    await act(async () => page.getByRole('button', { name: 'Edit renamed-voice', exact: true }).click())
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
    await vi.waitFor(() => expect(container?.querySelector('button[aria-label="Edit external-race"]')).not.toBeNull())

    await act(async () => page.getByRole('button', { name: 'Edit external-race', exact: true }).click())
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
})
