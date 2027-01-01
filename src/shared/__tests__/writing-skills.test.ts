import { describe, expect, it } from 'vitest'
import {
  deriveWritingSkillDirectoryName,
  formatWritingSkillFrontmatterScalar,
  inspectInstalledWritingSkill,
  inspectLocalWritingSkill,
  inspectWritingSkillMarkdown,
  isValidWritingSkillDirectoryName,
  isValidWritingSkillHumanName,
  MAX_WRITING_SKILL_DIRECTORY_NAME_LENGTH,
  MAX_WRITING_SKILL_SLUG_LENGTH,
  parseGitHubWritingSkillUrl,
  parseWritingSkillBundleManifest,
  parseWritingSkillId,
  resolveUniqueLegacyFrontmatterMatch,
  type WritingSkillStage,
} from '../writing-skills'
import { LEGACY_INSTALLED_SKILL_CASES, masterInspectWritingSkillMarkdown, masterVisibleFields } from '../../../test/helpers/installed-writing-skill-fixture'

describe('writing skill compatibility', () => {
  it('accepts a self-contained prompt-only SKILL.md', () => {
    const result = inspectWritingSkillMarkdown(`---
name: scene-craft
description: Strengthen scene causality and concrete action.
version: 1.2.0
language: en-US
stage: drafting
---

Keep the viewpoint character active. Prefer decisions and consequences.`)

    expect(result).toMatchObject({
      compatible: true,
      metadata: {
        name: 'scene-craft',
        version: '1.2.0',
        language: 'en-US',
      },
      suggestedStage: 'drafting' satisfies WritingSkillStage,
    })
    expect(result.content).toContain('Prefer decisions and consequences.')
  })

  it.each([
    ['relative reference', 'Read [the reference](./references/voice.md) first.'],
    ['script', 'Run scripts/rewrite.py before continuing.'],
    ['hook', 'Install the hook from hooks/preflight.js.'],
    ['subagent', 'Delegate the scene to a subagent.'],
    ['tool requirement', 'Use the read_file tool before writing.'],
  ])('rejects %s dependencies', (_label, body) => {
    const result = inspectWritingSkillMarkdown(`---
name: unsafe-skill
description: Requires capabilities outside prompt injection.
---

${body}`)

    expect(result.compatible).toBe(false)
    expect(result.reasons.length).toBeGreaterThan(0)
  })

  it('rejects tool declarations in frontmatter', () => {
    const result = inspectWritingSkillMarkdown(`---
name: tool-skill
description: Uses tools
allowed-tools: [read_file]
---
Write a chapter.`)

    expect(result.compatible).toBe(false)
    expect(result.reasons).toContain('tool-dependency')
  })

  it('reads folded and literal block scalars in a locally imported skill', () => {
    const result = inspectLocalWritingSkill(`---
name: block-skill
description: >-
  Keep the voice steady.
  Use for drafting.
version: |
  2.0.0
---
Write.`)

    expect(result.metadata).toMatchObject({ description: 'Keep the voice steady. Use for drafting.', version: '2.0.0' })
  })

  it('does not let a block scalar swallow subsequent sibling keys when frontmatter keys are uniformly indented', () => {
    const markdown = [
      '---',
      '  name: indented-skill',
      '  description: |',
      '    line1',
      '',
      '    line2',
      '',
      '  language: en-US',
      '  allowed-tools: Bash',
      '---',
      'Write a concrete scene.',
    ].join('\n')

    const inspected = inspectWritingSkillMarkdown(markdown)
    expect(inspected.metadata).toMatchObject({
      name: 'indented-skill',
      description: 'line1\n\nline2',
      language: 'en-US',
    })
    expect(inspected.compatible).toBe(false)
    expect(inspected.reasons).toContain('tool-dependency')

    const safeIndented = [
      '---',
      '  name: indented-folded',
      '  description: >-',
      '    line1',
      '    line2',
      '',
      '  language: en-US',
      '  stage: drafting',
      '---',
      'Keep prose concrete.',
    ].join('\n')

    expect(inspectLocalWritingSkill(safeIndented)).toMatchObject({
      compatible: true,
      reasons: [],
      metadata: {
        name: 'indented-folded',
        description: 'line1 line2',
        language: 'en-US',
        stage: 'drafting',
      },
    })
  })

  it('merges cited reference files, including ones they cite, into the prompt', () => {
    const files: Record<string, string> = {
      'references/voice.md': 'Close third person. See [tone](tone.md).',
      'references/tone.md': 'Dry humour.',
      'FORMS.md': 'Use short paragraphs.',
    }
    const result = inspectLocalWritingSkill(`---
name: voice
description: Voice rules
---
Follow references/voice.md and [forms](FORMS.md).`, { readFile: relativePath => files[relativePath] })

    expect(result).toMatchObject({
      compatible: true,
      bundledFiles: ['references/voice.md', 'FORMS.md', 'references/tone.md'],
    })
    expect(result.content).toContain('Close third person.')
    expect(result.content).toContain('Dry humour.')
    expect(result.utf8Bytes).toBe(new TextEncoder().encode(result.content).byteLength)
  })

  it.each([
    ['a missing file under references/', 'Read [voice](references/missing.md).'],
    ['a missing file under ./', 'Read [voice](./missing.md).'],
    ['a missing file under ${SKILL_DIR}', 'Read ${SKILL_DIR}/references/missing.md.'],
    ['a parent-directory escape', 'Read [secret](../secret.md).'],
    ['a non-text file', 'Use assets/cover.png as the mood board.'],
    ['a bare skill directory variable', 'Look inside ${SKILL_DIR} first.'],
  ])('keeps a skill that cites %s incompatible', (_label, body) => {
    const result = inspectLocalWritingSkill(`---\nname: cites\n---\n${body}`, {
      readFile: relativePath => relativePath.includes('missing') ? undefined : 'any text',
    })

    expect(result.reasons).toContain('relative-reference')
    expect(result.bundledFiles).toEqual([])
  })

  it('keeps plain relative links compatible and lists the files they point at', () => {
    const result = inspectLocalWritingSkill(`---
name: links
---
Fill [the form](FORMS.md#usage), compare ![](image.png), browse [docs](docs), read [风格](风格.md) and [forms](FORMS.md) again.`, {
      readFile: () => undefined,
    })

    expect(result).toMatchObject({
      compatible: true,
      reasons: [],
      bundledFiles: [],
      unbundledReferences: ['FORMS.md', 'image.png', 'docs', '风格.md'],
    })
  })

  it('keeps angle-bracket links compatible as before, unless they name ${SKILL_DIR}', () => {
    const angled = inspectLocalWritingSkill('---\nname: angled\n---\nRead [voice](<./missing.md>) and [notes](<references/missing.md>).', {
      readFile: () => undefined,
    })
    expect(angled).toMatchObject({ compatible: true, unbundledReferences: ['./missing.md', 'references/missing.md'] })

    const skillDir = inspectLocalWritingSkill('---\nname: angled-dir\n---\nRead [voice](<${SKILL_DIR}/notes.md>).', {
      readFile: () => undefined,
    })
    expect(skillDir.reasons).toContain('relative-reference')
  })

  it('treats links back to the root SKILL.md as already part of the skill', () => {
    const raw = '---\nname: loop\n---\nOpening rules. Read [voice](references/voice.md), or jump to [the top](skill.md#top).'
    const files: Record<string, string> = { 'SKILL.md': raw, 'references/voice.md': 'Close third. [Back](../SKILL.md)' }
    const result = inspectLocalWritingSkill(raw, {
      readFile: relativePath => Object.entries(files).find(([name]) => name.toLowerCase() === relativePath.toLowerCase())?.[1],
    })

    expect(result).toMatchObject({ compatible: true, bundledFiles: ['references/voice.md'], unbundledReferences: [] })
    expect(result.content.split('Opening rules.')).toHaveLength(2)
  })

  it('merges a file once however its references spell its letter case', () => {
    const result = inspectLocalWritingSkill('---\nname: cased\n---\nRead references/voice.md, then [voice](References/Voice.md).', {
      readFile: relativePath => relativePath.toLowerCase() === 'references/voice.md' ? 'Close third.' : undefined,
    })

    expect(result).toMatchObject({ compatible: true, bundledFiles: ['references/voice.md'] })
    expect(result.content.split('Close third.')).toHaveLength(2)
  })

  it('checks scripts cited from a merged reference file', () => {
    const result = inspectLocalWritingSkill('---\nname: nested\n---\nRead references/steps.md.', {
      readFile: relativePath => relativePath === 'references/steps.md' ? 'Run scripts/build.py first.' : undefined,
    })

    expect(result.reasons).toContain('script-dependency')
  })

  it('merges a sibling file that shares its name with a root file already merged', () => {
    const files: Record<string, string> = {
      'tone.md': 'Root tone.',
      'references/guide.md': 'Pair with [tone](tone.md).',
      'references/tone.md': 'Guide tone.',
    }
    const result = inspectLocalWritingSkill('---\nname: twins\n---\nRead [tone](tone.md) and references/guide.md.', {
      readFile: relativePath => files[relativePath],
    })

    expect(result).toMatchObject({ compatible: true, bundledFiles: ['tone.md', 'references/guide.md', 'references/tone.md'] })
    expect(result.content).toContain('Root tone.')
    expect(result.content).toContain('Guide tone.')
  })

  it('reads ${SKILL_DIR} references from the skill root even inside a nested file', () => {
    const files: Record<string, string> = {
      'rules.md': 'Root rules.',
      'references/guide.md': 'Apply ${SKILL_DIR}/rules.md.',
      'references/rules.md': 'Nested rules.',
    }
    const result = inspectLocalWritingSkill('---\nname: rooted\n---\nRead references/guide.md.', {
      readFile: relativePath => files[relativePath],
    })

    expect(result).toMatchObject({ compatible: true, bundledFiles: ['references/guide.md', 'rules.md'] })
    expect(result.content).toContain('Root rules.')
    expect(result.content).not.toContain('Nested rules.')
  })

  it('does not substitute a nested namesake when the ${SKILL_DIR} root file is missing', () => {
    const files: Record<string, string> = {
      'references/guide.md': 'Apply ${SKILL_DIR}/rules.md.',
      'references/rules.md': 'Nested rules.',
    }
    const result = inspectLocalWritingSkill('---\nname: rooted\n---\nRead references/guide.md.', {
      readFile: relativePath => files[relativePath],
    })

    expect(result.reasons).toContain('relative-reference')
    expect(result.bundledFiles).not.toContain('references/rules.md')
    expect(result.content).not.toContain('Nested rules.')
  })

  it('does not substitute a root namesake when an explicit ./ file next to the citing file is missing', () => {
    const files: Record<string, string> = {
      'rules.md': 'Root rules.',
      'references/guide.md': 'Apply [rules](./rules.md).',
    }
    const result = inspectLocalWritingSkill('---\nname: explicit\n---\nRead references/guide.md.', {
      readFile: relativePath => files[relativePath],
    })

    expect(result.reasons).toContain('relative-reference')
    expect(result.bundledFiles).not.toContain('rules.md')
    expect(result.content).not.toContain('Root rules.')
  })

  it('merges files named by reference-style link definitions', () => {
    const files: Record<string, string> = {
      'voice.md': 'Close third person.',
      'references/tone.md': 'Dry humour.',
    }
    const result = inspectLocalWritingSkill(`---
name: reference-links
---
Follow the [voice rules][voice] and the [tone][].

[voice]: ./voice.md "Voice"
  [tone]: <references/tone.md>`, { readFile: relativePath => files[relativePath] })

    expect(result).toMatchObject({ compatible: true, bundledFiles: ['voice.md', 'references/tone.md'], unbundledReferences: [] })
    expect(result.content).toContain('Close third person.')
    expect(result.content).toContain('Dry humour.')
  })

  it('applies the inline-link rules to reference-style definitions that cannot be merged', () => {
    const explicit = inspectLocalWritingSkill('---\nname: missing-def\n---\nSee [voice][v].\n\n[v]: ./missing.md', {
      readFile: () => undefined,
    })
    expect(explicit.reasons).toContain('relative-reference')

    const plain = inspectLocalWritingSkill('---\nname: plain-def\n---\nSee [forms][f] and [site][s].[^1]\n\n[f]: FORMS.md\n[s]: https://example.com\n[^1]: Footnote text.', {
      readFile: () => undefined,
    })
    expect(plain).toMatchObject({ compatible: true, unbundledReferences: ['FORMS.md'] })
  })

  it.each([
    ['https://github.com/acme/story-skill',{ owner: 'acme', repo: 'story-skill', path: 'SKILL.md' }],
    ['https://github.com/acme/story-skill/tree/main/skills/prose', { owner: 'acme', repo: 'story-skill', ref: 'main', path: 'skills/prose/SKILL.md' }],
    ['https://github.com/acme/story-skill/blob/release/SKILL.md', { owner: 'acme', repo: 'story-skill', ref: 'release', path: 'SKILL.md' }],
    ['https://raw.githubusercontent.com/acme/story-skill/main/SKILL.md', { owner: 'acme', repo: 'story-skill', ref: 'main', path: 'SKILL.md' }],
  ])('normalizes GitHub source %s', (url, expected) => {
    expect(parseGitHubWritingSkillUrl(url, problem => new Error(problem))).toMatchObject(expected)
  })

  it.each([
    'https://example.com/acme/story-skill/SKILL.md',
    'http://github.com/acme/story-skill',
    'https://github.com/acme',
    'https://github.com/acme/story-skill/issues/1',
  ])('rejects unsupported source %s', (url) => {
    expect(() => parseGitHubWritingSkillUrl(url, problem => new Error(problem))).toThrow()
  })
})

