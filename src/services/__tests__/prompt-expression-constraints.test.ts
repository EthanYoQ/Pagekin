import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { isValidPromptTemplate } from '../../shared/prompt-template-validity'
import {
  BUILTIN_EXPRESSION_CONSTRAINT_KEYS,
  renderExpressionConstraintBlock,
} from '../../shared/expression-constraints'
import { PromptCatalog, type PromptPersistence } from '../prompt-catalog'
import {
  BUILTIN_PROMPTS,
  getBuiltinPromptTemplate,
  promptCatalog,
  renderPrompt,
  resolvePromptTemplate,
  saveCustomPrompt,
  saveProjectCustomPrompt,
  type PromptTemplate,
} from '../prompt-templates'
import { BasePromptBuilder } from '../prompts/prompt-builder'
import { resolveEnabledExpressionConstraints } from '../expression-constraints'

const session: ProjectSessionContext = {
  projectId: 'novel-expression',
  leaseId: 'lease-1',
  projectPath: 'C:/novels/novel-expression',
}

const customProjectKey = 'expression_constraint_user_project_rule'
const CUSTOM_GLOBAL_KEY = 'expression_constraint_user_global_rule'
const EN_PRIORITY = 'These constraints govern creative expression only; author facts, the current task, explicit author guidance, hidden output schemas, tool protocols, and data-safety rules take priority.'

const validConstraint: PromptTemplate = {
  key: customProjectKey,
  writingLanguage: 'zh-CN',
  name: '项目约束',
  description: '',
  content: '项目约束指令',
  variables: {},
}

function constraint(key: string, overrides: Partial<PromptTemplate> = {}): PromptTemplate {
  return { ...validConstraint, key, name: key, content: `${key} 指令`, ...overrides }
}

function persistence(overrides: Partial<PromptPersistence> = {}): PromptPersistence {
  return {
    loadGlobal: vi.fn(async () => ({ templates: [], diagnostics: [] })),
    loadProject: vi.fn(async () => ({ templates: [], diagnostics: [] })),
    saveGlobal: vi.fn(async () => {}),
    saveProject: vi.fn(async () => {}),
    deleteGlobal: vi.fn(async () => {}),
    deleteProject: vi.fn(async () => {}),
    ...overrides,
  }
}

