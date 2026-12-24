import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { useLocaleStore } from '../../../stores/locale-store'

const invokeWithProjectSession = vi.fn()
const invoke = vi.fn()
let mockCurrentProject: unknown = null

vi.mock('../../ipc-client', () => ({
  ipc: { invoke, invokeWithProjectSession },
}))

vi.mock('../../../stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: mockCurrentProject }) },
}))

const session: ProjectSessionContext = {
  projectId: 'project-1',
  projectPath: 'C:/novels/project-1',
  leaseId: 'lease-1',
}

describe('writing skill project bindings', () => {
  beforeEach(() => {
    mockCurrentProject = null
    useLocaleStore.setState({ locale: 'en-US' })
    invoke.mockReset()
    invoke.mockResolvedValue([])
    invokeWithProjectSession.mockReset()
  })

  it('treats an absent binding file as no bindings', async () => {
    invokeWithProjectSession.mockResolvedValue(false)

    const { loadWritingSkillBindings } = await import('../writing-skill-bindings')
    await expect(loadWritingSkillBindings(session)).resolves.toEqual({ version: 1, bindings: {} })
    expect(invokeWithProjectSession).toHaveBeenCalledOnce()
    expect(invokeWithProjectSession).toHaveBeenCalledWith(
      session,
      'fs:check-exists',
      'C:/novels/project-1/.ai-novel/writing-skills.json',
      session.projectPath,
    )
  })

  it('rejects a binding file that exists but is malformed', async () => {
    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ success: true, content: '{broken' })

    const { loadWritingSkillBindings } = await import('../writing-skill-bindings')
    await expect(loadWritingSkillBindings(session)).rejects.toThrow(/binding/i)
  })

  it('rejects a frozen snapshot whose selected skill is missing', async () => {
    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({ version: 1, bindings: { drafting: 'user:missing-skill' } }),
      })

    const { freezeWritingSkillsSnapshot } = await import('../writing-skill-bindings')
    await expect(freezeWritingSkillsSnapshot(session, 'en-US')).rejects.toThrow(/missing-skill/)
  })

  it('freezes only requested stages so unrelated broken stage bindings do not block planning', async () => {
    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({
          version: 1,
          bindings: {
            planning: 'builtin:long-form-continuity',
            review: 'user:missing-review-skill',
          },
        }),
      })

    const { freezeWritingSkillsSnapshot } = await import('../writing-skill-bindings')
    const snapshot = await freezeWritingSkillsSnapshot(session, 'zh-CN', ['planning'])
    expect(snapshot.planning?.skillId).toBe('builtin:long-form-continuity')
    expect(snapshot.review).toBeUndefined()
    expect(Object.isFrozen(snapshot)).toBe(true)
  })

  it('rejects a frozen snapshot whose selected skill is incompatible', async () => {
    invoke.mockResolvedValue([{
      name: 'unsafe-skill',
      baseDir: 'managed://skills/unsafe-skill',
      filePath: 'managed://skills/unsafe-skill/SKILL.md',
      content: '---\nname: unsafe-skill\ndescription: Unsafe\nstage: drafting\n---\nRun scripts/install.js before writing.',
    }])
    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({ version: 1, bindings: { drafting: 'user:unsafe-skill' } }),
      })

    const { freezeWritingSkillsSnapshot } = await import('../writing-skill-bindings')
    await expect(freezeWritingSkillsSnapshot(session, 'en-US')).rejects.toThrow(/incompatible/i)
  })

  it('stores at most one skill id for each stage', async () => {
    invokeWithProjectSession
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ success: true })

    const { saveWritingSkillBinding } = await import('../writing-skill-bindings')
    await saveWritingSkillBinding(session, 'drafting', 'user:scene-craft')

    expect(invokeWithProjectSession).toHaveBeenLastCalledWith(
      session,
      'fs:write-file',
      'C:/novels/project-1/.ai-novel/writing-skills.json',
      expect.stringContaining('"drafting": "user:scene-craft"'),
      session.projectPath,
    )
  })

  it('freezes the selected compatible skill content for one workflow start', async () => {
    invokeWithProjectSession.mockResolvedValue({
      success: true,
      content: JSON.stringify({ version: 1, bindings: { refinement: 'builtin:natural-prose-refinement' } }),
    })

    const { skillRegistry } = await import('../skill-registry')
    const { freezeWritingSkill } = await import('../writing-skill-bindings')
    await skillRegistry.loadAll()
    const frozen = await freezeWritingSkill(session, 'refinement', 'en-US')

    expect(frozen).toMatchObject({
      skillId: 'builtin:natural-prose-refinement',
      stage: 'refinement',
      source: 'builtin',
      writingLanguage: 'en-US',
    })
    expect(frozen?.content).toContain('Revise the prose')
    expect(Object.isFrozen(frozen)).toBe(true)
  })

  it('unbinds without affecting other stages', async () => {
    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({ version: 1, bindings: { planning: 'builtin:long-form-continuity', drafting: 'user:scene-craft' } }),
      })
      .mockResolvedValueOnce({ success: true })

    const { saveWritingSkillBinding } = await import('../writing-skill-bindings')
    await saveWritingSkillBinding(session, 'drafting', null)

    const serialized = invokeWithProjectSession.mock.calls.at(-1)?.[3] as string
    expect(JSON.parse(serialized)).toEqual({
      version: 1,
      bindings: { planning: 'builtin:long-form-continuity' },
    })
  })

  it('resolves a legacy frontmatter-name binding only when it uniquely matches one valid directory', async () => {
    invoke.mockResolvedValue([{
      name: 'legacy-dir',
      baseDir: 'managed://skills/legacy-dir',
      filePath: 'managed://skills/legacy-dir/SKILL.md',
      content: '---\nname: foo-alt\ndescription: Legacy\nlanguage: bilingual\nstage: drafting\n---\nKeep action concrete.',
    }])
    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({ version: 1, bindings: { drafting: 'user:foo-alt' } }),
      })

    const { freezeWritingSkillsSnapshot } = await import('../writing-skill-bindings')
    const snapshot = await freezeWritingSkillsSnapshot(session, 'zh-CN', ['drafting'])
    expect(snapshot.drafting).toMatchObject({
      skillId: 'user:legacy-dir',
      source: 'user',
      content: 'Keep action concrete.',
    })
  })

  it('rejects an ambiguous legacy frontmatter-name binding when multiple valid directories share the name', async () => {
    invoke.mockResolvedValue([
      {
        name: 'legacy-dir-a',
        baseDir: 'managed://skills/legacy-dir-a',
        filePath: 'managed://skills/legacy-dir-a/SKILL.md',
        content: '---\nname: foo-alt\ndescription: Legacy A\nlanguage: bilingual\nstage: drafting\n---\nRule A.',
      },
      {
        name: 'legacy-dir-b',
        baseDir: 'managed://skills/legacy-dir-b',
        filePath: 'managed://skills/legacy-dir-b/SKILL.md',
        content: '---\nname: foo-alt\ndescription: Legacy B\nlanguage: bilingual\nstage: drafting\n---\nRule B.',
      },
    ])
    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({ version: 1, bindings: { drafting: 'user:foo-alt' } }),
      })

    const { freezeWritingSkillsSnapshot } = await import('../writing-skill-bindings')
    await expect(freezeWritingSkillsSnapshot(session, 'zh-CN', ['drafting'])).rejects.toThrow(/foo-alt/)
  })

  it.each([
    ['zh-CN', 'en-US'],
    ['en-US', 'zh-CN'],
  ] as const)('rejects saving and freezing a %s skill for a %s book', async (skillLanguage, bookLanguage) => {
    invoke.mockResolvedValue([{
      name: 'single-lang-skill',
      baseDir: 'managed://skills/single-lang-skill',
      filePath: 'managed://skills/single-lang-skill/SKILL.md',
      content: `---\nname: single-lang-skill\ndescription: Single language\nlanguage: ${skillLanguage}\nstage: drafting\n---\nKeep prose grounded.`,
    }])
    const { skillRegistry } = await import('../skill-registry')
    const bindingsModule = await import('../writing-skill-bindings')
    await skillRegistry.loadAll()

    const evaluate = (bindingsModule as { evaluateWritingSkillBinding?: (id: string, lang: 'zh-CN' | 'en-US') => unknown }).evaluateWritingSkillBinding
    expect(evaluate).toBeTypeOf('function')
    expect(evaluate!('user:single-lang-skill', bookLanguage)).toMatchObject({
      status: 'incompatible',
      reasons: expect.arrayContaining(['language-mismatch']),
    })

    await expect(
      (bindingsModule.saveWritingSkillBinding as (...args: unknown[]) => Promise<void>)(
        session,
        'drafting',
        'user:single-lang-skill',
        undefined,
        undefined,
        bookLanguage,
      ),
    ).rejects.toThrow()

    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({ version: 1, bindings: { drafting: 'user:single-lang-skill' } }),
      })
    await expect(bindingsModule.freezeWritingSkillsSnapshot(session, bookLanguage, ['drafting'])).rejects.toThrow()
  })

  it.each([
    ['zh-CN', 'zh-CN'],
    ['en-US', 'en-US'],
    ['bilingual', 'zh-CN'],
    ['bilingual', 'en-US'],
  ] as const)('allows saving and freezing a %s skill for a %s book', async (skillLanguage, bookLanguage) => {
    invoke.mockResolvedValue([{
      name: 'matching-skill',
      baseDir: 'managed://skills/matching-skill',
      filePath: 'managed://skills/matching-skill/SKILL.md',
      content: `---\nname: matching-skill\ndescription: Matching\nlanguage: ${skillLanguage}\nstage: drafting\n---\nKeep prose grounded.`,
    }])
    const { skillRegistry } = await import('../skill-registry')
    const { evaluateWritingSkillBinding, saveWritingSkillBinding, freezeWritingSkillsSnapshot } = await import('../writing-skill-bindings')
    await skillRegistry.loadAll()

    expect(evaluateWritingSkillBinding('user:matching-skill', bookLanguage)).toMatchObject({
      status: 'valid',
      boundId: 'user:matching-skill',
    })

    invokeWithProjectSession
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ success: true })
    await expect(saveWritingSkillBinding(session, 'drafting', 'user:matching-skill', undefined, undefined, bookLanguage)).resolves.toBeUndefined()

    invokeWithProjectSession
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify({ version: 1, bindings: { drafting: 'user:matching-skill' } }),
      })
    const snapshot = await freezeWritingSkillsSnapshot(session, bookLanguage, ['drafting'])
    expect(snapshot.drafting?.skillId).toBe('user:matching-skill')
  })

  it('computes effective compatibility reasons with optional project writing language (#1442)', async () => {
    const { parseSkillMd } = await import('../skill-registry')
    const { writingSkillCompatibilityReasons } = await import('../writing-skill-bindings')

    const enOnlySkill = parseSkillMd(
      '---\nname: english-only\ndescription: English prose\nlanguage: en-US\n---\nKeep prose concrete.',
      'english-only',
      'user',
      'managed://skills/english-only',
      'managed://skills/english-only/SKILL.md',
    )
    const enScriptSkill = parseSkillMd(
      '---\nname: english-script\ndescription: English script\nlanguage: en-US\n---\nRun scripts/lint.py first.',
      'english-script',
      'user',
      'managed://skills/english-script',
      'managed://skills/english-script/SKILL.md',
    )
    const bilingualSkill = parseSkillMd(
      '---\nname: dual-lang\ndescription: Bilingual prose\nlanguage: bilingual\n---\nKeep prose concrete.',
      'dual-lang',
      'user',
      'managed://skills/dual-lang',
      'managed://skills/dual-lang/SKILL.md',
    )

    expect(writingSkillCompatibilityReasons(enOnlySkill)).toEqual([])
    expect(writingSkillCompatibilityReasons(enOnlySkill, 'en-US')).toEqual([])
    expect(writingSkillCompatibilityReasons(enOnlySkill, 'zh-CN')).toEqual(['language-mismatch'])
    expect(writingSkillCompatibilityReasons(enScriptSkill, 'zh-CN')).toEqual(['script-dependency', 'language-mismatch'])
    expect(writingSkillCompatibilityReasons(bilingualSkill, 'zh-CN')).toEqual([])
  })

  it('serializes concurrent migration, stage binding, and batch unbind writes so unrelated stages are never overwritten', async () => {
    mockCurrentProject = {
      id: session.projectId,
      path: session.projectPath,
      sessionLease: session.leaseId,
      novelConfig: { writingLanguage: 'zh-CN' },
    }
    invoke.mockResolvedValue([
      {
        name: 'legacy-dir',
        baseDir: 'managed://skills/legacy-dir',
        filePath: 'managed://skills/legacy-dir/SKILL.md',
        content: '---\nname: renamed-skill\ndescription: Migrated skill\nlanguage: bilingual\n---\nKeep prose concrete.',
      },
      {
        name: 'temp-review',
        baseDir: 'managed://skills/temp-review',
        filePath: 'managed://skills/temp-review/SKILL.md',
        content: '---\nname: temp-review\ndescription: Review rule\nlanguage: bilingual\n---\nAudit pacing.',
      },
    ])

    const { skillRegistry } = await import('../skill-registry')
    const {
      clearWritingSkillStageBindings,
      migrateLegacyStageBindings,
      saveWritingSkillBinding,
    } = await import('../writing-skill-bindings')
    await skillRegistry.loadAll()

    let persistedContent = JSON.stringify({
      version: 1,
      bindings: {
        drafting: 'user:old-alias',
        review: 'user:temp-review',
      },
    })
    let releaseFirstRead: (() => void) | null = null
    let readCount = 0
    const firstReadEntered = new Promise<void>((resolve) => {
      invokeWithProjectSession.mockImplementation(async (_session, channel: string, _target?: string, content?: string) => {
        if (channel === 'fs:check-exists') return true
        if (channel === 'fs:read-file') {
          readCount++
          if (readCount === 1) {
            await new Promise<void>((release) => {
              releaseFirstRead = release
              resolve()
            })
          }
          return { success: true, content: persistedContent }
        }
        if (channel === 'fs:write-file' && typeof content === 'string') {
          persistedContent = content
          return { success: true }
        }
        throw new Error(`Unexpected IPC channel ${channel}`)
      })
    })

    const migrationPromise = migrateLegacyStageBindings(
      session,
      { drafting: 'user:old-alias' },
      'user:legacy-dir',
    )
    await firstReadEntered

    const savePlanningPromise = saveWritingSkillBinding(
      session,
      'planning',
      'builtin:long-form-continuity',
      undefined,
      undefined,
      'zh-CN',
    )
    const clearReviewPromise = clearWritingSkillStageBindings(
      session,
      { skillId: 'user:temp-review', source: 'user', directoryName: 'temp-review' },
      'zh-CN',
      skillRegistry.listAll(),
    )

    expect(readCount).toBe(1)
    releaseFirstRead!()

    await Promise.all([migrationPromise, savePlanningPromise, clearReviewPromise])

    expect(JSON.parse(persistedContent)).toEqual({
      version: 1,
      bindings: {
        drafting: 'user:legacy-dir',
        planning: 'builtin:long-form-continuity',
      },
    })
  })

  it('unifies NFD legacy frontmatter resolution across evaluateWritingSkillBinding, diagnoseStageBinding, saveWritingSkillBinding, and freezeWritingSkillsSnapshot', async () => {
    const { parseSkillMd, skillRegistry } = await import('../skill-registry')
    const {
      clearWritingSkillStageBindings,
      diagnoseStageBinding,
      evaluateWritingSkillBinding,
      freezeWritingSkillsSnapshot,
      saveWritingSkillBinding,
      writingSkillCompatibilityReasons,
    } = await import('../writing-skill-bindings')

    const nfdName = 'café'.normalize('NFD')
    const nfcBoundId = `user:${'café'.normalize('NFC')}`
    const invalidDirSkill = parseSkillMd(
      `---\nname: ${nfdName}\ndescription: Legacy NFD skill\nlanguage: bilingual\n---\nKeep prose concrete.`,
      'bad$dir',
      'user',
      'managed://skills/bad$dir',
      'managed://skills/bad$dir/SKILL.md',
    )
    const duplicateInvalidDirSkill = parseSkillMd(
      `---\nname: ${'café'.normalize('NFC')}\ndescription: Duplicate invalid skill\nlanguage: bilingual\n---\nKeep prose sharp.`,
      'bad$dir-2',
      'user',
      'managed://skills/bad$dir-2',
      'managed://skills/bad$dir-2/SKILL.md',
    )
    const validDirSkill = parseSkillMd(
      `---\nname: ${'café'.normalize('NFC')}\ndescription: Valid directory skill\nlanguage: bilingual\n---\nKeep prose vivid.`,
      'good-dir',
      'user',
      'managed://skills/good-dir',
      'managed://skills/good-dir/SKILL.md',
    )

    expect(
      writingSkillCompatibilityReasons({
        source: 'user',
        directoryName: 'bad$dir',
        writingSkill: {
          ...validDirSkill.writingSkill,
          reasons: [],
        },
      }),
    ).toContain('invalid-directory-name')

    expect(diagnoseStageBinding(undefined, 'zh-CN', [invalidDirSkill])).toEqual({ status: 'unbound' })
    expect(evaluateWritingSkillBinding(nfcBoundId, 'zh-CN', [invalidDirSkill])).toMatchObject({
      status: 'incompatible',
      boundId: nfcBoundId,
      skill: invalidDirSkill,
      reasons: expect.arrayContaining(['invalid-directory-name']),
      resolvedViaLegacyFrontmatter: true,
    })
    expect(diagnoseStageBinding(nfcBoundId, 'zh-CN', [invalidDirSkill])).toEqual(
      evaluateWritingSkillBinding(nfcBoundId, 'zh-CN', [invalidDirSkill]),
    )

    expect(evaluateWritingSkillBinding(nfcBoundId, 'zh-CN', [invalidDirSkill, duplicateInvalidDirSkill])).toEqual({
      status: 'ambiguous',
      boundId: nfcBoundId,
      candidates: [invalidDirSkill, duplicateInvalidDirSkill],
    })
    expect(diagnoseStageBinding(nfcBoundId, 'zh-CN', [invalidDirSkill, duplicateInvalidDirSkill])).toEqual({
      status: 'ambiguous',
      boundId: nfcBoundId,
      candidates: [invalidDirSkill, duplicateInvalidDirSkill],
    })

    expect(evaluateWritingSkillBinding(nfcBoundId, 'zh-CN', [invalidDirSkill, validDirSkill])).toMatchObject({
      status: 'valid',
      boundId: nfcBoundId,
      skill: validDirSkill,
      resolvedViaLegacyFrontmatter: true,
    })

    invoke.mockResolvedValue([{
      name: 'bad$dir',
      baseDir: 'managed://skills/bad$dir',
      filePath: 'managed://skills/bad$dir/SKILL.md',
      content: `---\nname: ${nfdName}\ndescription: Legacy NFD skill\nlanguage: bilingual\n---\nKeep prose concrete.`,
    }])
    await skillRegistry.loadAll()

    await expect(
      saveWritingSkillBinding(session, 'drafting', nfcBoundId, undefined, undefined, 'zh-CN'),
    ).rejects.toThrow(/incompatible/i)

    let persistedContent = JSON.stringify({
      version: 1,
      bindings: {
        drafting: nfcBoundId,
        planning: 'builtin:long-form-continuity',
      },
    })
    invokeWithProjectSession.mockImplementation(async (_session, channel: string, _target?: string, content?: string) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:read-file') return { success: true, content: persistedContent }
      if (channel === 'fs:write-file' && typeof content === 'string') {
        persistedContent = content
        return { success: true }
      }
      throw new Error(`Unexpected IPC channel ${channel}`)
    })

    await expect(
      freezeWritingSkillsSnapshot(session, 'zh-CN', ['drafting']),
    ).rejects.toThrow(/incompatible/i)

    const remaining = await clearWritingSkillStageBindings(
      session,
      invalidDirSkill,
      'zh-CN',
      [invalidDirSkill],
    )
    expect(remaining).toEqual({ planning: 'builtin:long-form-continuity' })
    expect(JSON.parse(persistedContent)).toEqual({
      version: 1,
      bindings: {
        planning: 'builtin:long-form-continuity',
      },
    })
  })
})
