import { getBuiltinWritingSkills, readBuiltinWritingSkill } from '../../../shared/builtin-writing-skills'
import { inspectWritingSkillMarkdown } from '../../../shared/writing-skills'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.fn()

vi.mock('../../ipc-client', () => ({ ipc: { invoke } }))
vi.mock('../../../stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: null }) },
}))

describe('writing skill registry identity and tool exposure', () => {
  beforeEach(() => invoke.mockReset())

  it('uses the shared frontmatter parser so quoted names produce bindable ids without quotes', async () => {
    invoke.mockResolvedValue([{
      name: 'quoted-skill',
      baseDir: 'managed://skills/quoted-skill',
      filePath: 'managed://skills/quoted-skill/SKILL.md',
      content: '---\nname: "quoted-skill"\ndescription: "Quoted metadata"\nstage: "drafting"\n---\nUse concrete action.',
    }])

    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    expect(skillRegistry.getById('user:quoted-skill')).toMatchObject({
      metadata: { name: 'quoted-skill', description: 'Quoted metadata' },
    })
    expect(skillRegistry.getById('user:"quoted-skill"')).toBeUndefined()
  })

  it('loads a user folder skill as one bindable prompt with its cited references merged', async () => {
    const contentSha256 = 'b'.repeat(64)
    invoke.mockResolvedValue([{
      name: 'scene-voice',
      baseDir: 'managed://skills/scene-voice',
      filePath: 'managed://skills/scene-voice/SKILL.md',
      content: '---\nname: scene-voice\ndescription: Voice\n---\nFollow references/voice.md.',
      contentSha256,
      bundle: { status: 'intact', files: [{ path: 'references/voice.md', content: 'Stay in close third person.' }] },
    }])

    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    const skill = skillRegistry.getById('user:scene-voice')
    expect(skill?.writingSkill).toMatchObject({ compatible: true, bundledFiles: ['references/voice.md'] })
    expect(skill?.content).toContain('Stay in close third person.')
    expect(skill?.contentSha256).toBe(contentSha256)
    expect((skill as unknown as { rawMarkdown?: string })?.rawMarkdown).toBe(
      '---\nname: scene-voice\ndescription: Voice\n---\nFollow references/voice.md.',
    )
    expect((skill as unknown as { bundledFiles?: unknown })?.bundledFiles).toEqual([
      { path: 'references/voice.md', content: 'Stay in close third person.' },
    ])
  })

  it('lists a user skill whose installed reference files were damaged as unbindable', async () => {
    invoke.mockResolvedValue([{
      name: 'scene-voice',
      baseDir: 'managed://skills/scene-voice',
      filePath: 'managed://skills/scene-voice/SKILL.md',
      content: '---\nname: scene-voice\ndescription: Voice\n---\nFollow references/voice.md.',
      bundle: { status: 'damaged' },
    }])

    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    expect(skillRegistry.getById('user:scene-voice')?.writingSkill).toMatchObject({ compatible: false, reasons: expect.arrayContaining(['bundle-damaged']) })
  })

  it('serializes atomic reloads without exposing a cleared or partial registry', async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(next => { resolve = next })
      return { promise, resolve }
    }
    const firstUserRead = deferred<unknown[]>()
    const secondUserRead = deferred<unknown[]>()
    const { parseSkillMd, skillRegistry } = await import('../skill-registry')
    const previous = parseSkillMd(
      '---\nname: previous-user-skill\ndescription: Previous\nstage: drafting\n---\nKeep prior content.',
      'previous-user-skill',
      'user',
      'managed://skills/previous-user-skill',
      'managed://skills/previous-user-skill/SKILL.md',
    )
    skillRegistry.clear()
    skillRegistry.register(previous)
    invoke
      .mockReturnValueOnce(firstUserRead.promise)
      .mockReturnValueOnce(secondUserRead.promise)

    const firstLoad = skillRegistry.loadAll()
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    const secondLoad = skillRegistry.loadAll()

    expect(invoke).toHaveBeenCalledOnce()
    expect(skillRegistry.getById('user:previous-user-skill')).toBe(previous)

    firstUserRead.resolve([])
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    secondUserRead.resolve([])
    await Promise.all([firstLoad, secondLoad])
    expect(skillRegistry.getById('builtin:long-form-continuity')).toBeDefined()
  })

  it('keeps same-named builtin and user skills separate by scoped directory id', async () => {
    invoke.mockResolvedValue([
      {
        name: 'writing-coach',
        baseDir: 'managed://skills/writing-coach',
        filePath: 'managed://skills/writing-coach/SKILL.md',
        content: '---\nname: writing-coach\ndescription: User writing coach\nstage: refinement\n---\nUse concrete prose.',
      },
      {
        name: 'scene-craft',
        baseDir: 'managed://skills/scene-craft',
        filePath: 'managed://skills/scene-craft/SKILL.md',
        content: '---\nname: scene-craft\ndescription: Scene craft\nstage: drafting\n---\nUse concrete action.',
      },
    ])

    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    expect(skillRegistry.getById('builtin:writing-coach')?.source).toBe('builtin')
    expect(skillRegistry.getById('user:writing-coach')?.source).toBe('user')
    expect(skillRegistry.getById('user:scene-craft')?.source).toBe('user')
  })

  it('uses directory names as unique external skill ids even when frontmatter names differ or collide', async () => {
    invoke.mockResolvedValue([
      {
        name: 'legacy-foo',
        baseDir: 'managed://skills/legacy-foo',
        filePath: 'managed://skills/legacy-foo/SKILL.md',
        content: '---\nname: foo-alt\ndescription: First alt\nstage: drafting\n---\nUse concrete beats.',
      },
      {
        name: 'legacy-bar',
        baseDir: 'managed://skills/legacy-bar',
        filePath: 'managed://skills/legacy-bar/SKILL.md',
        content: '---\nname: foo-alt\ndescription: Second alt\nstage: drafting\n---\nKeep pacing tight.',
      },
    ])

    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    expect(skillRegistry.getById('user:legacy-foo')).toMatchObject({
      directoryName: 'legacy-foo',
      skillId: 'user:legacy-foo',
      metadata: { name: 'foo-alt', description: 'First alt' },
    })
    expect(skillRegistry.getById('user:legacy-bar')).toMatchObject({
      directoryName: 'legacy-bar',
      skillId: 'user:legacy-bar',
      metadata: { name: 'foo-alt', description: 'Second alt' },
    })
    expect(skillRegistry.getById('user:foo-alt')).toBeUndefined()
  })

  it('forms bindable ids for Chinese and single-space directory names while marking unsafe directory names incompatible', async () => {
    invoke.mockResolvedValue([
      {
        name: '中文技能',
        baseDir: 'managed://skills/中文技能',
        filePath: 'managed://skills/中文技能/SKILL.md',
        content: '---\n名称：金庸武侠：古风润色\n描述：中文目录技能\n阶段：写作\n---\n保持动作具象。',
      },
      {
        name: 'my skill',
        baseDir: 'managed://skills/my skill',
        filePath: 'managed://skills/my skill/SKILL.md',
        content: '---\nname: space-folder\ndescription: Single-space folder\nstage: drafting\n---\nKeep action concrete.',
      },
      {
        name: '.hidden-skill',
        baseDir: 'managed://skills/.hidden-skill',
        filePath: 'managed://skills/.hidden-skill/SKILL.md',
        content: '---\nname: hidden-frontmatter\ndescription: Leading dot\nstage: drafting\n---\nKeep action concrete.',
      },
      {
        name: 'bad  dir',
        baseDir: 'managed://skills/bad  dir',
        filePath: 'managed://skills/bad  dir/SKILL.md',
        content: '---\nname: double-space\ndescription: Consecutive spaces\nstage: drafting\n---\nKeep action concrete.',
      },
    ])

    const { skillRegistry } = await import('../skill-registry')
    await skillRegistry.loadAll()

    expect(skillRegistry.getById('user:中文技能')).toMatchObject({
      directoryName: '中文技能',
      skillId: 'user:中文技能',
      metadata: { name: '金庸武侠：古风润色' },
      writingSkill: { compatible: true, reasons: [] },
    })
    expect(skillRegistry.getById('user:my skill')).toMatchObject({
      directoryName: 'my skill',
      skillId: 'user:my skill',
      writingSkill: { compatible: true, reasons: [] },
    })

    const userSkills = skillRegistry.listBySource('user')
    for (const dir of ['.hidden-skill', 'bad  dir']) {
      const skill = userSkills.find(entry => entry.directoryName === dir)
      expect(skill, dir).toBeDefined()
      expect(skill?.writingSkill.compatible).toBe(false)
      expect(skill?.writingSkill.reasons).toContain('invalid-directory-name')
      expect(skill?.skillId).not.toMatch(/^(?:builtin|user|project):/u)
    }
    expect(skillRegistry.getById('user:hidden-frontmatter')).toBeUndefined()
    expect(skillRegistry.getById('user:double-space')).toBeUndefined()
  })

})