describe('SKILL.md read on its own, as GitHub imports and skills without a manifest are', () => {
  const legacyAttachmentCases = LEGACY_INSTALLED_SKILL_CASES.filter(testCase => testCase.name !== 'yaml-block')

  it.each(legacyAttachmentCases)('inspects attachment policy exactly as master did: $label', ({ skill, name }) => {
    expect(masterVisibleFields(inspectWritingSkillMarkdown(skill, name))).toEqual(masterInspectWritingSkillMarkdown(skill))
  })

  it('parses multiline YAML block scalars without letting indented lines overwrite top-level keys', () => {
    const yamlCase = LEGACY_INSTALLED_SKILL_CASES.find(testCase => testCase.name === 'yaml-block')!
    const inspected = inspectInstalledWritingSkill(yamlCase.skill, { status: 'none' }, yamlCase.name)
    expect(inspected).toMatchObject({
      compatible: true,
      metadata: {
        name: 'yaml-block',
        language: 'en-US',
        description: 'Keeps the voice steady. language: zh-CN',
        stage: 'drafting',
      },
      content: '保持视角。',
    })
  })

  it('preserves directory fallbackName and multiline YAML description for manifestless packages while blocking untrusted attachments', () => {
    const raw = '---\ndescription: |\n  第一行\n  第二行\n---\n保持古风叙事节奏。'
    const manifestless = inspectInstalledWritingSkill(raw, { status: 'none' }, '江湖')
    const manifested = inspectInstalledWritingSkill(raw, { status: 'intact', files: [] }, '江湖')

    expect(manifestless.metadata.name).toBe('江湖')
    expect(manifestless.metadata.description).toBe('第一行\n第二行')
    expect(manifestless.compatible).toBe(true)
    expect(manifestless.metadata).toEqual(manifested.metadata)

    const withUntrustedAttachment = '---\ndescription: |\n  第一行\n  第二行\n---\n遵循 references/voice.md 的规则。'
    const blocked = inspectInstalledWritingSkill(withUntrustedAttachment, { status: 'none' }, '江湖')
    expect(blocked.metadata.name).toBe('江湖')
    expect(blocked.metadata.description).toBe('第一行\n第二行')
    expect(blocked.compatible).toBe(false)
    expect(blocked.reasons).toContain('relative-reference')
  })
})

