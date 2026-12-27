import { describe, expect, it, vi } from 'vitest'
import { selectCopy, type LocalizedText } from '../../../i18n/core'
import type { InterfaceLocale } from '../../../i18n/types'
import { getBuiltinWritingSkills, readBuiltinWritingSkill } from '../../../shared/builtin-writing-skills'
import {
  inspectInstalledWritingSkill,
  inspectLocalWritingSkill,
  inspectWritingSkillMarkdown,
  isValidWritingSkillHumanName,
} from '../../../shared/writing-skills'

vi.mock('../../../services/ipc-client', () => ({ ipc: { isElectron: false, invoke: vi.fn() } }))
vi.mock('../../../stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: null }) },
}))

import { parseSkillMd, type LoadedSkill } from '../../../services/agent/skill-registry'
import {
  buildForkedSkillMarkdown,
  buildSaveCustomSkillRequest,
  evaluateEditorDraft,
  languageLabel,
  suggestForkSkillName,
} from '../skill-settings-model'

function textFor(locale: InterfaceLocale): LocalizedText {
  return (zh, en, ja, params) => selectCopy(locale, zh, en, ja, params)
}

function builtinLoadedSkills(): LoadedSkill[] {
  return getBuiltinWritingSkills().map(entry => ({
    metadata: { ...entry.metadata },
    directoryName: entry.metadata.name,
    content: entry.content,
    rawMarkdown: readBuiltinWritingSkill(entry.metadata.name, 'zh-CN')!,
    bundledFiles: [],
    source: 'builtin',
    baseDir: '',
    filePath: `builtin://${entry.metadata.name}`,
    skillId: `builtin:${entry.metadata.name}`,
    writingSkill: entry.writingSkill,
    localizedContent: entry.localizedContent,
  }))
}

