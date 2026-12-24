import { beforeEach, describe, expect, it, vi } from 'vitest'

type ProjectStub = {
  id: string
  path: string
  sessionLease: string
} | null

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listProjectWritingSkills: vi.fn(),
  currentProject: {
    id: 'project-1',
    path: 'C:/novels/project-1',
    sessionLease: 'lease-1',
  } as ProjectStub,
}))

vi.mock('../../ipc-client', () => ({
  ipc: {
    invoke: mocks.invoke,
    listProjectWritingSkills: mocks.listProjectWritingSkills,
    isElectron: true,
  },
}))

vi.mock('../../../stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: mocks.currentProject }) },
}))

describe('project skill directory loading via main-process skills:list-project', () => {
  beforeEach(() => {
    mocks.currentProject = {
      id: 'project-1',
      path: 'C:/novels/project-1',
      sessionLease: 'lease-1',
    }
    mocks.invoke.mockReset()
    mocks.invoke.mockResolvedValue([])
    mocks.listProjectWritingSkills.mockReset()
    mocks.listProjectWritingSkills.mockResolvedValue([])
  })

  it('loads project skills in a single main-process listProjectWritingSkills call without renderer fs loops', async () => {
    const { skillRegistry } = await import('../skill-registry')
    await expect(skillRegistry.loadAll()).resolves.toBeUndefined()

    expect(mocks.listProjectWritingSkills).toHaveBeenCalledOnce()
    expect(mocks.listProjectWritingSkills).toHaveBeenCalledWith(
      'C:/novels/project-1',
      expect.objectContaining({ projectId: 'project-1', projectPath: 'C:/novels/project-1', leaseId: 'lease-1' }),
    )
  })

  it('does not hide project skill directory access failures', async () => {
    const denied = new Error(
      "Error invoking remote method 'skills:list-project': Error: EACCES: permission denied",
    )
    mocks.listProjectWritingSkills.mockRejectedValueOnce(denied)

    const { skillRegistry } = await import('../skill-registry')
    await expect(skillRegistry.loadAll()).rejects.toBe(denied)
  })

  it('keeps builtin skills available from a cold start when project skill check fails', async () => {
    const err = new Error('PROJECT_FILE_READ_FAILED')
    mocks.listProjectWritingSkills.mockRejectedValueOnce(err)

    vi.resetModules()
    const { skillRegistry } = await import('../skill-registry')
    expect(skillRegistry.size).toBe(0)
    await expect(skillRegistry.loadAll()).rejects.toBe(err)
    expect(skillRegistry.listAll().some(skill => skill.skillId === 'builtin:natural-prose-refinement')).toBe(true)
  })

  it('keeps loaded project skills visible while a later reload is still awaiting skills:list-project', async () => {
    const entry = {
      name: 'scene-voice',
      baseDir: 'C:/novels/project-1/.ai-novel/skills/scene-voice',
      filePath: 'C:/novels/project-1/.ai-novel/skills/scene-voice/SKILL.md',
      content: '---\nname: scene-voice\ndescription: Steady voice\n---\nKeep the voice steady.',
      bundle: { status: 'intact' as const, files: [] },
    }
    let releaseList: (entries: typeof entry[]) => void = () => {}
    let holdList = false
    mocks.listProjectWritingSkills.mockImplementation(async () => (
      holdList ? new Promise<typeof entry[]>(resolve => { releaseList = resolve }) : [entry]
    ))

    vi.resetModules()
    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()
    expect(skillRegistry.getById('project:scene-voice')).toBeDefined()

    holdList = true
    const reload = skillRegistry.loadAll()
    await vi.waitFor(() => expect(mocks.listProjectWritingSkills).toHaveBeenCalledTimes(2))
    expect(skillRegistry.getById('project:scene-voice')).toBeDefined()
    releaseList([entry])
    await reload
    expect(skillRegistry.getById('project:scene-voice')).toBeDefined()
  })

  it('preserves lossless rawMarkdown and bundledFiles on LoadedSkill and never commits stale project skills after a session switch', async () => {
    const rawMarkdown = '---\n名称：金庸武侠：古风润色\n语言：中文\n阶段：修稿\n---\n参考 references/武侠词表.md。'
    const refFile = { path: 'references/武侠词表.md', content: '刀光剑影讲究方位与轻重。' }
    mocks.listProjectWritingSkills.mockResolvedValueOnce([
      {
        name: '金庸武侠-古风润色',
        baseDir: 'C:/novels/project-1/.ai-novel/skills/金庸武侠-古风润色',
        filePath: 'C:/novels/project-1/.ai-novel/skills/金庸武侠-古风润色/SKILL.md',
        content: rawMarkdown,
        bundle: { status: 'intact', files: [refFile] },
        bundledFiles: [refFile],
      },
      {
        name: '损坏项目技能',
        baseDir: 'C:/novels/project-1/.ai-novel/skills/损坏项目技能',
        filePath: 'C:/novels/project-1/.ai-novel/skills/损坏项目技能/SKILL.md',
        content: '---\n名称：损坏项目技能\n语言：中文\n---\n参考 references/缺失词表.md。',
        bundle: { status: 'damaged' },
      },
    ])

    vi.resetModules()
    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    const intact = skillRegistry.getById('project:金庸武侠-古风润色')
    expect(intact).toBeDefined()
    expect(intact?.rawMarkdown).toBe(rawMarkdown)
    expect(intact?.rawMarkdown).not.toContain('## references/武侠词表.md')
    expect(intact?.bundledFiles).toEqual([refFile])
    expect(intact?.content).toContain(refFile.content)

    const builtin = skillRegistry.getById('builtin:long-form-continuity')
    expect(builtin?.rawMarkdown).toMatch(/^---\n[\s\S]*\n---\n/u)
    expect(builtin?.bundledFiles).toEqual([])

    const damaged = skillRegistry.getById('project:损坏项目技能')
    expect(damaged?.bundledFiles).toEqual([])
    expect(damaged?.writingSkill).toMatchObject({
      compatible: false,
      reasons: expect.arrayContaining(['bundle-damaged']),
    })

    let resolveStaleProject!: (entries: unknown[]) => void
    mocks.listProjectWritingSkills.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStaleProject = resolve
    }))
    skillRegistry.clear()
    const staleLoad = skillRegistry.loadAll()
    await vi.waitFor(() => expect(mocks.listProjectWritingSkills).toHaveBeenCalledTimes(2))
    mocks.currentProject = {
      id: 'project-2',
      path: 'C:/novels/project-2',
      sessionLease: 'lease-2',
    }
    resolveStaleProject([
      {
        name: '过期项目技能',
        baseDir: 'C:/novels/project-1/.ai-novel/skills/过期项目技能',
        filePath: 'C:/novels/project-1/.ai-novel/skills/过期项目技能/SKILL.md',
        content: '---\n名称：过期项目技能\n---\n不应进入 project-2。',
        bundle: { status: 'intact', files: [] },
      },
    ])
    await staleLoad
    expect(skillRegistry.getById('project:过期项目技能')).toBeUndefined()
  })
})
