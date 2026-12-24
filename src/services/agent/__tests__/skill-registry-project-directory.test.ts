import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  invokeWithProjectSession: vi.fn(),
}))

const currentProject = {
  id: 'project-1',
  path: 'C:/novels/project-1',
  sessionLease: 'lease-1',
}

vi.mock('../../ipc-client', () => ({
  ipc: {
    invoke: mocks.invoke,
    invokeWithProjectSession: mocks.invokeWithProjectSession,
    isElectron: true,
  },
}))

vi.mock('../../../stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject }) },
}))

describe('project skill directory loading', () => {
  beforeEach(() => {
    mocks.invoke.mockReset()
    mocks.invoke.mockResolvedValue([])
    mocks.invokeWithProjectSession.mockReset()
  })

  it('does not list an absent optional project skills directory', async () => {
    mocks.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
      if (channel === 'fs:check-exists') return false
      throw new Error(`unexpected channel: ${channel}`)
    })

    const { skillRegistry } = await import('../skill-registry')
    await expect(skillRegistry.loadAll()).resolves.toBeUndefined()

    expect(mocks.invokeWithProjectSession).toHaveBeenCalledOnce()
    expect(mocks.invokeWithProjectSession).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'project-1', leaseId: 'lease-1' }),
      'fs:check-exists',
      'C:/novels/project-1/.ai-novel/skills',
      currentProject.path,
    )
  })

  it('treats a skill directory removed after the existence check as missing', async () => {
    mocks.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:list-dir') throw new Error("Error invoking remote method 'fs:list-dir': Error: PROJECT_FILE_NOT_FOUND")
      throw new Error(`unexpected channel: ${channel}`)
    })

    const { skillRegistry } = await import('../skill-registry')
    await expect(skillRegistry.loadAll()).resolves.toBeUndefined()
  })

  it('does not hide project skill directory access failures', async () => {
    const denied = new Error(
      "Error invoking remote method 'fs:list-dir': Error: EACCES: permission denied",
    )
    mocks.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:list-dir') throw denied
      throw new Error(`unexpected channel: ${channel}`)
    })

    const { skillRegistry } = await import('../skill-registry')

    await expect(skillRegistry.loadAll()).rejects.toBe(denied)
  })

  it('lists an existing project skills directory normally', async () => {
    mocks.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:list-dir') return []
      throw new Error(`unexpected channel: ${channel}`)
    })

    const { skillRegistry } = await import('../skill-registry')
    await expect(skillRegistry.loadAll()).resolves.toBeUndefined()

    expect(mocks.invokeWithProjectSession.mock.calls.map(([, channel]) => channel)).toEqual([
      'fs:check-exists',
      'fs:list-dir',
    ])
  })

  it('keeps builtin skills available from a cold start when project skill check fails', async () => {
    const err = new Error('PROJECT_FILE_READ_FAILED')
    mocks.invokeWithProjectSession.mockRejectedValueOnce(err)

    vi.resetModules()
    const { skillRegistry } = await import('../skill-registry')
    expect(skillRegistry.size).toBe(0)
    await expect(skillRegistry.loadAll()).rejects.toBe(err)
    expect(skillRegistry.listAll().some(skill => skill.skillId === 'builtin:natural-prose-refinement')).toBe(true)
  })

  it('keeps loaded project skills visible while a later reload is still reading the project folder', async () => {
    let releaseCheck: (exists: boolean) => void = () => {}
    let holdCheck = false
    mocks.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
      if (channel === 'fs:check-exists') return holdCheck ? new Promise<boolean>(resolve => { releaseCheck = resolve }) : true
      if (channel === 'fs:list-dir') return [{ name: 'scene-voice', isDir: true, path: 'C:/novels/project-1/.ai-novel/skills/scene-voice' }]
      if (channel === 'fs:read-file') return { success: true, content: '---\nname: scene-voice\ndescription: Steady voice\n---\nKeep the voice steady.' }
      throw new Error(`unexpected channel: ${channel}`)
    })

    vi.resetModules()
    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()
    expect(skillRegistry.getById('project:scene-voice')).toBeDefined()

    holdCheck = true
    const reload = skillRegistry.loadAll()
    await vi.waitFor(() => expect(mocks.invokeWithProjectSession.mock.calls.filter(([, channel]) => channel === 'fs:check-exists')).toHaveLength(2))
    expect(skillRegistry.getById('project:scene-voice')).toBeDefined()
    releaseCheck(true)
    await reload
    expect(skillRegistry.getById('project:scene-voice')).toBeDefined()
  })

  it('loads a Chinese project skill together with its .pagekin-bundle.json references and flags damaged project bundles', async () => {
    const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
    const base = 'C:/novels/project-1/.ai-novel/skills'
    const intactDir = `${base}/金庸武侠-古风润色`
    const damagedDir = `${base}/损坏项目技能`
    const refContent = '刀光剑影讲究方位与轻重。'
    const files: Record<string, string> = {
      [`${intactDir}/SKILL.md`]: '---\n名称：金庸武侠：古风润色\n语言：中文\n阶段：修稿\n---\n参考 references/武侠词表.md。',
      [`${intactDir}/.pagekin-bundle.json`]: JSON.stringify({
        version: 1,
        files: [{ path: 'references/武侠词表.md', sha256: sha256(refContent) }],
      }),
      [`${intactDir}/references/武侠词表.md`]: refContent,
      [`${damagedDir}/SKILL.md`]: '---\n名称：损坏项目技能\n语言：中文\n---\n参考 references/缺失词表.md。',
      [`${damagedDir}/.pagekin-bundle.json`]: JSON.stringify({
        version: 1,
        files: [{ path: 'references/缺失词表.md', sha256: sha256('原文') }],
      }),
      [`${damagedDir}/references/缺失词表.md`]: '被篡改的内容',
    }

    mocks.invokeWithProjectSession.mockImplementation(async (_session, channel, targetPath: string) => {
      if (channel === 'fs:check-exists') return targetPath === base
      if (channel === 'fs:list-dir') {
        return [
          { name: '金庸武侠-古风润色', isDir: true, path: intactDir },
          { name: '损坏项目技能', isDir: true, path: damagedDir },
        ]
      }
      if (channel === 'fs:read-file') {
        if (Object.hasOwn(files, targetPath)) return { success: true, content: files[targetPath] }
        return { success: false, content: '', failure: { code: 'PROJECT_FILE_NOT_FOUND' } }
      }
      throw new Error(`unexpected channel: ${channel}`)
    })

    vi.resetModules()
    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    const intact = skillRegistry.getById('project:金庸武侠-古风润色')
    expect(intact).toBeDefined()
    expect(intact?.metadata.name).toBe('金庸武侠：古风润色')
    expect(intact?.writingSkill).toMatchObject({
      compatible: true,
      reasons: [],
      bundledFiles: ['references/武侠词表.md'],
    })
    expect(intact?.content).toContain(refContent)

    const damaged = skillRegistry.getById('project:损坏项目技能')
    expect(damaged?.writingSkill).toMatchObject({
      compatible: false,
      reasons: expect.arrayContaining(['bundle-damaged']),
    })
  })
})