describe('skill-settings-model fork, block scalar, and editor draft rules', () => {
  it('rewrites forked builtin skills from bilingual to the actual single-language body and aligns name and description language with preferredLanguage', () => {
    const builtins = builtinLoadedSkills()
    const trace = builtins.find(item => item.directoryName === 'ai-trace-review')!

    const forkedZhOnJaUi = buildForkedSkillMarkdown(trace, builtins, 'ja-JP', 'zh-CN', textFor('ja-JP'))
    const inspectedZh = inspectLocalWritingSkill(forkedZhOnJaUi)
    expect(inspectedZh.compatible).toBe(true)
    expect(inspectedZh.metadata.language).toBe('zh-CN')
    expect(inspectedZh.metadata.name).toBe('AI 写作痕迹审阅（自定义）')
    expect(inspectedZh.metadata.description).toBe(trace.metadata.description)
    expect(inspectedZh.content).toContain('机械重复')

    const forkedZhOnEnUi = buildForkedSkillMarkdown(trace, builtins, 'en-US', 'zh-CN', textFor('en-US'))
    expect(inspectLocalWritingSkill(forkedZhOnEnUi).metadata.name).toBe('AI 写作痕迹审阅（自定义）')

    const prose = builtins.find(item => item.directoryName === 'natural-prose-refinement')!
    const forkedEnOnZhUi = buildForkedSkillMarkdown(prose, builtins, 'zh-CN', 'en-US', textFor('zh-CN'))
    const inspectedEn = inspectLocalWritingSkill(forkedEnOnZhUi)
    expect(inspectedEn.compatible).toBe(true)
    expect(inspectedEn.metadata.language).toBe('en-US')
    expect(inspectedEn.metadata.name).toBe('Natural Prose Refinement (Custom)')
    expect(inspectedEn.metadata.description).toContain('Reduces formulaic phrasing during revision')
    expect(inspectedEn.content).toContain('Mechanical repetition')
    expect(inspectedEn.content).not.toMatch(/[\u3400-\u9fff]/u)
  })

  it('preserves unrewritten block-scalar continuation lines verbatim when forking custom skills so indented keys do not truncate or expose tools', () => {
    const customBlockSkill = parseSkillMd(
      [
        '---',
        'name: Hero Voice',
        'description: |',
        '  name: Hero',
        '  标题：示例',
        '  tools: sword',
        '',
        '  scripts: none',
        'stage: drafting',
        '---',
        'Write concrete scenes.',
      ].join('\n'),
      'hero-voice',
      'user',
      'managed://skills/hero-voice',
      'managed://skills/hero-voice/SKILL.md',
      undefined,
      { status: 'intact', files: [] },
    )

    const forked = buildForkedSkillMarkdown(customBlockSkill, [customBlockSkill], 'en-US', 'en-US', textFor('en-US'))
    expect(forked).toContain('description: |\n  name: Hero\n  标题：示例\n  tools: sword\n\n  scripts: none\nstage: drafting')

    const inspected = inspectLocalWritingSkill(forked)
    expect(inspected.compatible).toBe(true)
    expect(inspected.reasons).toEqual([])
    expect(inspected.metadata.name).toBe('Hero Voice (Custom)')
    expect(inspected.metadata.displayName).toBeUndefined()
    expect(inspected.metadata.description).toBe('name: Hero\n标题：示例\ntools: sword\n\nscripts: none')

    const evaluated = evaluateEditorDraft(forked, [])
    expect(evaluated.canSave).toBe(true)
    expect(evaluated.reasons).toEqual([])

    const chineseFoldedSkill = parseSkillMd(
      [
        '---',
        '名称：武侠对白',
        '简介：>',
        '  名称：配角',
        '  标题：折行说明',
        '  工具：折扇',
        '阶段：正文',
        '---',
        '以动作承接对白。',
      ].join('\n'),
      'wuxia-dialogue',
      'project',
      'C:/novels/book/.ai-novel/skills/wuxia-dialogue',
      'C:/novels/book/.ai-novel/skills/wuxia-dialogue/SKILL.md',
      undefined,
      { status: 'intact', files: [] },
    )

    const forkedChinese = buildForkedSkillMarkdown(chineseFoldedSkill, [chineseFoldedSkill], 'zh-CN', 'zh-CN', textFor('zh-CN'))
    const inspectedChinese = inspectLocalWritingSkill(forkedChinese)
    expect(inspectedChinese.compatible).toBe(true)
    expect(inspectedChinese.reasons).toEqual([])
    expect(inspectedChinese.metadata.name).toBe('武侠对白（自定义）')
    expect(inspectedChinese.metadata.description).toBe('名称：配角 标题：折行说明 工具：折扇')
  })

  it('consumes YAML block-scalar continuation lines when removing display_name or replacing name, description, and language', () => {
    const blockSkill = parseSkillMd(
      [
        '---',
        'name: |',
        '  voice',
        'display_name: | # keep no orphan lines',
        '  tools: none',
        '  allowed-tools: [read_file]',
        '',
        '  mcp: nope',
        'stage: drafting',
        '---',
        'Stay in close third person.',
      ].join('\n'),
      'voice',
      'user',
      'managed://skills/voice',
      'managed://skills/voice/SKILL.md',
      undefined,
      { status: 'intact', files: [] },
    )

    const forked = buildForkedSkillMarkdown(blockSkill, [blockSkill], 'en-US', 'en-US', textFor('en-US'))
    const inspectedLocal = inspectLocalWritingSkill(forked)
    const inspectedPlain = inspectWritingSkillMarkdown(forked)
    expect(inspectedLocal.compatible).toBe(true)
    expect(inspectedLocal.reasons).toEqual([])
    expect(inspectedPlain.compatible).toBe(true)
    expect(inspectedPlain.metadata).toMatchObject({
      name: 'tools: none allowed-tools: [read_file] mcp: nope (Custom)',
      stage: 'drafting',
    })
    expect(inspectedPlain.metadata.displayName).toBeUndefined()
  })

  it('round-trips quoted skill names across all three generated name branches and clamps long fork names within 128 codepoints', () => {
    for (const [label, raw] of [
      ['replace existing name', '---\nname: Writer "Voice"\nstage: drafting\n---\nWrite.'],
      ['prepend missing name', '---\nstage: drafting\n---\nWrite.'],
      ['no frontmatter', 'Write concrete scenes.'],
    ] as const) {
      const skill = parseSkillMd(
        raw,
        'Writer Voice',
        'user',
        'managed://skills/Writer Voice',
        'managed://skills/Writer Voice/SKILL.md',
      )
      skill.metadata.name = 'Writer "Voice"'
      skill.metadata.displayName = undefined
      const forked = buildForkedSkillMarkdown(skill, [skill], 'en-US', 'en-US', textFor('en-US'))
      expect(inspectWritingSkillMarkdown(forked).metadata.name, label).toBe('Writer "Voice" (Custom)')
      expect(inspectLocalWritingSkill(forked).metadata.name, label).toBe('Writer "Voice" (Custom)')
    }

    const nearLimitBase = '侠'.repeat(126)
    const suggested = suggestForkSkillName(nearLimitBase, [], 'en-US', textFor('en-US'))
    expect(Array.from(suggested).length).toBeLessThanOrEqual(128)
    expect(suggested.endsWith(' (Custom)')).toBe(true)
    expect(isValidWritingSkillHumanName(suggested)).toBe(true)
  })

  it('reports invalid human names distinctly from invalid-directory-name and flags target-book language mismatch in evaluateEditorDraft', () => {
    const controlNameDraft = evaluateEditorDraft('---\nname: "bad\u200bname"\n---\nKeep prose concrete.', [])
    expect(controlNameDraft.canSave).toBe(false)
    expect(controlNameDraft.invalidName).toBe(true)
    expect(controlNameDraft.reasons).not.toContain('invalid-directory-name')

    const mismatchedBookDraft = evaluateEditorDraft(
      '---\nname: English Guide\nlanguage: en-US\n---\nKeep scenes active.',
      [],
      undefined,
      'zh-CN',
    )
    expect(mismatchedBookDraft.canSave).toBe(true)
    expect(mismatchedBookDraft.languageMismatch).toBe(true)
    expect(mismatchedBookDraft.reasons).toContain('language-mismatch')

    const selfRelativeMarkdown = '---\nname: legacy-note\n---\nSee [this](./SKILL.md#tips).'
    const legacyDraft = evaluateEditorDraft(selfRelativeMarkdown, [], 'legacy-note', undefined, true)
    const legacyReload = inspectInstalledWritingSkill(selfRelativeMarkdown, { status: 'none' }, 'legacy-note')
    expect(legacyDraft.canSave).toBe(false)
    expect(legacyDraft.inspection.compatible).toBe(legacyReload.compatible)
    expect(legacyDraft.reasons).toEqual(legacyReload.reasons)

    const manifestedDraft = evaluateEditorDraft(selfRelativeMarkdown, [], 'legacy-note', undefined, false)
    const manifestedReload = inspectInstalledWritingSkill(selfRelativeMarkdown, { status: 'intact', files: [] }, 'legacy-note')
    expect(manifestedDraft.canSave).toBe(true)
    expect(manifestedDraft.inspection.compatible).toBe(manifestedReload.compatible)
  })

  it('includes expectedContentSha256 from skill.contentSha256 only for in-place edit requests (C5)', () => {
    const original = '---\nname: voice-guide\n---\nOriginal rules.'
    const edited = '---\nname: voice-guide\n---\nEdited rules.'
    const sha = 'a'.repeat(64)
    const managedSha = 'b'.repeat(64)
    const skill = parseSkillMd(
      original,
      'voice-guide',
      'user',
      'managed://skills/voice-guide',
      'managed://skills/voice-guide/SKILL.md',
      undefined,
      { status: 'intact', files: [] },
      sha,
      managedSha,
    )

    const editRequest = buildSaveCustomSkillRequest(
      {
        kind: 'edit',
        skill,
        scope: 'user',
        initialMarkdown: original,
        markdown: edited,
        bundledFiles: [],
      },
      'user',
      null,
    )
    expect(editRequest).toEqual({
      scope: 'user',
      overwrite: true,
      directoryName: 'voice-guide',
      markdown: edited,
      expectedContentSha256: sha,
      expectedManagedBundleSha256: managedSha,
    })

    const skillWithoutHash = parseSkillMd(
      original,
      'voice-guide',
      'user',
      'managed://skills/voice-guide',
      'managed://skills/voice-guide/SKILL.md',
    )
    const editWithoutHash = buildSaveCustomSkillRequest(
      {
        kind: 'edit',
        skill: skillWithoutHash,
        scope: 'user',
        initialMarkdown: original,
        markdown: edited,
        bundledFiles: [],
      },
      'user',
      null,
    )
    expect(editWithoutHash).not.toHaveProperty('expectedContentSha256')

    const createRequest = buildSaveCustomSkillRequest(
      {
        kind: 'create',
        scope: 'user',
        targetProjectSession: null,
        initialMarkdown: original,
        markdown: edited,
        bundledFiles: [],
      },
      'user',
      null,
    )
    expect(createRequest).not.toHaveProperty('expectedContentSha256')
  })

  it('localizes bilingual and writing-language labels accurately across zh-CN, en-US, and ja-JP', () => {
    expect(languageLabel('bilingual', textFor('zh-CN'))).toBe('中英通用')
    expect(languageLabel('bilingual', textFor('en-US'))).toBe('Bilingual')
    expect(languageLabel('bilingual', textFor('ja-JP'))).toBe('中国語・英語対応')
    expect(languageLabel('zh-CN', textFor('ja-JP'))).toBe('中国語')
    expect(languageLabel('en-US', textFor('ja-JP'))).toBe('英語')
  })
})
