import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { exportNovel } from '../export-service'
import { translate } from '../../i18n/core'
import { ipc } from '../ipc-client'
import * as ids from '../../utils/id'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { useLocaleStore } from '../../stores/locale-store'

vi.mock('../ipc-client', () => ({
  ipc: {
    invoke: vi.fn(),
    invokeWithProjectSession: vi.fn(),
  },
}))

const addLog = vi.fn()
const projectPath = 'C:/novels/project-a'
const projectSession: ProjectSessionContext = {
  projectId: 'project-a',
  leaseId: 'lease-a',
  projectPath,
}
const projectSnapshot = {
  id: projectSession.projectId,
  sessionLease: projectSession.leaseId,
  path: projectPath,
  name: 'Project A',
  novelConfig: {
    genre: 'fantasy',
    targetAudience: 'general',
    writingLanguage: 'zh-CN' as const,
  },
}
const authority = (draftId: number) => ({
  finalizationId: `finalization-${draftId}`,
  contentHash: 'a'.repeat(64),
})

vi.mock('../../stores/project-store', () => ({
  useProjectStore: {
    getState: vi.fn(() => ({ currentProject: projectSnapshot })),
  },
}))

vi.mock('../../stores/workflow-store', () => ({
  useWorkflowStore: {
    getState: vi.fn(() => ({ addLog })),
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  setActiveProjectSessionContext(projectSession)
  vi.mocked(ipc.invoke).mockResolvedValue({ success: true } as never)
  vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: ProjectSessionContext, channel: string) => {
    if (channel === 'db:draft-export-snapshot') return [{
      draftId: 1,
      chapterNumber: 1,
      version: 1,
      title: '',
      content: 'Final chapter',
      finalizationId: 'finalization-1',
      contentHash: 'a'.repeat(64),
    }] as never
    if (channel === 'db:draft-export-authority-current') return true as never
    if (channel === 'db:project-core-get') return { synopsis: 'Synopsis' } as never
    throw new Error(`Unexpected channel: ${channel}`)
  }) as never)
})

afterEach(() => {
  setActiveProjectSessionContext(null)
})