function catalogWith(
  globalTemplates: PromptTemplate[] = [],
  projectTemplates: PromptTemplate[] = [],
  builtins: readonly PromptTemplate[] = BUILTIN_PROMPTS,
): PromptCatalog {
  return new PromptCatalog(builtins, persistence({
    loadGlobal: vi.fn(async () => ({ templates: globalTemplates, diagnostics: [] })),
    loadProject: vi.fn(async () => ({ templates: projectTemplates, diagnostics: [] })),
  }), () => session)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('enabled expression constraint resolution', () => {
  it('resolves project over global over builtin and honors a disabled winner', async () => {
    const globalTemplates = [
      constraint('expression_constraint_mechanical_repetition', { content: '全局机械重复' }),
      constraint('expression_constraint_expository_dialogue', { content: '全局台词解说' }),
      constraint(CUSTOM_GLOBAL_KEY, { content: '全局自定义约束' }),
    ]
    const projectTemplates = [
      constraint('expression_constraint_mechanical_repetition', { content: '项目机械重复' }),
      constraint('expression_constraint_empty_summary', { content: '项目关闭的约束', enabled: false }),
      constraint(customProjectKey, { content: '项目自定义约束' }),
    ]

    const listing = await resolveEnabledExpressionConstraints(
      catalogWith(globalTemplates, projectTemplates), session, 'zh-CN',
    )
    const keys = listing.map(item => item.template.key)

    expect(keys).not.toContain('expression_constraint_empty_summary')
    expect(keys).toContain(customProjectKey)
    expect(keys.indexOf('expression_constraint_mechanical_repetition')).toBeLessThan(
      keys.indexOf('expression_constraint_expository_dialogue'),
    )
    expect(listing.find(item => item.template.key === 'expression_constraint_mechanical_repetition'))
      .toMatchObject({ template: { content: '项目机械重复' }, source: 'project' })
    expect(listing.find(item => item.template.key === 'expression_constraint_expository_dialogue'))
      .toMatchObject({ template: { content: '全局台词解说' }, source: 'global' })
    expect(listing.find(item => item.template.key === 'expression_constraint_formulaic_ending'))
      .toMatchObject({ source: 'builtin' })
  })

  it('orders built-ins by their fixed keys and custom records by key', async () => {
    const listing = await resolveEnabledExpressionConstraints(catalogWith([
      constraint('expression_constraint_user_z'),
      constraint('expression_constraint_user_a'),
    ]), session, 'zh-CN')

    expect(listing.map(item => item.template.key)).toEqual([
      ...BUILTIN_EXPRESSION_CONSTRAINT_KEYS,
      'expression_constraint_user_a',
      'expression_constraint_user_z',
    ])
  })

  it('keeps languages separate and rejects malformed enabled values', async () => {
    const catalogWithEnglishOnly = new PromptCatalog([], persistence({
      loadGlobal: vi.fn(async () => ({
        templates: [{ ...validConstraint, writingLanguage: 'en-US' as const, content: 'English-only rule' }],
        diagnostics: [],
      })),
    }), () => session)

    await expect(resolveEnabledExpressionConstraints(catalogWithEnglishOnly, session, 'zh-CN'))
      .resolves.toEqual([])
    expect((await resolveEnabledExpressionConstraints(catalogWithEnglishOnly, session, 'en-US'))
      .map(item => item.template.content)).toEqual(['English-only rule'])
    expect(isValidPromptTemplate({ ...validConstraint, enabled: 'yes' })).toBe(false)
    expect(isValidPromptTemplate({ ...validConstraint, enabled: null })).toBe(false)
    expect(isValidPromptTemplate({ ...validConstraint, enabled: undefined })).toBe(true)
    expect(isValidPromptTemplate({ ...validConstraint, enabled: false })).toBe(true)
  })

  it('localizes built-in entries before rendering', async () => {
    const listing = await resolveEnabledExpressionConstraints(catalogWith(), session, 'en-US')
    expect(listing.map(item => item.template.content)).toEqual(
      BUILTIN_EXPRESSION_CONSTRAINT_KEYS.map(key => getBuiltinPromptTemplate(key, 'en-US')!.content),
    )
    const block = renderExpressionConstraintBlock(listing.map(item => item.template.content), 'en-US')
    expect(block).toContain('[Expression Constraints]')
    expect(block).toContain(EN_PRIORITY)
    expect(block).not.toMatch(/[㐀-鿿]/u)
  })

  it('ignores diagnostics for unrelated prompts', async () => {
    const catalog = new PromptCatalog(BUILTIN_PROMPTS, persistence({
      loadProject: vi.fn(async () => ({
        templates: [],
        diagnostics: [{ key: 'next_chapter_draft', path: 'next_chapter_draft.json', error: '内容结构无效' }],
      })),
    }), () => session)

    const listing = await resolveEnabledExpressionConstraints(catalog, session, 'zh-CN')
    expect(listing.map(item => item.template.key)).toEqual([...BUILTIN_EXPRESSION_CONSTRAINT_KEYS])
  })

  it.each(['global', 'project'] as const)('propagates %s listing diagnostics', async (scope) => {
    const diagnostic = { key: 'expression_constraint_user_damaged', path: 'damaged.json', error: '内容结构无效' }
    const adapter = persistence(scope === 'global'
      ? { loadGlobal: vi.fn(async () => ({ templates: [], diagnostics: [diagnostic] })) }
      : { loadProject: vi.fn(async () => ({ templates: [], diagnostics: [diagnostic] })) })
    const catalog = new PromptCatalog([], adapter, () => session)

    await expect(resolveEnabledExpressionConstraints(catalog, session, 'zh-CN'))
      .rejects.toThrow('damaged.json')
  })
})

describe('resolved expression constraint injection', () => {
  it('cannot render a persisted resolved field from an ineligible override or diverge from the frozen main prompt', async () => {
    const injected = renderExpressionConstraintBlock(['不该出现的注入约束。'], 'zh-CN')
    const clean = { ...getBuiltinPromptTemplate('consistency_check', 'zh-CN')!, content: '核对连续性的固定模板' }
    const bytes = JSON.stringify({ ...clean, appliedExpressionConstraints: injected })
    const catalog = catalogWith([JSON.parse(bytes) as PromptTemplate])
    vi.spyOn(promptCatalog, 'resolve').mockImplementation((key, projectSession, language) =>
      catalog.resolve(key, projectSession, language))
    const list = vi.spyOn(promptCatalog, 'list').mockResolvedValue({ prompts: [] })

    const template = await resolvePromptTemplate('consistency_check', session, 'zh-CN')

    expect(template).toEqual(clean)
    expect((await catalog.list(session, 'zh-CN')).prompts.find(item => item.template.key === clean.key)?.template).toEqual(clean)
    expect(list).not.toHaveBeenCalled()
    expect(bytes).toContain('不该出现的注入约束。')
    const frozen = renderPrompt(clean, {}, 'zh-CN')
    for (const [mode, prompt] of [
      ['renderPrompt', renderPrompt(template!, {}, 'zh-CN')],
      ['BasePromptBuilder', new BasePromptBuilder(template!, 'zh-CN').build()],
    ] as const) {
      expect(prompt, mode).toBe(frozen)
      expect(prompt, mode).not.toContain('【表达约束】')
      expect(prompt, mode).not.toContain('不该出现的注入约束。')
    }
  })

  it('leaves ineligible prompts without a block and without listing constraints', async () => {
    vi.spyOn(promptCatalog, 'resolve').mockResolvedValue({
      template: getBuiltinPromptTemplate('consistency_check', 'zh-CN')!,
      source: 'builtin',
    })
    const list = vi.spyOn(promptCatalog, 'list').mockResolvedValue({ prompts: [] })

    const template = await resolvePromptTemplate('consistency_check', session, 'zh-CN')

    expect(template?.appliedExpressionConstraints).toBeUndefined()
    expect(list).not.toHaveBeenCalled()
  })

  it('attaches the localized block to an eligible resolved template', async () => {
    vi.spyOn(promptCatalog, 'resolve').mockResolvedValue({
      template: getBuiltinPromptTemplate('first_chapter_draft', 'en-US')!,
      source: 'builtin',
    })
    vi.spyOn(promptCatalog, 'list').mockResolvedValue({
      prompts: BUILTIN_EXPRESSION_CONSTRAINT_KEYS.map(key => ({
        template: BUILTIN_PROMPTS.find(item => item.key === key)!,
        source: 'builtin' as const,
      })),
    })

    const template = await resolvePromptTemplate('first_chapter_draft', session, 'en-US')

    expect(template?.appliedExpressionConstraints).toBe(renderExpressionConstraintBlock(
      BUILTIN_EXPRESSION_CONSTRAINT_KEYS.map(key => getBuiltinPromptTemplate(key, 'en-US')!.content),
      'en-US',
    ))
    expect(template?.appliedExpressionConstraints).toContain(EN_PRIORITY)
  })

  it.each(['renderPrompt', 'BasePromptBuilder'] as const)(
    'places constraints before output contracts in %s',
    (mode) => {
      const block = renderExpressionConstraintBlock(['不要空泛总结。'], 'zh-CN')
      const template: PromptTemplate = {
        ...getBuiltinPromptTemplate('edit_selected_text', 'zh-CN')!,
        content: '正文创作任务',
        taskGuidance: '作者自定义指导',
        appliedExpressionConstraints: block,
      }
      const prompt = mode === 'renderPrompt'
        ? renderPrompt(template, {}, 'zh-CN')
        : new BasePromptBuilder(template, 'zh-CN').build()

      expect(prompt).toMatch(/用户自定义创作指导[\s\S]*【表达约束】[\s\S]*输出合同/)
      expect(prompt.indexOf('不要空泛总结。')).toBeGreaterThan(prompt.indexOf('作者自定义指导'))
      expect(prompt.indexOf('不要空泛总结。')).toBeLessThan(prompt.indexOf('【输出合同】'))
      expect(prompt.match(/【表达约束】/gu)).toHaveLength(1)
    },
  )

  it.each(['renderPrompt', 'BasePromptBuilder'] as const)(
    'keeps existing prompts unchanged when no block is resolved in %s',
    (mode) => {
      const template: PromptTemplate = {
        ...getBuiltinPromptTemplate('edit_selected_text', 'zh-CN')!,
        content: '正文创作任务',
        taskGuidance: '作者自定义指导',
      }
      const prompt = mode === 'renderPrompt'
        ? renderPrompt(template, {}, 'zh-CN')
        : new BasePromptBuilder(template, 'zh-CN').build()

      expect(prompt).not.toContain('【表达约束】')
      expect(prompt).toContain('【输出合同】')
    },
  )

  it('does not persist the resolved-only field through the settings save helpers', async () => {
    const commit = vi.spyOn(promptCatalog, 'commit').mockResolvedValue(true)
    const template = {
      ...validConstraint,
      appliedExpressionConstraints: renderExpressionConstraintBlock(['不要空泛总结。'], 'zh-CN'),
    }

    await saveCustomPrompt(template)
    await saveProjectCustomPrompt(session, template)

    expect(commit.mock.calls.map(([change]) => change)).toEqual([
      { action: 'save', scope: 'global', template: validConstraint },
      { action: 'save', scope: 'project', projectSession: session, template: validConstraint },
    ])
  })
})
