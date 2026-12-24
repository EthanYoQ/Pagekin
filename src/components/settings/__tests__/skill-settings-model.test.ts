import { describe, expect, it, vi } from 'vitest'
import { selectCopy, type LocalizedText } from '../../../i18n/core'
import type { InterfaceLocale } from '../../../i18n/types'
import { getBuiltinWritingSkills, readBuiltinWritingSkill } from '../../../shared/builtin-writing-skills'
import { inspectLocalWritingSkill, inspectWritingSkillMarkdown, isValidWritingSkillHumanName } from '../../../shared/writing-skills'

vi.mock('../../../services/ipc-client', () => ({ ipc: { isElectron: false, invoke: vi.fn() } }))
vi.mock('../../../stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: null }) },
}))

import { parseSkillMd, type LoadedSkill } from '../../../services/agent/skill-registry'
import {
  buildForkedSkillMarkdown,
  evaluateEditorDraft,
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
  it('rewrites forked builtin skills from bilingual to the actual single-language body and matches description language', () => {
    const builtins = builtinLoadedSkills()
    const trace = builtins.find(item => item.directoryName === 'ai-trace-review')!

    const forkedZhOnJaUi = buildForkedSkillMarkdown(trace, builtins, 'ja-JP', 'zh-CN', textFor('ja-JP'))
    const inspectedZh = inspectLocalWritingSkill(forkedZhOnJaUi)
    expect(inspectedZh.compatible).toBe(true)
    expect(inspectedZh.metadata.language).toBe('zh-CN')
    expect(inspectedZh.metadata.name).toBe('AI執筆痕跡のレビュー（カスタム）')
    expect(inspectedZh.metadata.description).toBe(trace.metadata.description)
    expect(inspectedZh.content).toContain('机械重复')

    const prose = builtins.find(item => item.directoryName === 'natural-prose-refinement')!
    const forkedEn = buildForkedSkillMarkdown(prose, builtins, 'en-US', 'en-US', textFor('en-US'))
    const inspectedEn = inspectLocalWritingSkill(forkedEn)
    expect(inspectedEn.compatible).toBe(true)
    expect(inspectedEn.metadata.language).toBe('en-US')
    expect(inspectedEn.metadata.name).toBe('Natural Prose Refinement (Custom)')
    expect(inspectedEn.metadata.description).toContain('Reduces formulaic phrasing during revision')
    expect(inspectedEn.content).toContain('Mechanical repetition')
    expect(inspectedEn.content).not.toMatch(/[\u3400-\u9fff]/u)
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
  })
})
