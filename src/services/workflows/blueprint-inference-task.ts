import type { GenerationTask } from '../generation/generation-harness'
import type { WritingLanguage } from '../../shared/writing-language'
import { blueprintSemanticGenerationContract } from '../../shared/blueprint-semantic-contract'
import { utf8ByteLength } from '../../shared/finalized-blueprint-inference'
import { promptChapterHeading, promptLanguageText } from '../prompt-language'
import { ImportPromptBuilder } from '../prompts/prompt-builder'
import { composePromptSystemRole, type PromptTemplate } from '../prompt-templates'
import type { ChapterBlueprint } from './directory-workflow'

const TEMPLATE_BASE_OVERHEAD_BYTES = 4096

export interface BlueprintInferenceChapter {
  number: number
  title: string
  content: string
  wordCount: number
}

function priorBlueprintSummary(item: ChapterBlueprint): string {
  return item.keyEvents.trim() || item.purpose.trim() || (item.endState ?? '').trim()
}

function formatPriorBlueprints(
  previous: readonly ChapterBlueprint[],
  writingLanguage: WritingLanguage,
): string {
  return previous
    .slice(-10)
    .map(item => promptLanguageText(
      writingLanguage,
      `${promptChapterHeading(writingLanguage, item.chapterNumber, item.title)}：${priorBlueprintSummary(item)}`,
      `${promptChapterHeading(writingLanguage, item.chapterNumber, item.title)} — ${priorBlueprintSummary(item)}`,
    ))
    .join('\n')
}

export function estimateBlueprintInferenceExtraPromptBytes(input: {
  configSummary?: string
  previous?: readonly ChapterBlueprint[]
  planningSkillContent?: string
  templateContent?: string
  taskGuidance?: string
  systemRole?: string
  writingLanguage?: WritingLanguage
}): number {
  const writingLanguage = input.writingLanguage ?? 'zh-CN'
  const configBytes = input.configSummary ? utf8ByteLength(input.configSummary) : 0
  const priorText = formatPriorBlueprints(input.previous ?? [], writingLanguage)
  const previousBytes = priorText ? utf8ByteLength(priorText) : 0
  const skillBytes = input.planningSkillContent ? utf8ByteLength(input.planningSkillContent) : 0
  const templateBytes = utf8ByteLength(
    `${input.templateContent ?? ''}${input.taskGuidance ?? ''}${input.systemRole ?? ''}`,
  )
  const extraTemplateBytes = Math.max(0, templateBytes - TEMPLATE_BASE_OVERHEAD_BYTES)
  return configBytes + previousBytes + skillBytes + extraTemplateBytes
}

export function buildBlueprintInferenceTask<TChapter extends BlueprintInferenceChapter>(input: {
  template: PromptTemplate
  writingLanguage: WritingLanguage
  items: readonly TChapter[]
  previous: readonly ChapterBlueprint[]
  configSummary: string
  chapterHeading: (chapter: TChapter) => string
  chapterTitle: (chapter: TChapter) => string
  activeChapterNumbers: readonly number[]
  purpose: string
  blueprintsBeforeGlobal?: boolean
}): GenerationTask {
  const { template, writingLanguage, items, previous, configSummary } = input
  const source = items.map(chapter => promptLanguageText(
    writingLanguage,
    `【${input.chapterHeading(chapter)}】\n${chapter.content}`,
    `[${input.chapterHeading(chapter)}]\n${chapter.content}`,
  )).join('\n\n')
  const prior = formatPriorBlueprints(previous, writingLanguage)
    || promptLanguageText(writingLanguage, '（无）', '(none)')
  const prompt = new ImportPromptBuilder(template, writingLanguage)
    .withChapterContent(source)
    .withChapterNumber(items[0]?.number ?? 1)
    .withChapterTitle(items.map(input.chapterTitle).filter(Boolean).join(', '))
    .withNovelConfigSummary(promptLanguageText(
      writingLanguage,
      `${configSummary}\n\n【已验证前缀】\n${prior}`,
      `${configSummary}\n\n[Previously validated prefix]\n${prior}`,
    ))
    .build()
    + promptLanguageText(
      writingLanguage,
      '\n\n【最终不可变输出合同】\n本合同取代上述模板中的任何旧 JSON 示例或字段名，不得沿用缺少字段的旧示例。\n',
      '\n\n[Final immutable output contract]\nThis contract replaces every older JSON example or field name in the template.\n',
    )
    + `${blueprintSemanticGenerationContract(writingLanguage)}\n`
    + promptLanguageText(
      writingLanguage,
      `${input.blueprintsBeforeGlobal ? '导入蓝图阶段统一由后续全书角色阶段生成完整角色卡，因此每项的 newCharacterCandidates 必须固定返回 []。\n' : ''}本批必须且只能完整返回以下 chapterNumber：${input.activeChapterNumbers.join('、')}。`,
      `${input.blueprintsBeforeGlobal ? 'During import, full character cards are extracted in the dedicated global cast stage, so newCharacterCandidates must always be [] for every item.\n' : ''}Return complete items for exactly these chapterNumber values: ${input.activeChapterNumbers.join(', ')}.`,
    )
  return {
    purpose: input.purpose,
    output: 'structured-data',
    messages: [
      {
        role: 'system',
        content: composePromptSystemRole({
          systemRole: template.systemRole || promptLanguageText(
            writingLanguage,
            '你是一位专业的小说结构分析师。',
            'You are a professional fiction-structure analyst.',
          ),
        }, writingLanguage),
      },
      { role: 'user', content: prompt },
    ],
  }
}