describe('Unicode safe segments, directory slug derivation, and full Chinese writing skill support', () => {
  it('validates Unicode NFC directory names and scoped skill IDs while rejecting unsafe segments', () => {
    for (const valid of [
      '侠',
      'a',
      '去AI味润色',
      '金庸武侠-古风润色',
      '【武侠】古风润色',
      '金庸（新修版）',
      'my skill',
      'scene-craft_1.2',
      'a'.repeat(81),
      'a'.repeat(128),
    ]) {
      expect(isValidWritingSkillDirectoryName(valid), valid).toBe(true)
      expect(parseWritingSkillId(`user:${valid}`), valid).toEqual({ source: 'user', name: valid })
      expect(parseWritingSkillId(`project:${valid}`), valid).toEqual({ source: 'project', name: valid })
    }

    for (const invalid of [
      '',
      '.',
      '..',
      '(',
      '【',
      '（',
      '.hidden',
      'safe-prose.',
      '古风润色⒈',
      ' leading',
      'trailing ',
      'bad  dir',
      'a/b',
      'a\\b',
      '金庸：古风',
      'bad?name',
      'CON',
      'ＣＯＮ',
      'nul.txt',
      'com1',
      'lpt9',
      'COM\u00b9',
      'skill\u200bname',
      'skill\u202ename',
      'e\u0301clair',
      '中'.repeat(67),
      'a'.repeat(129),
    ]) {
      expect(isValidWritingSkillDirectoryName(invalid), invalid).toBe(false)
      expect(parseWritingSkillId(`user:${invalid}`), invalid).toBeNull()
    }
  })

  it('derives NFC filesystem-safe directory slugs under triple length budgets and NFKC deduplication', () => {
    expect(deriveWritingSkillDirectoryName('金庸武侠：古风润色')).toBe('金庸武侠-古风润色')
    expect(deriveWritingSkillDirectoryName('古风润色⒈')).toBe('古风润色1')
    expect(deriveWritingSkillDirectoryName('  ///???***  ')).toBe('skill')
    expect(deriveWritingSkillDirectoryName('CON')).toBe('skill-CON')
    expect(deriveWritingSkillDirectoryName('ＣＯＮ')).toBe('skill-CON')
    expect(deriveWritingSkillDirectoryName('e\u0301clair: prose')).toBe('\u00e9clair-prose')

    const longChinese = `${'金庸武侠古风润色'.repeat(15)}：尾缀`
    const truncated = deriveWritingSkillDirectoryName(longChinese)
    expect(Array.from(truncated).length).toBeLessThanOrEqual(80)
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(200)
    expect(isValidWritingSkillDirectoryName(truncated)).toBe(true)

    const mixedAstralAndHan = `${'\u{10400}'.repeat(40)}${'中'.repeat(40)}`
    const astralSlug = deriveWritingSkillDirectoryName(mixedAstralAndHan)
    expect(Array.from(astralSlug).length).toBeLessThanOrEqual(80)
    expect(astralSlug.length).toBeLessThanOrEqual(128)
    expect(Buffer.byteLength(astralSlug, 'utf8')).toBeLessThanOrEqual(200)
    expect(isValidWritingSkillDirectoryName(astralSlug)).toBe(true)

    const supplementaryNearLimit = `${'\u{10400}'.repeat(63)}a`
    const firstSupp = deriveWritingSkillDirectoryName(supplementaryNearLimit)
    expect(Buffer.byteLength(firstSupp, 'utf8')).toBeLessThanOrEqual(200)
    expect(isValidWritingSkillDirectoryName(firstSupp)).toBe(true)
    const secondSupp = deriveWritingSkillDirectoryName(supplementaryNearLimit, [firstSupp])
    expect(secondSupp).toMatch(/-2$/u)
    expect(Buffer.byteLength(secondSupp, 'utf8')).toBeLessThanOrEqual(200)
    expect(isValidWritingSkillDirectoryName(secondSupp)).toBe(true)

    expect(deriveWritingSkillDirectoryName('金庸武侠：古风润色', ['金庸武侠-古风润色'])).toBe('金庸武侠-古风润色-2')
    expect(deriveWritingSkillDirectoryName('金庸(新修版)', ['金庸（新修版）'])).toBe('金庸(新修版)-2')
    expect(deriveWritingSkillDirectoryName('Scene Voice', ['scene voice', 'scene voice-2'])).toBe('Scene Voice-3')
  })

  it('parses UTF-8 BOM, Chinese frontmatter keys with fullwidth colons, and Chinese language and stage values', () => {
    const inspected = inspectLocalWritingSkill(`\uFEFF---
名称：金庸武侠：古风润色
显示名称：金庸古风润色
简介：用克制古风动作与潜台词打磨武侠章节
语言：简体中文
阶段：修稿
版本：1.2.0
---
以招式蓄势与人物进退写心理变化。`)

    expect(inspected).toMatchObject({
      compatible: true,
      reasons: [],
      suggestedStage: 'refinement',
      metadata: {
        name: '金庸武侠：古风润色',
        displayName: '金庸古风润色',
        description: '用克制古风动作与潜台词打磨武侠章节',
        language: 'zh-CN',
        stage: 'refinement',
        version: '1.2.0',
      },
    })

    expect(inspectLocalWritingSkill('---\n语言: 英文\n适用阶段: 设定与规划\n---\nKeep outline causal.').metadata).toMatchObject({
      language: 'en-US',
      stage: 'planning',
    })
    expect(inspectLocalWritingSkill('---\n语言: 中英\n阶段: AI 审稿\n---\n审阅因果链。').metadata).toMatchObject({
      language: 'bilingual',
      stage: 'review',
    })
    expect(inspectLocalWritingSkill('---\n语言: 汉语\n阶段: 章节正文\n---\n推进场景冲突。').metadata).toMatchObject({
      language: 'zh-CN',
      stage: 'drafting',
    })
  })

  it('parses multi-stage frontmatter values into canonical stage lists while preserving single-stage shape', () => {
    const commaSeparated = inspectWritingSkillMarkdown('---\nname: multi-stage\nstage: "planning, drafting"\n---\n守住因果与场景。')
    expect(commaSeparated).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })

    const chineseList = inspectLocalWritingSkill('---\n名称：跨阶段约束\n适用阶段：设定与规划、章节正文\n---\n保持连续性。')
    expect(chineseList).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })

    const flowSequence = inspectWritingSkillMarkdown('---\nname: reordered\nstage: [drafting, planning, drafting]\n---\nTrack beats.')
    expect(flowSequence.metadata).toMatchObject({
      stage: 'planning',
      stages: ['planning', 'drafting'],
    })

    const allStages = inspectWritingSkillMarkdown('---\nname: universal\nstage: all\n---\nKeep voice steady.')
    expect(allStages.metadata).toMatchObject({
      stage: 'planning',
      stages: ['planning', 'drafting', 'review', 'refinement'],
    })

    const chineseAllStages = inspectLocalWritingSkill('---\n名称：全流程\n阶段：全阶段\n---\n保持风格统一。')
    expect(chineseAllStages.metadata).toMatchObject({
      stage: 'planning',
      stages: ['planning', 'drafting', 'review', 'refinement'],
    })

    const singleStage = inspectWritingSkillMarkdown('---\nname: single\nstage: drafting\n---\nFocus on action.')
    expect(singleStage.metadata.stage).toBe('drafting')
    expect('stages' in singleStage.metadata).toBe(false)

    const invalidMixed = inspectWritingSkillMarkdown('---\nname: mixed\nstage: planning, unknown-stage\n---\nFocus on action.')
    expect(invalidMixed.metadata.stage).toBeUndefined()
    expect('stages' in invalidMixed.metadata).toBe(false)

    const spacedAnd = inspectWritingSkillMarkdown('---\nname: spaced-and\nstage: planning  and  drafting\n---\nTrack continuity.')
    expect(spacedAnd).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })

    const upperAnd = inspectLocalWritingSkill('---\nname: upper-and\nstages: Drafting\t\tAND\t\tPlanning\n---\nTrack continuity.')
    expect(upperAnd.metadata).toMatchObject({
      stage: 'planning',
      stages: ['planning', 'drafting'],
    })
  })

  it('parses YAML block-style stage lists without swallowing sibling keys', () => {
    const blockList = inspectLocalWritingSkill([
      '---',
      'name: block-stages',
      'stages:',
      '  - planning',
      '  - drafting',
      'language: en-US',
      '---',
      'Keep long-form continuity steady.',
    ].join('\n'))
    expect(blockList).toMatchObject({
      compatible: true,
      reasons: [],
      suggestedStage: 'planning',
      metadata: {
        name: 'block-stages',
        language: 'en-US',
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })

    const indentlessWithTools = inspectWritingSkillMarkdown([
      '---',
      'name: indentless-stages',
      'stages:',
      '- drafting',
      '- planning',
      '- drafting',
      'allowed-tools: Bash',
      '---',
      'Track beats.',
    ].join('\n'))
    expect(indentlessWithTools.metadata).toMatchObject({
      stage: 'planning',
      stages: ['planning', 'drafting'],
    })
    expect(indentlessWithTools.compatible).toBe(false)
    expect(indentlessWithTools.reasons).toContain('tool-dependency')

    const chineseBlockList = inspectLocalWritingSkill([
      '---',
      '名称：跨阶段约束',
      '适用阶段： # 支持注释',
      '  # 阶段列表',
      '  - "章节正文"',
      "  - '设定与规划' # 首阶段",
      '语言：中文',
      '---',
      '保持连续性。',
    ].join('\n'))
    expect(chineseBlockList).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        name: '跨阶段约束',
        language: 'zh-CN',
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })

    const singleBlockStage = inspectWritingSkillMarkdown('---\nname: single-block\nstages:\n  - review\n---\nCheck prose.')
    expect(singleBlockStage.metadata.stage).toBe('review')
    expect('stages' in singleBlockStage.metadata).toBe(false)

    const mixedInvalidBlock = inspectWritingSkillMarkdown('---\nname: mixed-block\nstages:\n  - planning\n  - unknown-stage\n---\nCheck prose.')
    expect(mixedInvalidBlock.metadata.stage).toBeUndefined()
    expect('stages' in mixedInvalidBlock.metadata).toBe(false)

    const emptyStages = inspectWritingSkillMarkdown('---\nstages:\nname: empty-stages\n---\nCheck prose.')
    expect(emptyStages.metadata.name).toBe('empty-stages')
    expect(emptyStages.metadata.stage).toBeUndefined()
  })

  it('strips unquoted trailing YAML comments on inline stage declarations without stripping # inside quotes', () => {
    const flowWithComment = inspectWritingSkillMarkdown('---\nname: flow-comment\nstages: [planning, drafting] # phases\n---\nKeep continuity steady.')
    expect(flowWithComment).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })

    const singleWithComment = inspectWritingSkillMarkdown('---\nname: single-comment\nstage: planning # main\n---\nKeep outline causal.')
    expect(singleWithComment).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        stage: 'planning',
      },
    })
    expect('stages' in singleWithComment.metadata).toBe(false)

    const quotedWithComment = inspectLocalWritingSkill('---\n名称：引号注释\n适用阶段："设定, 正文" # phases\n---\n保持连续性。')
    expect(quotedWithComment.metadata).toMatchObject({
      stage: 'planning',
      stages: ['planning', 'drafting'],
    })

    const chineseFlowWithComment = inspectLocalWritingSkill('---\n名称：中文流式注释\n阶段：[设定, 正文] # 双阶段\n---\n保持连续性。')
    expect(chineseFlowWithComment.metadata).toMatchObject({
      stage: 'planning',
      stages: ['planning', 'drafting'],
    })

    const hashInsideDoubleQuotes = inspectWritingSkillMarkdown('---\nname: quoted-hash\nstage: "planning # literal" # comment\n---\nKeep prose concrete.')
    expect(hashInsideDoubleQuotes.metadata.stage).toBeUndefined()
    expect('stages' in hashInsideDoubleQuotes.metadata).toBe(false)

    const hashInsideSingleQuotes = inspectWritingSkillMarkdown("---\nname: single-quoted-hash\nstage: 'planning # literal' # comment\n---\nKeep prose concrete.")
    expect(hashInsideSingleQuotes.metadata.stage).toBeUndefined()
    expect('stages' in hashInsideSingleQuotes.metadata).toBe(false)

    const hashInsideBlockQuote = inspectWritingSkillMarkdown('---\nname: block-quoted-hash\nstages:\n  - "planning # literal" # comment\n  - drafting\n---\nKeep prose concrete.')
    expect(hashInsideBlockQuote.metadata.stage).toBeUndefined()
    expect('stages' in hashInsideBlockQuote.metadata).toBe(false)

    const unspacedHash = inspectWritingSkillMarkdown('---\nname: unspaced-hash\nstage: planning#main\n---\nKeep prose concrete.')
    expect(unspacedHash.metadata.stage).toBeUndefined()
    expect('stages' in unspacedHash.metadata).toBe(false)
  })

  it('parses stage lists containing 60,000 consecutive spaces in linear time', () => {
    const spaces = ' '.repeat(60_000)
    const folded = inspectLocalWritingSkill(`---\nname: folded-spaces\nstage: >\n  planning${spaces}, drafting\n---\nKeep prose concrete.`)
    expect(folded).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })

    const inline = inspectWritingSkillMarkdown(`---\nname: inline-spaces\nstage: planning${spaces}, drafting\n---\nKeep prose concrete.`)
    expect(inline).toMatchObject({
      compatible: true,
      suggestedStage: 'planning',
      metadata: {
        stage: 'planning',
        stages: ['planning', 'drafting'],
      },
    })
  }, 500)

  it('does not misclassify Chinese craft metaphors like 工具人 or 叙事工具 as tool-dependency while still catching real tool instructions', () => {
    const craftProse = inspectInstalledWritingSkill(`---
名称：去AI味叙事打磨
语言：中文
阶段：修稿
---
1. 绝不要把配角写成使用完就丢的工具人，每个人物都要有自己的利益算计。
2. 善用环境冷暖对比，使用意象与留白作为叙事工具，使用白描等修辞工具克制煽情。
3. 写市井段落时，让角色自然使用日常工具与随身工具做事，避免人物对话像在运行固定脚本一样生硬。`, { status: 'intact', files: [] }, '去AI味叙事打磨')

    expect(craftProse.compatible).toBe(true)
    expect(craftProse.reasons).toEqual([])

    for (const agentToolText of [
      '写作前先使用搜索工具检索资料。',
      '先调用 read_file 工具读取大纲。',
      '请使用 MCP 工具查询角色设定。',
      '调用外部工具完成校验。',
    ]) {
      const unsafe = inspectInstalledWritingSkill(`---\nname: agent-tool\n---\n${agentToolText}`, { status: 'intact', files: [] })
      expect(unsafe.compatible, agentToolText).toBe(false)
      expect(unsafe.reasons, agentToolText).toContain('tool-dependency')
    }
  })

  it('bundles Chinese relative reference files (.md and .txt) and validates Unicode bundle manifests', () => {
    const files: Record<string, string> = {
      'references/武侠词表.md': '刀剑相击宜短促。另见（references/古风句式.txt）。',
      'references/古风句式.txt': '少用现代心理学术语。',
    }
    const result = inspectLocalWritingSkill(`---
名称：武侠动作
---
先读 references/武侠词表.md，再对照写法。`, {
      readFile: relativePath => files[relativePath],
    })

    expect(result).toMatchObject({
      compatible: true,
      reasons: [],
      bundledFiles: ['references/武侠词表.md', 'references/古风句式.txt'],
    })
    expect(result.content).toContain('刀剑相击宜短促。')
    expect(result.content).toContain('少用现代心理学术语。')

    const missingChinese = inspectLocalWritingSkill('---\nname: cites-zh\n---\n先读 references/缺失词表.md。', {
      readFile: () => undefined,
    })
    expect(missingChinese.compatible).toBe(false)
    expect(missingChinese.reasons).toContain('relative-reference')

    const sha = 'a'.repeat(64)
    expect(parseWritingSkillBundleManifest(JSON.stringify({
      version: 1,
      files: [{ path: 'references/武侠词表.md', sha256: sha }, { path: 'references/古风句式.txt', sha256: sha }],
    }))).toEqual([
      { path: 'references/武侠词表.md', sha256: sha },
      { path: 'references/古风句式.txt', sha256: sha },
    ])
    expect(parseWritingSkillBundleManifest(JSON.stringify({ version: 1, files: [{ path: '../武侠词表.md', sha256: sha }] }))).toBeNull()
    expect(parseWritingSkillBundleManifest(JSON.stringify({ version: 1, files: [{ path: '.hidden/词表.md', sha256: sha }] }))).toBeNull()
    expect(parseWritingSkillBundleManifest(JSON.stringify({
      version: 1,
      files: [{ path: 'references/词表（一）.md', sha256: sha }, { path: 'references/词表(一).md', sha256: sha }],
    }))).toBeNull()
    expect(parseWritingSkillBundleManifest(JSON.stringify({
      version: 1,
      files: [{ path: 'references/foo.md', sha256: sha }, { path: 'references/foo.md/bar.md', sha256: sha }],
    }))).toBeNull()

    const nfkcDedup = inspectLocalWritingSkill(
      '---\n名称：NFKC去重\n---\n先读 references/词表（一）.md，再读 [同义](references/词表(一).md)。',
      { readFile: relativePath => relativePath.includes('词表') ? '同一份词表。' : undefined },
    )
    expect(nfkcDedup.compatible).toBe(true)
    expect(nfkcDedup.bundledFiles).toEqual(['references/词表（一）.md'])

    const prefixConflict = inspectLocalWritingSkill(
      '---\n名称：前缀冲突\n---\n先读 [甲](foo.md)，再读 references/目录冲突.md。',
      {
        readFile: (relativePath) => {
          if (relativePath === 'foo.md') return '文件甲'
          if (relativePath === 'references/目录冲突.md') return '继续读 [冲突](../foo.md/bar.md)'
          if (relativePath === 'foo.md/bar.md') return '不可能并存的子文件'
          return undefined
        },
      },
    )
    expect(prefixConflict.bundledFiles).toEqual(['foo.md', 'references/目录冲突.md'])
  })

  it('flags fullwidth-bracket bare reference citations in inspectWritingSkillMarkdown and blocks Chinese or fullwidth-colon capability keys', () => {
    const fullwidthBare = inspectWritingSkillMarkdown('---\nname: zh-bare-ref\n---\n写作前详见（references/武侠词表.md）。')
    expect(fullwidthBare.compatible).toBe(false)
    expect(fullwidthBare.reasons).toContain('relative-reference')

    for (const headerLine of [
      'allowed-tools：[read_file]',
      'allowed_tools: [bash]',
      '工具：[read_file]',
      '允许工具: bash',
      'mcp：filesystem',
      '钩子：hooks/pre.sh',
      '脚本：scripts/run.py',
      '子代理：reviewer',
      '子智能体: reviewer',
    ]) {
      const inspected = inspectLocalWritingSkill(`---\n名称：能力拦截测试\n${headerLine}\n---\n正常写作正文。`)
      expect(inspected.compatible, headerLine).toBe(false)
      expect(inspected.reasons, headerLine).toContain('tool-dependency')
    }
  })

  it('normalizes GitHub URLs with Chinese path segments and non-SKILL.md markdown or txt filenames', () => {
    const encoded = 'https://github.com/acme/%E5%B0%8F%E8%AF%B4%E6%8A%80%E8%83%BD/blob/main/%E6%AD%A6%E4%BE%A0/%E9%87%91%E5%BA%B8%E6%B6%A6%E8%89%B2.md'
    expect(parseGitHubWritingSkillUrl(encoded, problem => new Error(problem))).toMatchObject({
      owner: 'acme',
      repo: '小说技能',
      ref: 'main',
      path: '武侠/金庸润色.md',
    })

    const rawTxt = 'https://raw.githubusercontent.com/acme/skills/main/.agents/skills/%E5%8E%BBAI%E5%91%B3.txt'
    expect(parseGitHubWritingSkillUrl(rawTxt, problem => new Error(problem))).toMatchObject({
      owner: 'acme',
      repo: 'skills',
      ref: 'main',
      path: '.agents/skills/去AI味.txt',
    })

    const auxBranchUrl = 'https://github.com/acme/skills/blob/aux/aux.skill.md'
    expect(parseGitHubWritingSkillUrl(auxBranchUrl, problem => new Error(problem))).toMatchObject({
      owner: 'acme',
      repo: 'skills',
      ref: 'aux',
      path: 'aux.skill.md',
    })

    expect(() => parseGitHubWritingSkillUrl(
      'https://github.com/acme/story-skill/blob/main/package.json',
      problem => new Error(problem),
    )).toThrow('not-skill-md')
  })

  it('rejects percent-encoded non-NFC GitHub URL segments instead of silently rewriting them to NFC', () => {
    expect(() => parseGitHubWritingSkillUrl(
      'https://github.com/e%CC%81/story-skill',
      problem => new Error(problem),
    )).toThrow('owner')
    expect(() => parseGitHubWritingSkillUrl(
      'https://github.com/acme/e%CC%81',
      problem => new Error(problem),
    )).toThrow('repository')
    expect(() => parseGitHubWritingSkillUrl(
      'https://github.com/acme/story-skill/blob/e%CC%81/SKILL.md',
      problem => new Error(problem),
    )).toThrow('branch')
    expect(() => parseGitHubWritingSkillUrl(
      'https://github.com/acme/story-skill/blob/main/e%CC%81/SKILL.md',
      problem => new Error(problem),
    )).toThrow('path')

    expect(parseGitHubWritingSkillUrl(
      'https://github.com/acme/story-skill/blob/%C3%A9/SKILL.md',
      problem => new Error(problem),
    )).toMatchObject({
      owner: 'acme',
      repo: 'story-skill',
      ref: '\u00e9',
      path: 'SKILL.md',
    })

    expect(resolveUniqueLegacyFrontmatterMatch(
      [{ dir: 'legacy-cafe', name: 'cafe\u0301' }],
      item => item.name,
      'caf\u00e9',
    )).toEqual({ status: 'matched', item: { dir: 'legacy-cafe', name: 'cafe\u0301' } })
  })

  it('keeps MAX_WRITING_SKILL_SLUG_LENGTH at 80 for derived slugs while accepting existing 81..128-char ASCII directory names', () => {
    expect(MAX_WRITING_SKILL_SLUG_LENGTH).toBe(80)
    expect(MAX_WRITING_SKILL_DIRECTORY_NAME_LENGTH).toBe(128)
    const legacy81 = 'a'.repeat(81)
    expect(isValidWritingSkillDirectoryName(legacy81)).toBe(true)
    expect(parseWritingSkillId(`user:${legacy81}`)).toEqual({ source: 'user', name: legacy81 })
    expect(parseWritingSkillId(`project:${legacy81}`)).toEqual({ source: 'project', name: legacy81 })
    expect(deriveWritingSkillDirectoryName('a'.repeat(120))).toHaveLength(80)
  })

  it('strips 65000 trailing closing brackets in linear time without stalling reference extraction', () => {
    const reads: string[] = []
    const result = inspectLocalWritingSkill(
      `---\nname: linear-brackets\n---\nFollow references/note.md${']'.repeat(65_000)} and （references/词表(1).md）】。`,
      {
        readFile: (relativePath) => {
          reads.push(relativePath)
          if (relativePath === 'references/note.md') return 'Fast note.'
          if (relativePath === 'references/词表(1).md') return '括号内编号保留。'
          return undefined
        },
      },
    )

    expect(reads).toEqual(['references/note.md', 'references/词表(1).md'])
    expect(result.compatible).toBe(true)
    expect(result.bundledFiles).toEqual(['references/note.md', 'references/词表(1).md'])
    expect(result.content).toContain('Fast note.')
    expect(result.content).toContain('括号内编号保留。')
  }, 500)

  it('round-trips quoted frontmatter scalars containing double quotes, single quotes, and backslashes and validates 128-codepoint human names', () => {
    for (const sample of [
      'Writer "Voice" (Custom)',
      "Writer's Voice (Custom)",
      'Writer\'s "Voice" \\ Draft (Custom)',
      '金庸武侠："古风"对白（自定义）',
    ]) {
      const encoded = formatWritingSkillFrontmatterScalar(sample)
      const markdown = `---\nname: ${encoded}\ndescription: ${encoded}\n---\nKeep prose concrete.`
      expect(inspectWritingSkillMarkdown(markdown).metadata).toMatchObject({
        name: sample,
        description: sample,
      })
      expect(inspectLocalWritingSkill(markdown).metadata).toMatchObject({
        name: sample,
        description: sample,
      })
    }

    expect(formatWritingSkillFrontmatterScalar('Writer "Voice" (Custom)')).toBe('\'Writer "Voice" (Custom)\'')
    expect(isValidWritingSkillHumanName('金庸武侠：古风润色')).toBe(true)
    expect(isValidWritingSkillHumanName('a'.repeat(128))).toBe(true)
    expect(isValidWritingSkillHumanName('a'.repeat(129))).toBe(false)
    expect(isValidWritingSkillHumanName('   ')).toBe(false)
    expect(isValidWritingSkillHumanName('bad\u200bname')).toBe(false)
  })

  it('rejects missing relative references declared via reference-style link definitions in inspectWritingSkillMarkdown', () => {
    const refDef = '---\nname: ref-def-legacy\n---\nFollow [guide][g].\n\n[g]: ./references/missing.md'
    expect(inspectWritingSkillMarkdown(refDef)).toMatchObject({
      compatible: false,
      reasons: ['relative-reference'],
    })
    const parentRefDef = '---\nname: parent-ref-def\n---\nFollow [guide][g].\n\n[g]: ../outside.md'
    expect(inspectWritingSkillMarkdown(parentRefDef)).toMatchObject({
      compatible: false,
      reasons: ['relative-reference'],
    })
    const multilineRefDef = '---\nname: multiline-ref-def\n---\nFollow [guide][g].\n\n[g]:\n  ../outside.md'
    expect(inspectWritingSkillMarkdown(multilineRefDef)).toMatchObject({
      compatible: false,
      reasons: ['relative-reference'],
    })
    expect(inspectLocalWritingSkill(multilineRefDef)).toMatchObject({
      compatible: false,
      reasons: ['relative-reference'],
    })
    const angleRefDef = '---\nname: angle-ref-def\n---\nFollow [guide][g].\n\n[g]: <./references/missing.md>'
    expect(inspectWritingSkillMarkdown(angleRefDef)).toMatchObject({
      compatible: true,
      reasons: [],
    })
    expect(inspectLocalWritingSkill(angleRefDef)).toMatchObject({
      compatible: true,
      reasons: [],
    })
    const angleSkillDirDef = '---\nname: angle-skill-dir-def\n---\nFollow [guide][g].\n\n[g]: <${SKILL_DIR}/references/missing.md>'
    expect(inspectWritingSkillMarkdown(angleSkillDirDef)).toMatchObject({
      compatible: false,
      reasons: ['relative-reference'],
    })
    const httpsRefDef = '---\nname: https-ref-def\n---\nFollow [guide][g].\n\n[g]: https://example.com/references/a.md'
    expect(inspectWritingSkillMarkdown(httpsRefDef)).toMatchObject({
      compatible: true,
      reasons: [],
    })
  })
})