describe('exportNovel project session ownership', () => {
  const exportId = '00000000-0000-4000-8000-000000000001'
  it.each([
    ['merged-md', '星夜\u3000...', '星夜.md'],
    ['txt', '星夜.\u3000..', '星夜..txt'],
    ['split-md', '星夜\u3000.\u3000.', `星夜\u3000.-${exportId}`],
    ['merged-md', 'CON\u3000...', `_CON-${exportId}.md`],
    ['txt', 'NUL.\u3000..', `_NUL.-${exportId}.txt`],
  ] as const)('%s 兼容既有文件名并保护清理后显露的设备名 %s', async (format, name, expected) => {
    const randomId = vi.spyOn(ids, 'randomUUID').mockReturnValue(exportId)
    try {
      const result = await exportNovel(
        { format, grantId: 'export-grant' }, { ...projectSnapshot, name }, projectSession,
      )
      expect(result).toEqual({ success: true, path: expected })
      const file = format === 'split-md' ? `${expected}/chapter_1.md` : expected
      expect(ipc.invoke).toHaveBeenCalledWith('fs:grant-write-file', 'export-grant', file, expect.any(String))
    } finally {
      randomId.mockRestore()
    }
  })

  const collision = { success: false, commitState: 'not_committed', failure: { code: 'SECURE_FS_ALREADY_EXISTS' } }

  it.each(['txt', 'merged-md'] as const)('%s 同名改名后丢失写入回执，提示核对实际文件且不再重试', async format => {
    vi.mocked(ipc.invoke).mockResolvedValueOnce(collision as never).mockRejectedValueOnce(new Error('IPC_HANDLER_FAILED'))
    const result = await exportNovel({ format, grantId: 'export-grant' }, projectSnapshot, projectSession)
    expect(result.success).toBe(false)
    expect(ipc.invoke).toHaveBeenCalledTimes(2)
    const file = vi.mocked(ipc.invoke).mock.calls[1][2]
    expect(result.error).toContain(`${file} 可能已写入`)
    expect(result.error).toContain('请先核对')
    expect(result.error).not.toContain('请再试')
  })

  it.each(['txt', 'merged-md', 'split-md'] as const)('%s 长书名保留完整码点并给扩展名和后缀留出空间', async format => {
    const name = '灯𠮷'.repeat(50)
    if (format !== 'split-md') vi.mocked(ipc.invoke).mockResolvedValueOnce(collision as never)
    const result = await exportNovel({ format, grantId: 'export-grant' }, { ...projectSnapshot, name }, projectSession)
    expect(result.success).toBe(true)
    const paths = vi.mocked(ipc.invoke).mock.calls.map(call => String(call[2]))
    expect(paths).toHaveLength(2)
    for (const file of [paths[0], result.path ?? '']) {
      expect(file).toMatch(/^灯/)
      expect(Buffer.byteLength(file)).toBeLessThanOrEqual(255)
      expect(Buffer.from(file).toString()).toBe(file)
    }
    expect(result.path).toBe(format === 'split-md' ? paths[0] : paths[1])
    expect(result.path).toContain('-')
  })

  it.each(['unknown', 'stale', 'changed', 'again'] as const)('同名冲突时遵守提交状态和定稿归属 %s', async reason => {
    vi.mocked(ipc.invoke).mockImplementation(async () => {
      if (reason === 'stale') setActiveProjectSessionContext(null)
      if (reason === 'changed') vi.mocked(ipc.invokeWithProjectSession).mockResolvedValue(false as never)
      return { ...collision, commitState: reason === 'unknown' ? 'unknown' : 'not_committed' } as never
    })
    const result = await exportNovel({ format: 'txt', grantId: 'export-grant' }, projectSnapshot, projectSession)
    expect(result.success).toBe(false)
    expect(ipc.invoke).toHaveBeenCalledTimes(reason === 'again' ? 2 : 1)
    if (reason === 'unknown') expect(result.error).toContain('Project A.txt')
    if (reason === 'changed') expect(result.error).toContain('定稿')
    if (reason === 'stale') expect(result.error).toContain('会话')
  })

  const stars = (count: number) => '星'.repeat(count)
  it.each([
    ['merged-md', stars(69), stars(69), '.md'],
    ['merged-md', stars(70), stars(69), '.md'],
    ['txt', stars(69), stars(69), '.txt'],
    ['txt', stars(70), stars(69), '.txt'],
    ['split-md', stars(70), stars(70), ''],
    ['split-md', stars(71), stars(70), ''],
    ['merged-md', stars(68) + '𠮷', stars(68) + '𠮷', '.md'],
    ['txt', stars(68) + '𠮷', stars(68), '.txt'],
    ['split-md', stars(70) + '𠮷', stars(70), ''],
  ] as const)('%s 长设备名 %s 保留完整字符、独立后缀及扩展名', async (format, title, retained, ext) => {
    const name = `COM¹.${title}`
    const randomId = vi.spyOn(ids, 'randomUUID')
    try {
      for (const id of ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']) {
        randomId.mockReturnValueOnce(id)
        const result = await exportNovel(
          { format, grantId: 'export-grant' }, { ...projectSnapshot, name }, projectSession,
        )
        const expected = `_COM¹.${retained}-${id}${ext}`
        expect(Buffer.byteLength(result.path ?? '', 'utf8')).toBeLessThanOrEqual(255)
        expect(result).toEqual({ success: true, path: expected })
        const file = format === 'split-md' ? `${expected}/chapter_1.md` : expected
        expect(ipc.invoke).toHaveBeenCalledWith(
          'fs:grant-write-file', 'export-grant', file, expect.stringContaining(format === 'split-md' ? 'Final chapter' : name),
        )
      }
    } finally {
      randomId.mockRestore()
    }
  })

  it.each(['txt', 'split-md'] as const)('%s 导出设备名时只使用一个随机后缀', async format => {
    const result = await exportNovel(
      { format, grantId: 'export-grant' }, { ...projectSnapshot, name: 'CON .星夜' }, projectSession,
    )
    const parts = /^_CON \.星夜-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.txt)?$/iu.exec(result.path ?? '')
    expect(parts).not.toBeNull()
    expect(parts?.[1]).toBe(format === 'txt' ? '.txt' : undefined)
  })

  it('freezes the English UI locale for export logs while the request is running', async () => {
    useLocaleStore.setState({ locale: 'en-US' })
    let resolveSnapshot: ((value: unknown[]) => void) | undefined
    vi.mocked(ipc.invokeWithProjectSession).mockImplementationOnce(() =>
      new Promise((resolve) => { resolveSnapshot = resolve }),
    )

    const exporting = exportNovel(
      { format: 'merged-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )
    await vi.waitFor(() => expect(resolveSnapshot).toBeTypeOf('function'))
    useLocaleStore.setState({ locale: 'zh-CN' })
    resolveSnapshot!([])

    await expect(exporting).resolves.toEqual({
      success: false,
      error: 'There are no finalized chapters to export.',
    })
    expect(addLog).toHaveBeenCalledWith('info', 'Starting export (Merged Markdown)...', 'en-US')
  })

  it('导出途中切换界面语言，失败原因仍按开始时的日文界面显示', async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    const snapshot = vi.mocked(ipc.invokeWithProjectSession).getMockImplementation()!
    let release!: () => void
    vi.mocked(ipc.invokeWithProjectSession).mockImplementationOnce((...args) =>
      new Promise<void>(resolve => { release = resolve }).then(() => snapshot(...args)))
    vi.mocked(ipc.invoke).mockRejectedValueOnce(new Error('PROJECT_NOT_OPEN'))

    const exporting = exportNovel({ format: 'txt', grantId: 'export-grant' }, projectSnapshot, projectSession)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
    release()

    const error = `${translate('ja-JP', 'error.projectNotOpen')}; Project A.txt may have been written; verify it before retrying and do not retry blindly`
    await expect(exporting).resolves.toEqual({ success: false, error })
    expect(addLog).toHaveBeenLastCalledWith('error', `Export failed: ${error}`, 'en-US')
  })

  it('导出途中切换界面语言，主进程返回的失败码仍按开始时的日文界面说明', async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    const snapshot = vi.mocked(ipc.invokeWithProjectSession).getMockImplementation()!
    let release!: () => void
    vi.mocked(ipc.invokeWithProjectSession).mockImplementationOnce((...args) =>
      new Promise<void>(resolve => { release = resolve }).then(() => snapshot(...args)))
    vi.mocked(ipc.invoke).mockResolvedValueOnce({ success: false, error: 'PROJECT_NOT_OPEN' } as never)

    const exporting = exportNovel({ format: 'txt', grantId: 'export-grant' }, projectSnapshot, projectSession)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
    release()

    await expect(exporting).resolves.toEqual({ success: false, error: translate('ja-JP', 'error.projectNotOpen') })
  })

  it('uses an English action and fallback when an export write fails', async () => {
    useLocaleStore.setState({ locale: 'en-US' })
    vi.mocked(ipc.invoke).mockResolvedValueOnce({ success: false } as never)

    await expect(exportNovel(
      { format: 'txt', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({
      success: false,
      error: 'Could not write the exported file. Try again.',
    })
    expect(addLog).toHaveBeenLastCalledWith(
      'error',
      'Export failed: Could not write the exported file. Try again.',
      'en-US',
    )
  })

  it.each(['merged-md', 'txt'] as const)(
    '%s 导出写入结果未知时提示可能已写入且禁止盲目重试',
    async (format) => {
      vi.mocked(ipc.invoke).mockResolvedValueOnce({
        success: false,
        commitState: 'unknown',
        error: '外部文件授权操作失败。',
      } as never)

      await expect(exportNovel(
        { format, grantId: 'export-grant' },
        projectSnapshot,
        projectSession,
      )).resolves.toEqual({
        success: false,
        error: expect.stringMatching(/Project A\.(?:md|txt).*可能已写入.*不要盲目重试/u),
      })
    },
  )

  it('reads project data through the frozen session and writes only through the granted directory capability', async () => {
    await expect(exportNovel(
      { format: 'merged-md', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({ success: true, path: 'Project A.md' })

    expect(ipc.invoke).toHaveBeenCalledWith(
      'fs:grant-write-file',
      'export-grant',
      'Project A.md',
      expect.stringContaining('Final chapter'),
    )
    expect(ipc.invokeWithProjectSession).toHaveBeenNthCalledWith(
      1,
      projectSession,
      'db:draft-export-snapshot',
      projectPath,
    )
  })

  it('passes mixed UTF-8 finalized prose to the export capability without transcoding', async () => {
    const finalizedContent = 'The sign reads “夜航 Café” — déjà vu.'
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: ProjectSessionContext, channel: string) => {
      if (channel === 'db:draft-export-snapshot') return [{
        draftId: 1, chapterNumber: 1, version: 1, title: '', content: finalizedContent,
        finalizationId: 'finalization-1', contentHash: 'a'.repeat(64),
      }] as never
      if (channel === 'db:draft-export-authority-current') return true as never
      throw new Error(`Unexpected channel: ${channel}`)
    }) as never)

    await expect(exportNovel(
      { format: 'merged-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({ success: true, path: 'Project A.md' })

    const writeCall = vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')
    const exportedContent = writeCall?.[3]
    expect(exportedContent).toEqual(expect.stringContaining(finalizedContent))
    const exportedFact = (exportedContent as string).slice(
      (exportedContent as string).indexOf(finalizedContent),
      (exportedContent as string).indexOf(finalizedContent) + finalizedContent.length,
    )
    expect(new TextEncoder().encode(exportedFact)).toEqual(new TextEncoder().encode(finalizedContent))
  })

  it.each([
    {
      writingLanguage: 'zh-CN' as const,
      title: '夜航',
      expectedHeading: '第1章 夜航',
    },
    {
      writingLanguage: 'en-US' as const,
      title: 'Night Flight',
      expectedHeading: 'Chapter 1 Night Flight',
    },
  ])('includes localized chapter titles in TXT exports for $writingLanguage projects', async ({
    writingLanguage,
    title,
    expectedHeading,
  }) => {
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: ProjectSessionContext, channel: string) => {
      if (channel === 'db:draft-export-snapshot') return [{
        draftId: 1, chapterNumber: 1, version: 1, title, content: 'Final chapter',
        finalizationId: 'finalization-1', contentHash: 'a'.repeat(64),
      }] as never
      if (channel === 'db:draft-export-authority-current') return true as never
      throw new Error(`Unexpected channel: ${channel}`)
    }) as never)

    await expect(exportNovel(
      { format: 'txt', grantId: 'export-grant' },
      {
        ...projectSnapshot,
        novelConfig: { ...projectSnapshot.novelConfig, writingLanguage },
      },
      projectSession,
    )).resolves.toEqual({ success: true, path: 'Project A.txt' })

    expect(ipc.invoke).toHaveBeenCalledWith(
      'fs:grant-write-file',
      'export-grant',
      'Project A.txt',
      expect.stringContaining(`${expectedHeading}\n\nFinal chapter`),
    )
  })

  it('keeps one authoritative chapter title in TXT when the finalized prose starts with the matching ATX heading', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([{
      draftId: 1,
      chapterNumber: 1,
      version: 1,
      title: '夜航',
      content: '# 第1章 夜航\n\n雾从站台升起',
      ...authority(1),
    }] as never)

    await expect(exportNovel(
      { format: 'txt', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({ success: true, path: 'Project A.txt' })

    expect(ipc.invoke).toHaveBeenCalledWith(
      'fs:grant-write-file',
      'export-grant',
      'Project A.txt',
      'Project A\n==================\n\n第1章 夜航\n\n雾从站台升起\n\n',
    )
  })

  it.each([
    { format: 'merged-md' as const, writingLanguage: 'zh-CN' as const, title: '起航', expectedHeading: '# 第1章 起航' },
    { format: 'split-md' as const, writingLanguage: 'zh-CN' as const, title: '起航', expectedHeading: '# 第1章 起航' },
    { format: 'merged-md' as const, writingLanguage: 'zh-CN' as const, title: '', expectedHeading: '# 第1章' },
    { format: 'split-md' as const, writingLanguage: 'en-US' as const, title: '', expectedHeading: '# Chapter 1' },
    { format: 'merged-md' as const, writingLanguage: 'en-US' as const, title: 'Departure', expectedHeading: '# Chapter 1 Departure' },
    { format: 'split-md' as const, writingLanguage: 'en-US' as const, title: 'Departure', expectedHeading: '# Chapter 1 Departure' },
  ])('$format 导出显示 $writingLanguage 项目的权威章标题', async ({
    format,
    writingLanguage,
    title,
    expectedHeading,
  }) => {
    vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([{
      draftId: 1,
      chapterNumber: 1,
      version: 1,
      title,
      content: '风从海上来',
      ...authority(1),
    }] as never)

    await expect(exportNovel(
      { format, grantId: 'export-grant' },
      {
        ...projectSnapshot,
        novelConfig: { ...projectSnapshot.novelConfig, writingLanguage },
      },
      projectSession,
    )).resolves.toMatchObject({ success: true })

    const writeCall = vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')
    expect(writeCall?.[3]).toEqual(expect.stringContaining(`${expectedHeading}\n\n风从海上来`))
  })

  it.each(['merged-md', 'split-md'] as const)(
    '%s 导出只保留一个与权威标题等价的首行 ATX 标题',
    async (format) => {
      const expectedHeading = '# 第1章 起航'
      vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([{
        draftId: 1,
        chapterNumber: 1,
        version: 1,
        title: '起航',
        content: `${expectedHeading}\n\n风从海上来`,
        ...authority(1),
      }] as never)

      await expect(exportNovel(
        { format, grantId: 'export-grant' },
        projectSnapshot,
        projectSession,
      )).resolves.toMatchObject({ success: true })

      const writeCall = vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')
      expect((writeCall?.[3] as string).match(/# 第1章 起航/gu)).toHaveLength(1)
      expect(writeCall?.[3]).toEqual(expect.stringContaining(`${expectedHeading}\n\n风从海上来`))
    },
  )

  it.each(['merged-md', 'split-md'] as const)(
    '%s 导出在作者首标题不等价时同时保留权威标题和作者正文',
    async (format) => {
      vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([{
        draftId: 1,
        chapterNumber: 1,
        version: 1,
        title: '起航',
        content: '# 船员日志\n\n风从海上来',
        ...authority(1),
      }] as never)

      await expect(exportNovel(
        { format, grantId: 'export-grant' },
        projectSnapshot,
        projectSession,
      )).resolves.toMatchObject({ success: true })

      const writeCall = vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')
      expect(writeCall?.[3]).toEqual(expect.stringContaining('# 第1章 起航\n\n# 船员日志\n\n风从海上来'))
    },
  )

  it('stops after the directory-selection export becomes stale on a same-path reopen', async () => {
    let resolveSnapshot: ((value: unknown[]) => void) | undefined
    vi.mocked(ipc.invokeWithProjectSession).mockImplementationOnce(() =>
      new Promise((resolve) => { resolveSnapshot = resolve }),
    )

    const exporting = exportNovel(
      { format: 'merged-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )
    await vi.waitFor(() => expect(resolveSnapshot).toBeTypeOf('function'))
    setActiveProjectSessionContext({ ...projectSession, leaseId: 'lease-b' })
    resolveSnapshot!([])

    await expect(exporting).resolves.toEqual({
      success: false,
      error: expect.stringContaining('项目会话'),
    })
    expect(ipc.invokeWithProjectSession).toHaveBeenCalledOnce()
    expect(ipc.invoke).not.toHaveBeenCalled()
  })

  it.each(['merged-md', 'split-md', 'txt'] as const)(
    'exports sparse finalized snapshots in %s without consulting blueprints',
    async (format) => {
      vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([
        { draftId: 7, chapterNumber: 1, version: 2, title: '起航', content: '第一章权威定稿', ...authority(7) },
        { draftId: 19, chapterNumber: 4, version: 3, title: '归来', content: '第四章权威定稿', ...authority(19) },
      ] as never)

      await expect(exportNovel(
        { format, grantId: 'export-grant' },
        projectSnapshot,
        projectSession,
      )).resolves.toMatchObject({ success: true })

      expect(ipc.invokeWithProjectSession).toHaveBeenCalledWith(
        projectSession,
        'db:draft-export-snapshot',
        projectPath,
      )
      expect(ipc.invokeWithProjectSession).not.toHaveBeenCalledWith(
        projectSession,
        'db:blueprint-get-all',
        expect.anything(),
      )
      const writes = vi.mocked(ipc.invoke).mock.calls.filter(([channel]) => channel === 'fs:grant-write-file')
      expect(writes.map(call => call[3]).join('\n')).toContain('第一章权威定稿')
      expect(writes.map(call => call[3]).join('\n')).toContain('第四章权威定稿')
    },
  )

  it('uses a fresh split directory so a later export cannot retain a withdrawn chapter', async () => {
    let exportIndex = 0
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: ProjectSessionContext, channel: string) => {
      if (channel === 'db:draft-export-snapshot') {
        const snapshots = [
          [
            { draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one', ...authority(1) },
            { draftId: 2, chapterNumber: 2, version: 1, title: '', content: 'two', ...authority(2) },
          ],
          [{ draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one', ...authority(1) }],
        ]
        return snapshots[exportIndex++] as never
      }
      if (channel === 'db:draft-export-authority-current') return true as never
      throw new Error(`Unexpected channel: ${channel}`)
    }) as never)

    const first = await exportNovel(
      { format: 'split-md', grantId: 'export-grant' }, projectSnapshot, projectSession,
    )
    const second = await exportNovel(
      { format: 'split-md', grantId: 'export-grant' }, projectSnapshot, projectSession,
    )

    expect(first).toMatchObject({ success: true })
    expect(second).toMatchObject({ success: true })
    expect(second.path).not.toBe(first.path)
    const writes = vi.mocked(ipc.invoke).mock.calls
      .filter(([channel]) => channel === 'fs:grant-write-file')
      .map(call => call[2] as string)
    expect(writes.filter(file => file.startsWith(`${first.path}/`)).sort())
      .toEqual([`${first.path}/chapter_1.md`, `${first.path}/chapter_2.md`])
    expect(writes.filter(file => file.startsWith(`${second.path}/`)))
      .toEqual([`${second.path}/chapter_1.md`])
  })

  it.each([
    { label: 'missing body', row: { draftId: 7, chapterNumber: 1, version: 2, title: '', content: '', ...authority(7) } },
    { label: 'wrong draft id', row: { draftId: 0, chapterNumber: 1, version: 2, title: '', content: '正文', ...authority(7) } },
    { label: 'wrong version', row: { draftId: 7, chapterNumber: 1, version: 0, title: '', content: '正文', ...authority(7) } },
  ])('rejects an invalid authoritative snapshot: $label', async ({ row }) => {
    vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([row] as never)

    await expect(exportNovel(
      { format: 'merged-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toMatchObject({ success: false })
    expect(ipc.invoke).not.toHaveBeenCalled()
  })

  it('requires reconfirmation when finalized authority changes before a single-file write', async () => {
    vi.mocked(ipc.invokeWithProjectSession)
      .mockResolvedValueOnce([{
        draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one',
        ...authority(1),
      }] as never)
      .mockResolvedValueOnce(false as never)

    await expect(exportNovel(
      { format: 'merged-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({
      success: false,
      error: expect.stringMatching(/定稿章节已变化.*重新确认导出/u),
    })
    expect(ipc.invoke).not.toHaveBeenCalledWith(
      'fs:grant-write-file',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )
  })

  it('reports confirmed split files when finalized authority changes before the next write', async () => {
    vi.mocked(ipc.invokeWithProjectSession)
      .mockResolvedValueOnce([
        { draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one', ...authority(1) },
        { draftId: 2, chapterNumber: 2, version: 1, title: '', content: 'two', ...authority(2) },
      ] as never)
      .mockResolvedValueOnce(true as never)
      .mockResolvedValueOnce(true as never)
      .mockResolvedValueOnce(false as never)

    await expect(exportNovel(
      { format: 'split-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({
      success: false,
      error: expect.stringMatching(/重新确认导出.*已确认写入: Project A-[^/]+\/chapter_1\.md.*可能已写入: 无/u),
    })
    expect(vi.mocked(ipc.invoke).mock.calls
      .filter(([channel]) => channel === 'fs:grant-write-file')
      .map(call => call[2]))
      .toEqual([expect.stringMatching(/^Project A-[^/]+\/chapter_1\.md$/u)])
  })

  it('reports files already written when a split export fails partway through', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([
      { draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one', ...authority(1) },
      { draftId: 2, chapterNumber: 2, version: 1, title: '', content: 'two', ...authority(2) },
      { draftId: 3, chapterNumber: 3, version: 1, title: '', content: 'three', ...authority(3) },
    ] as never)
    vi.mocked(ipc.invoke)
      .mockResolvedValueOnce({ success: true } as never)
      .mockResolvedValueOnce({ success: true } as never)
      .mockResolvedValueOnce({ success: false, commitState: 'not_committed', error: 'disk full' } as never)

    await expect(exportNovel(
      { format: 'split-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({
      success: false,
      error: expect.stringMatching(/已确认写入: Project A-[^/]+\/chapter_1\.md.*可能已写入: 无.*确定写入失败: Project A-[^/]+\/chapter_2\.md/u),
    })

    const writePaths = vi.mocked(ipc.invoke).mock.calls
      .filter(([channel]) => channel === 'fs:grant-write-file')
      .map(call => call[2])
    expect(writePaths).toEqual([
      expect.stringMatching(/^Project A-[^/]+\/chapter_1\.md$/u),
      expect.stringMatching(/^Project A-[^/]+\/chapter_2\.md$/u),
    ])
  })

  it.each(['unknown', 'lost'])('分章导出把未知回执与已确认写入、确定失败分开，并停止后续写入 %s', async receipt => {
    vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([
      { draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one', ...authority(1) },
      { draftId: 2, chapterNumber: 2, version: 1, title: '', content: 'two', ...authority(2) },
      { draftId: 3, chapterNumber: 3, version: 1, title: '', content: 'three', ...authority(3) },
    ] as never)
    vi.mocked(ipc.invoke)
      .mockResolvedValueOnce({ success: true } as never)
      .mockResolvedValueOnce({ success: true } as never)
    if (receipt === 'lost') vi.mocked(ipc.invoke).mockRejectedValueOnce(new Error('IPC_HANDLER_FAILED'))
    else vi.mocked(ipc.invoke).mockResolvedValueOnce({ success: false, commitState: 'unknown', error: '外部文件授权操作失败。' } as never)

    await expect(exportNovel(
      { format: 'split-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({
      success: false,
      error: expect.stringMatching(/已确认写入: Project A-[^/]+\/chapter_1\.md.*可能已写入: Project A-[^/]+\/chapter_2\.md.*确定写入失败: 无.*不要盲目重试/u),
    })

    expect(vi.mocked(ipc.invoke).mock.calls
      .filter(([channel]) => channel === 'fs:grant-write-file')
      .map(call => call[2]))
      .toEqual([
        expect.stringMatching(/^Project A-[^/]+\/chapter_1\.md$/u),
        expect.stringMatching(/^Project A-[^/]+\/chapter_2\.md$/u),
      ])
  })

  it('reports the committed split file when the project session expires after its write receipt', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([
      { draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one', ...authority(1) },
      { draftId: 2, chapterNumber: 2, version: 1, title: '', content: 'two', ...authority(2) },
    ] as never)
    vi.mocked(ipc.invoke)
      .mockResolvedValueOnce({ success: true } as never)
      .mockImplementationOnce(async () => {
        setActiveProjectSessionContext({ ...projectSession, leaseId: 'lease-b' })
        return { success: true } as never
      })

    await expect(exportNovel(
      { format: 'split-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({
      success: false,
      error: expect.stringMatching(/项目会话.*chapter_1\.md/u),
    })

    expect(vi.mocked(ipc.invoke).mock.calls
      .filter(([channel]) => channel === 'fs:grant-write-file')).toHaveLength(1)
  })

  it('keeps the partial-write list when a later split write fails as the session expires', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockResolvedValueOnce([
      { draftId: 1, chapterNumber: 1, version: 1, title: '', content: 'one', ...authority(1) },
      { draftId: 2, chapterNumber: 2, version: 1, title: '', content: 'two', ...authority(2) },
    ] as never)
    vi.mocked(ipc.invoke)
      .mockResolvedValueOnce({ success: true } as never)
      .mockResolvedValueOnce({ success: true } as never)
      .mockImplementationOnce(async () => {
        setActiveProjectSessionContext({ ...projectSession, leaseId: 'lease-b' })
        return { success: false, error: 'disk full' } as never
      })

    await expect(exportNovel(
      { format: 'split-md', grantId: 'export-grant' },
      projectSnapshot,
      projectSession,
    )).resolves.toEqual({
      success: false,
      error: expect.stringMatching(/项目会话.*chapter_1\.md/u),
    })
  })
})

describe('exportNovel 故事大纲支持（#1636）', () => {
  const banner = '='.repeat(projectSnapshot.name.length * 2)

  function mockCoreAndChapters(synopsis: string, chapters = [
    { draftId: 1, chapterNumber: 1, version: 1, title: '起航', content: '第一章正文。', ...authority(1) },
    { draftId: 2, chapterNumber: 2, version: 1, title: '暗潮', content: '第二章正文。', ...authority(2) },
  ]) {
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: ProjectSessionContext, channel: string) => {
      if (channel === 'db:draft-export-snapshot') return chapters as never
      if (channel === 'db:draft-export-authority-current') return true as never
      if (channel === 'db:project-core-get') return { synopsis } as never
      throw new Error(`Unexpected channel: ${channel}`)
    }) as never)
  }

  it.each([
    ['zh-CN', '00_故事大纲.md'],
    ['en-US', '00_story_outline.md'],
  ] as const)('分章 Markdown 勾选包含故事大纲时按 %s 写入 %s 并排在章节前', async (writingLanguage, expectedOutlineFile) => {
    const synopsis = '# 情节大纲\n\n## 第1章：雨夜残拓\n沈砚收到半块拓片。'
    mockCoreAndChapters(synopsis)

    const result = await exportNovel(
      { format: 'split-md', grantId: 'export-grant', includeOutline: true },
      { ...projectSnapshot, novelConfig: { ...projectSnapshot.novelConfig, writingLanguage } },
      projectSession,
    )

    expect(result).toMatchObject({ success: true })
    const writes = vi.mocked(ipc.invoke).mock.calls.filter(([channel]) => channel === 'fs:grant-write-file')
    expect(writes.map(call => call[2])).toEqual([
      `${result.path}/${expectedOutlineFile}`,
      `${result.path}/chapter_1.md`,
      `${result.path}/chapter_2.md`,
    ])
    expect(writes[0]?.[3]).toBe(synopsis)
  })

  it.each(['merged-md', 'split-md', 'txt'] as const)('%s 取消勾选或大纲为空白时不写入多余大纲内容', async format => {
    mockCoreAndChapters('   \n\t  ')
    const emptyRes = await exportNovel(
      { format, grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )
    expect(emptyRes.success).toBe(true)
    const emptyWrites = vi.mocked(ipc.invoke).mock.calls.filter(([channel]) => channel === 'fs:grant-write-file')

    vi.clearAllMocks()
    mockCoreAndChapters('# 情节大纲\n\n实有大纲内容')
    const uncheckedRes = await exportNovel(
      { format, grantId: 'export-grant', includeOutline: false },
      projectSnapshot,
      projectSession,
    )
    expect(uncheckedRes.success).toBe(true)
    const uncheckedWrites = vi.mocked(ipc.invoke).mock.calls.filter(([channel]) => channel === 'fs:grant-write-file')

    expect(ipc.invokeWithProjectSession).not.toHaveBeenCalledWith(projectSession, 'db:project-core-get', expect.anything())
    expect(emptyWrites.map(call => call[3])).toEqual(uncheckedWrites.map(call => call[3]))
    if (format === 'split-md') {
      expect(emptyWrites.map(call => String(call[2]).split('/').pop())).toEqual(['chapter_1.md', 'chapter_2.md'])
      expect(uncheckedWrites.map(call => String(call[2]).split('/').pop())).toEqual(['chapter_1.md', 'chapter_2.md'])
    }
    if (format === 'txt') {
      expect(uncheckedWrites[0]?.[3]).toBe(
        `${projectSnapshot.name}\n${banner}\n\n第1章 起航\n\n第一章正文。\n\n第2章 暗潮\n\n第二章正文。\n\n`,
      )
    }
  })

  it('纯文本 TXT 勾选大纲时清理 Markdown 标记、保留既有标题并用等宽横线隔开正文', async () => {
    mockCoreAndChapters([
      '# 情节大纲',
      '',
      '## 第1章：雨夜残拓',
      '沈砚在**雨夜**拿到`断碑`拓片，*线索*直指旧港。',
      '',
      '---',
      '',
      '==================',
      '',
      '## 第2章：水下三响',
      '旧闸口水下传来三声敲击。',
    ].join('\n'))

    const result = await exportNovel(
      { format: 'txt', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )

    expect(result).toEqual({ success: true, path: 'Project A.txt' })
    const content = vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')?.[3]
    expect(content).toBe([
      'Project A',
      banner,
      '',
      '情节大纲',
      '',
      '第1章：雨夜残拓',
      '沈砚在雨夜拿到断碑拓片，线索直指旧港。',
      '',
      '第2章：水下三响',
      '旧闸口水下传来三声敲击。',
      '',
      banner,
      '',
      '第1章 起航',
      '',
      '第一章正文。',
      '',
      '第2章 暗潮',
      '',
      '第二章正文。',
      '',
      '',
    ].join('\n'))
  })

  it.each([
    ['zh-CN', '三幕：抵达、追查、风暴前夜。', '故事大纲\n\n三幕：抵达、追查、风暴前夜。'],
    ['zh-CN', '大纲还没写完。', '故事大纲\n\n大纲还没写完。'],
    ['en-US', 'Three acts: arrival, inquiry, storm.', 'Story Outline\n\nThree acts: arrival, inquiry, storm.'],
    ['en-US', '# Story Outline\n\nAct I begins at dusk.', 'Story Outline\n\nAct I begins at dusk.'],
    ['zh-CN', '# あらすじ\n\n雨の夜の物語。', 'あらすじ\n\n雨の夜の物語。'],
  ] as const)('纯文本 TXT 大纲标题补全与去重（%s）', async (writingLanguage, synopsis, expectedBlock) => {
    mockCoreAndChapters(synopsis, [
      { draftId: 1, chapterNumber: 1, version: 1, title: '起航', content: '正文。', ...authority(1) },
    ])

    const result = await exportNovel(
      { format: 'txt', grantId: 'export-grant', includeOutline: true },
      { ...projectSnapshot, novelConfig: { ...projectSnapshot.novelConfig, writingLanguage } },
      projectSession,
    )

    expect(result).toEqual({ success: true, path: 'Project A.txt' })
    const content = vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')?.[3]
    const chapterHeading = writingLanguage === 'en-US' ? 'Chapter 1 起航' : '第1章 起航'
    expect(content).toBe(`Project A\n${banner}\n\n${expectedBlock}\n\n${banner}\n\n${chapterHeading}\n\n正文。\n\n`)
  })

  it('纯文本 TXT 大纲仅含分隔线标记时跳过空块', async () => {
    mockCoreAndChapters('---\n\n======\n\n**======**\n\n# ======\n\n`======`\n\n---======---\n\n> ======')

    const result = await exportNovel(
      { format: 'txt', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )

    expect(result).toEqual({ success: true, path: 'Project A.txt' })
    const content = vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')?.[3]
    expect(content).toBe(`Project A\n${banner}\n\n第1章 起航\n\n第一章正文。\n\n第2章 暗潮\n\n第二章正文。\n\n`)
  })

  it('纯文本 TXT 剥离行首引用符并在 Markdown 清理后移除包装等号分隔线', async () => {
    mockCoreAndChapters([
      '# 情节大纲',
      '',
      '## 第1章：雨夜残拓',
      '沈砚收到半块拓片。',
      '',
      '**======**',
      '',
      '# ======',
      '',
      '`======`',
      '',
      '---======---',
      '',
      '> ======',
      '',
      '## 第2章：水下三响',
      '水底传来三声敲击。',
      '',
      '> 本大纲已覆盖至第 10 章（全书 100 章），其余章节将在后续批次继续生成。',
    ].join('\n'))

    const result = await exportNovel(
      { format: 'txt', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )

    expect(result).toEqual({ success: true, path: 'Project A.txt' })
    const content = String(vi.mocked(ipc.invoke).mock.calls.find(([channel]) => channel === 'fs:grant-write-file')?.[3])
    expect(content).toBe([
      'Project A',
      banner,
      '',
      '情节大纲',
      '',
      '第1章：雨夜残拓',
      '沈砚收到半块拓片。',
      '',
      '第2章：水下三响',
      '水底传来三声敲击。',
      '',
      '本大纲已覆盖至第 10 章（全书 100 章），其余章节将在后续批次继续生成。',
      '',
      banner,
      '',
      '第1章 起航',
      '',
      '第一章正文。',
      '',
      '第2章 暗潮',
      '',
      '第二章正文。',
      '',
      '',
    ].join('\n'))
    expect(content).not.toContain('> ')
  })

  it('分章 Markdown 写出大纲后定稿权威变化时中止并如实报告已写入大纲文件', async () => {
    let authorityChecks = 0
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: ProjectSessionContext, channel: string) => {
      if (channel === 'db:draft-export-snapshot') return [
        { draftId: 1, chapterNumber: 1, version: 1, title: '起航', content: '正文一。', ...authority(1) },
      ] as never
      if (channel === 'db:project-core-get') return { synopsis: '# 情节大纲\n\n梗概。' } as never
      if (channel === 'db:draft-export-authority-current') return (++authorityChecks < 3) as never
      throw new Error(`Unexpected channel: ${channel}`)
    }) as never)

    const result = await exportNovel(
      { format: 'split-md', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )

    expect(result).toEqual({
      success: false,
      error: expect.stringMatching(/重新确认导出.*已确认写入: Project A-[^/]+\/00_故事大纲\.md.*可能已写入: 无/u),
    })
    expect(vi.mocked(ipc.invoke).mock.calls.filter(([channel]) => channel === 'fs:grant-write-file').map(call => call[2]))
      .toEqual([expect.stringMatching(/^Project A-[^/]+\/00_故事大纲\.md$/u)])
  })

  it.each(['not_committed', 'unknown'] as const)('分章 Markdown 写入大纲文件失败（%s）时立即停止且不写后续章节', async commitState => {
    mockCoreAndChapters('# 情节大纲\n\n梗概。')
    vi.mocked(ipc.invoke)
      .mockResolvedValueOnce({ success: true } as never)
      .mockResolvedValueOnce({
        success: false,
        commitState,
        failure: commitState === 'not_committed' ? { code: 'SECURE_FS_ALREADY_EXISTS' } : undefined,
        error: 'write failed',
      } as never)

    const result = await exportNovel(
      { format: 'split-md', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )

    expect(result.success).toBe(false)
    if (commitState === 'not_committed') {
      expect(result.error).toMatch(/已确认写入: 无.*确定写入失败: Project A-[^/]+\/00_故事大纲\.md/u)
    } else {
      expect(result.error).toMatch(/可能已写入: Project A-[^/]+\/00_故事大纲\.md.*不要盲目重试/u)
    }
    expect(vi.mocked(ipc.invoke).mock.calls.filter(([channel]) => channel === 'fs:grant-write-file')).toHaveLength(1)
  })

  it('读取大纲期间项目会话过期时中止导出且不创建目录或文件', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: ProjectSessionContext, channel: string) => {
      if (channel === 'db:draft-export-snapshot') return [
        { draftId: 1, chapterNumber: 1, version: 1, title: '起航', content: '正文一。', ...authority(1) },
      ] as never
      if (channel === 'db:project-core-get') {
        setActiveProjectSessionContext({ ...projectSession, leaseId: 'lease-expired' })
        return { synopsis: '# 情节大纲\n\n梗概。' } as never
      }
      throw new Error(`Unexpected channel: ${channel}`)
    }) as never)

    const result = await exportNovel(
      { format: 'split-md', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )

    expect(result).toEqual({ success: false, error: expect.stringContaining('项目会话') })
    expect(ipc.invoke).not.toHaveBeenCalled()
  })

  it('纯文本 TXT 带大纲遇到同名文件冲突时自动改名另存并保留大纲正文', async () => {
    mockCoreAndChapters('# 情节大纲\n\n三幕梗概。', [
      { draftId: 1, chapterNumber: 1, version: 1, title: '起航', content: '第一章正文。', ...authority(1) },
    ])
    vi.mocked(ipc.invoke)
      .mockResolvedValueOnce({ success: false, commitState: 'not_committed', failure: { code: 'SECURE_FS_ALREADY_EXISTS' } } as never)
      .mockResolvedValueOnce({ success: true } as never)

    const result = await exportNovel(
      { format: 'txt', grantId: 'export-grant', includeOutline: true },
      projectSnapshot,
      projectSession,
    )

    expect(result).toMatchObject({ success: true, path: expect.stringMatching(/^Project A-.+\.txt$/u) })
    const writes = vi.mocked(ipc.invoke).mock.calls.filter(([channel]) => channel === 'fs:grant-write-file')
    expect(writes).toHaveLength(2)
    expect(writes[1]?.[3]).toContain('情节大纲\n\n三幕梗概。')
    expect(writes[1]?.[3]).toContain('第1章 起航\n\n第一章正文。')
  })
})