it('pure builtin data keeps all eight skills bilingual, self-contained, and under 8192 bytes', async () => {
  invoke.mockResolvedValue([])
  const { skillRegistry } = await import('../skill-registry')
  await skillRegistry.loadAll()
  const data = getBuiltinWritingSkills()
  expect(data).toHaveLength(8)
  const legacyToolPattern = /\b(?:read_drafts|read_architecture|read_project_state|read_characters|list_chapters)\b/u
  for (const entry of data) {
    expect(entry.writingSkill?.compatible, entry.metadata.name).toBe(true)
    expect(entry.writingSkill?.reasons, entry.metadata.name).toEqual([])
    expect(skillRegistry.getById(`builtin:${entry.metadata.name}`)).toMatchObject({
      directoryName: entry.metadata.name,
      skillId: `builtin:${entry.metadata.name}`,
    })
    for (const language of ['zh-CN', 'en-US'] as const) {
      const raw = readBuiltinWritingSkill(entry.metadata.name, language)
      expect(raw, `${entry.metadata.name}:${language}`).toBeDefined()
      const inspected = inspectWritingSkillMarkdown(raw!)
      expect(inspected.metadata).toEqual(entry.writingSkill!.metadata)
      expect(inspected.content).toBe(entry.localizedContent?.[language] ?? entry.content)
      expect(inspected.compatible, `${entry.metadata.name}:${language}`).toBe(true)
      expect(inspected.reasons, `${entry.metadata.name}:${language}`).toEqual([])
      expect(inspected.utf8Bytes, `${entry.metadata.name}:${language}`).toBeLessThan(8192)
      expect(inspected.content, `${entry.metadata.name}:${language}`).not.toMatch(legacyToolPattern)
      if (language === 'en-US') {
        expect(inspected.content, entry.metadata.name).not.toMatch(/[\u3400-\u9fff]/u)
      }
    }
  }

  const continuity = skillRegistry.getById('builtin:long-form-continuity')
  expect(continuity).toMatchObject({
    metadata: {
      name: 'long-form-continuity',
      displayName: '长篇连续性与场景推进',
    },
    writingSkill: {
      suggestedStage: 'planning',
      compatible: true,
      metadata: {
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    },
  })
  expect(readBuiltinWritingSkill('long-form-continuity', 'zh-CN')).toContain('stage: "planning, drafting"')
  expect(readBuiltinWritingSkill('long-form-continuity', 'en-US')).toContain('stage: "planning, drafting"')

  const proseRefinement = skillRegistry.getById('builtin:natural-prose-refinement')
  expect(proseRefinement).toMatchObject({
    metadata: { version: '1.1.0', displayName: '自然语言润色' },
    writingSkill: { suggestedStage: 'refinement', compatible: true },
  })
  expect(proseRefinement?.writingSkill.metadata && 'stages' in proseRefinement.writingSkill.metadata).toBe(false)
  const proseZh = readBuiltinWritingSkill('natural-prose-refinement', 'zh-CN')!
  const proseEn = readBuiltinWritingSkill('natural-prose-refinement', 'en-US')!
  for (const ruleHeading of ['机械重复', '台词解说', '套路化收束', '空泛总结', '修饰堆砌', '静态填充', '过度解释', '情绪直说']) {
    expect(proseZh).toContain(ruleHeading)
  }
  for (const ruleHeading of [
    'Mechanical repetition',
    'Expository dialogue',
    'Formulaic endings',
    'Abstract summary',
    'Modifier piling',
    'Static filler',
    'Over-explanation',
    'Direct emotion telling',
  ]) {
    expect(proseEn).toContain(ruleHeading)
  }

  const traceReview = skillRegistry.getById('builtin:ai-trace-review')
  expect(traceReview).toMatchObject({
    metadata: {
      name: 'ai-trace-review',
      displayName: 'AI 写作痕迹审阅',
      version: '1.0.0',
    },
    writingSkill: {
      suggestedStage: 'review',
      compatible: true,
      metadata: { displayName: 'AI Writing Trace Review', stage: 'review' },
    },
  })
  const traceZh = readBuiltinWritingSkill('ai-trace-review', 'zh-CN')!
  const traceEn = readBuiltinWritingSkill('ai-trace-review', 'en-US')!
  expect(traceZh).toContain('原句')
  expect(traceEn.toLowerCase()).toContain('quote')

  data[0].content = '被修改的副本'
  expect(getBuiltinWritingSkills()[0].content).not.toBe(data[0].content)
  expect(readBuiltinWritingSkill('不存在', 'zh-CN')).toBeUndefined()
})
