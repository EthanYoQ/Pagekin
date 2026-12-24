import type { LocalizedText } from '../../i18n/core'
import type { InterfaceLocale } from '../../i18n/types'
import { readBuiltinWritingSkill } from '../../shared/builtin-writing-skills'
import type { WritingLanguage } from '../../shared/writing-language'
import {
  canonicalWritingSkillPathKey,
  inspectLocalWritingSkill,
  MAX_WRITING_SKILL_BYTES,
  type CustomWritingSkillScope,
  type LocalWritingSkillSourceKind,
  type WritingSkillBundledFile,
  type WritingSkillCompatibilityReason,
  type WritingSkillPackageInspection,
  type WritingSkillStage,
} from '../../shared/writing-skills'
import type { LoadedSkill } from '../../services/agent/skill-registry'

export const STAGE_COPY: Record<WritingSkillStage, readonly [string, string, string]> = {
  planning: ['设定与规划', 'Planning', '設定と計画'],
  drafting: ['章节正文', 'Chapter drafting', '章の本文'],
  review: ['AI 审稿', 'AI review', 'AIレビュー'],
  refinement: ['修稿与定稿前润色', 'Revision and pre-final polish', '改稿と定稿前の推敲'],
}

export const SOURCE_COPY = {
  builtin: ['内置', 'Built-in', '組み込み'],
  user: ['用户', 'User', 'ユーザー'],
  project: ['项目', 'Project', 'プロジェクト'],
} as const

export const SCOPE_COPY: Record<CustomWritingSkillScope, readonly [string, string, string]> = {
  user: ['全局库', 'Global library', '全体ライブラリ'],
  project: ['当前作品', 'Current book', 'この作品'],
}

export const LOCAL_SOURCE_COPY: Record<LocalWritingSkillSourceKind, readonly [string, string, string]> = {
  folder: ['本机文件夹', 'Local folder', 'ローカルフォルダー'],
  file: ['本机文件', 'Local file', 'ローカルファイル'],
}

export const REASON_COPY: Record<WritingSkillCompatibilityReason, readonly [string, string, string]> = {
  'relative-reference': ['引用了未随 Skill 提供的文件', 'References files that are not included with the skill', 'Skill に含まれないファイルへの参照'],
  'script-dependency': ['依赖脚本', 'Requires scripts', 'スクリプトへの依存'],
  'hook-dependency': ['依赖 hook', 'Requires hooks', 'hook への依存'],
  'subagent-dependency': ['依赖子代理', 'Requires subagents', 'サブエージェントへの依存'],
  'tool-dependency': ['依赖工具调用', 'Requires tool calls', 'ツール呼び出しへの依存'],
  'content-too-large': ['内容超过 64 KiB', 'Content exceeds 64 KiB', '64 KiBを超える内容'],
  'bundle-damaged': ['安装的附带文件缺失或已被改动，请卸载后重新导入', 'Installed reference files are missing or changed; uninstall and import the skill again', 'インストールした付属ファイルが見つからないか、変更されています。アンインストールしてから再度インポートしてください。'],
  'invalid-directory-name': ['目录名包含不支持的字符（如控制符、分隔符或系统保留名）', 'Directory name contains unsupported characters (such as control characters, separators, or reserved system names)', 'フォルダー名に使用できない文字（制御文字、区切り文字、予約名など）が含まれています'],
  'language-mismatch': ['目标语言与当前作品写作语言不匹配', 'Skill target language does not match the current book writing language', 'スキルの対象言語が現在の作品の執筆言語と一致しません'],
}

export const BUILTIN_SKILL_COPY: Record<string, { name: readonly [string, string]; description: readonly [string, string] }> = {
  'builtin:long-form-continuity': {
    name: ['Long-form Continuity and Scene Progression', '長編の連続性と場面展開'],
    description: ['Preserves author facts, causal chains, character state, and foreshadowing progress during planning and drafting.', '計画と執筆で、作者が定めた事実、因果関係、人物の状態、伏線の進み具合を保ちます。'],
  },
  'builtin:natural-prose-refinement': {
    name: ['Natural Prose Refinement', '自然な文章への推敲'],
    description: ['Reduces formulaic phrasing during revision so actions, sensory details, and sentence rhythm serve the characters and scene.', '改稿で型どおりの表現を減らし、人物や場面に合った動作、感覚描写、文のリズムに整えます。'],
  },
  'builtin:ai-trace-review': {
    name: ['AI Writing Trace Review', 'AI執筆痕跡のレビュー'],
    description: ['Pinpoints 8 common AI writing patterns in the draft with exact quotes and character-grounded rewrite directions.', '草稿からAI特有の8種の定型表現を具体的な箇所ごと見つけ、人物の語り口に合った書き換えの方向性を示します。'],
  },
  'builtin:review-chapter': {
    name: ['Chapter Review', '章のレビュー'],
    description: ['Reviews a chapter for plot logic, character consistency, pacing, foreshadowing, and prose quality.', '指定した章のプロットの筋道、人物の一貫性、テンポ、伏線のつながりなどを総合的に確認します。'],
  },
  'builtin:brainstorm': {
    name: ['Creative Brainstorming', 'アイデアの発想'],
    description: ['Generates multiple creative directions and ideas for a chosen topic.', '指定したテーマについてブレインストーミングを行い、複数の方向性やアイデアを提案します。'],
  },
  'builtin:character-analysis': {
    name: ['Character Analysis', '人物分析'],
    description: ['Analyzes a character\'s personality, motivation, arc, and relationships in depth.', '指定した人物の性格、動機、成長の軌跡、人間関係を掘り下げます。'],
  },
  'builtin:continuity-check': {
    name: ['Continuity Check', '連続性のチェック'],
    description: ['Checks the novel for continuity and setting inconsistencies, contradictions, and omissions.', '作品の設定と展開の一貫性を確認し、矛盾や抜けを見つけます。'],
  },
  'builtin:writing-coach': {
    name: ['Writing Coach', '執筆コーチ'],
    description: ['Provides professional writing guidance and suggestions for improving prose.', '執筆技法を指導し、文章を磨くための具体的な改善案を示します。'],
  },
}

export type SkillEditorState =
  | {
      readonly kind: 'create'
      readonly scope: CustomWritingSkillScope
      readonly initialMarkdown: string
      readonly markdown: string
      readonly bundledFiles: readonly WritingSkillBundledFile[]
    }
  | {
      readonly kind: 'fork'
      readonly sourceSkillId: string
      readonly scope: CustomWritingSkillScope
      readonly initialMarkdown: string
      readonly markdown: string
      readonly bundledFiles: readonly WritingSkillBundledFile[]
    }
  | {
      readonly kind: 'edit'
      readonly skill: LoadedSkill
      readonly scope: CustomWritingSkillScope
      readonly initialMarkdown: string
      readonly markdown: string
      readonly bundledFiles: readonly WritingSkillBundledFile[]
    }

const UTF8_ENCODER = new TextEncoder()
const MAX_KIB = MAX_WRITING_SKILL_BYTES / 1024

export function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`
}

export function formatByteBudget(bytes: number): string {
  if (bytes < 1024) return `${bytes} B / ${MAX_KIB} KiB`
  if (bytes === MAX_WRITING_SKILL_BYTES) return `${MAX_KIB.toFixed(1)} KiB / ${MAX_KIB} KiB`
  if (bytes > MAX_WRITING_SKILL_BYTES) {
    const over = Math.max(MAX_KIB + 0.1, Math.ceil((bytes / 1024) * 10) / 10)
    return `${over.toFixed(1)} KiB / ${MAX_KIB} KiB`
  }
  const under = Math.min(MAX_KIB - 0.1, Math.round((bytes / 1024) * 10) / 10)
  return `${under.toFixed(1)} KiB / ${MAX_KIB} KiB`
}

export function skillLabel(skill: LoadedSkill): string {
  return skill.metadata.displayName ?? skill.metadata.name
}

export function localizedSkillLabel(skill: LoadedSkill, text: LocalizedText): string {
  const copy = BUILTIN_SKILL_COPY[skill.skillId]
  return copy ? text(skillLabel(skill), copy.name[0], copy.name[1]) : skillLabel(skill)
}

export function localizedSkillDescription(skill: LoadedSkill, text: LocalizedText): string {
  const copy = BUILTIN_SKILL_COPY[skill.skillId]
  return copy ? text(skill.metadata.description, copy.description[0], copy.description[1]) : skill.metadata.description
}

export function stageCopy(text: LocalizedText, stage: WritingSkillStage): string {
  const copy = STAGE_COPY[stage]
  return text(copy[0], copy[1], copy[2])
}

export function formatCompatibilityReasons(reasons: readonly WritingSkillCompatibilityReason[], text: LocalizedText): string {
  return reasons.map((reason) => {
    const copy = REASON_COPY[reason]
    return copy ? text(copy[0], copy[1], copy[2]) : reason
  }).join(text('；', '; ', '、'))
}

export function resolvePreferredSkillLanguage(
  projectWritingLanguage: WritingLanguage | undefined,
  hasOpenProject: boolean,
  locale: InterfaceLocale,
): WritingLanguage {
  if (hasOpenProject) return projectWritingLanguage ?? 'zh-CN'
  return locale === 'en-US' ? 'en-US' : 'zh-CN'
}

export function resolveSkillRawMarkdown(skill: LoadedSkill, preferredLanguage: WritingLanguage): string {
  if (skill.source === 'builtin') {
    return readBuiltinWritingSkill(skill.directoryName, preferredLanguage) ?? skill.rawMarkdown
  }
  return skill.rawMarkdown
}

function formatCustomNameCandidate(baseLabel: string, locale: InterfaceLocale, index: number): string {
  if (locale === 'en-US') {
    return index === 1 ? `${baseLabel} (Custom)` : `${baseLabel} (Custom ${index})`
  }
  if (locale === 'ja-JP') {
    return index === 1 ? `${baseLabel}（カスタム）` : `${baseLabel}（カスタム ${index}）`
  }
  return index === 1 ? `${baseLabel}（自定义）` : `${baseLabel}（自定义 ${index}）`
}

export function suggestForkSkillName(
  baseLabel: string,
  existingSkills: readonly LoadedSkill[],
  locale: InterfaceLocale,
  text: LocalizedText,
): string {
  const taken = new Set<string>()
  for (const skill of existingSkills) {
    for (const value of [
      localizedSkillLabel(skill, text),
      skill.metadata.name,
      skill.metadata.displayName ?? '',
      skill.directoryName,
    ]) {
      const trimmed = value.trim()
      if (trimmed) taken.add(canonicalWritingSkillPathKey(trimmed))
    }
  }
  const trimmedBase = baseLabel.trim() || 'Skill'
  for (let index = 1; ; index++) {
    const candidate = formatCustomNameCandidate(trimmedBase, locale, index)
    if (!taken.has(canonicalWritingSkillPathKey(candidate))) {
      return candidate
    }
  }
}

const NAME_KEY_PATTERN = /^\s*(name|名称)\s*([:：]).*$/iu
const DISPLAY_NAME_KEY_PATTERN = /^\s*(display_name|display-name|显示名称|标题)\s*[:：].*$/iu
const DESCRIPTION_KEY_PATTERN = /^\s*(description|描述|简介|说明)\s*([:：]).*$/iu

export function buildForkedSkillMarkdown(
  skill: LoadedSkill,
  existingSkills: readonly LoadedSkill[],
  locale: InterfaceLocale,
  preferredLanguage: WritingLanguage,
  text: LocalizedText,
): string {
  const suggestedName = suggestForkSkillName(localizedSkillLabel(skill, text), existingSkills, locale, text)
  const raw = resolveSkillRawMarkdown(skill, preferredLanguage).replace(/^\uFEFF/u, '')
  const frontmatterMatch = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(\s*(?:\r?\n|$))/)
  if (!frontmatterMatch) {
    return `---\nname: ${JSON.stringify(suggestedName)}\n---\n\n${raw.trim()}`
  }

  const lines = frontmatterMatch[1].split(/\r?\n/)
  const body = raw.slice(frontmatterMatch[0].length).trim()
  const localizedDescription = skill.source === 'builtin' ? localizedSkillDescription(skill, text) : undefined
  let replacedName = false
  const nextLines: string[] = []

  for (const line of lines) {
    if (DISPLAY_NAME_KEY_PATTERN.test(line)) {
      continue
    }
    const nameMatch = line.match(NAME_KEY_PATTERN)
    if (nameMatch) {
      const separator = nameMatch[2] === '：' ? '：' : ': '
      nextLines.push(`${nameMatch[1]}${separator}${JSON.stringify(suggestedName)}`)
      replacedName = true
      continue
    }
    if (localizedDescription !== undefined && DESCRIPTION_KEY_PATTERN.test(line)) {
      nextLines.push(`description: ${JSON.stringify(localizedDescription)}`)
      continue
    }
    nextLines.push(line)
  }

  if (!replacedName) {
    nextLines.unshift(`name: ${JSON.stringify(suggestedName)}`)
  }

  return `---\n${nextLines.join('\n')}\n---\n${body ? `\n${body}` : ''}`
}

export function buildNewSkillTemplate(preferredLanguage: WritingLanguage): string {
  if (preferredLanguage === 'en-US') {
    return `---
name: "Custom Writing Guide"
description: "Add stage-specific pacing, viewpoint, or prose rules"
language: "en-US"
stage: "drafting"
---

Treat established author facts as authoritative. Advance each scene through concrete action, pauses, and dialogue subtext rather than abstract summary.`
  }
  return `---
name: "自定义写作规则"
description: "补充特定阶段的叙事节奏、视角约束或文风要求"
language: "zh-CN"
stage: "drafting"
---

以作者已确认的设定与剧情事实为准。通过具体动作、停顿与对话潜台词推进场景，避免空泛概括。`
}

function isValidHumanReadableSkillName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed.length > 0
    && Array.from(trimmed).length <= 128
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(trimmed)
}

export interface EvaluatedSkillEditorDraft {
  readonly empty: boolean
  readonly hasNullByte: boolean
  readonly rawUtf8Bytes: number
  readonly effectiveUtf8Bytes: number
  readonly overLimit: boolean
  readonly inspection: WritingSkillPackageInspection
  readonly reasons: readonly WritingSkillCompatibilityReason[]
  readonly canSave: boolean
}

export function evaluateEditorDraft(
  markdown: string,
  bundledFiles: readonly WritingSkillBundledFile[],
  fallbackDirectoryName?: string,
): EvaluatedSkillEditorDraft {
  const empty = !markdown.trim()
  const hasNullByte = markdown.includes('\0')
  const availableMap = new Map(bundledFiles.map(file => [canonicalWritingSkillPathKey(file.path), file.content]))
  const inspection = inspectLocalWritingSkill(markdown, {
    fallbackName: fallbackDirectoryName,
    readFile: relativePath => availableMap.get(canonicalWritingSkillPathKey(relativePath)),
  })
  const rawUtf8Bytes = UTF8_ENCODER.encode(markdown).byteLength
  const effectiveUtf8Bytes = Math.max(rawUtf8Bytes, inspection.utf8Bytes)
  const overLimit = effectiveUtf8Bytes > MAX_WRITING_SKILL_BYTES
  const validName = isValidHumanReadableSkillName(inspection.metadata.name)
  const reasonSet = new Set<WritingSkillCompatibilityReason>(inspection.reasons)
  if (overLimit) reasonSet.add('content-too-large')
  if (!empty && !validName) reasonSet.add('invalid-directory-name')
  const reasons = [...reasonSet]
  const canSave = !empty && !hasNullByte && !overLimit && validName && inspection.compatible

  return {
    empty,
    hasNullByte,
    rawUtf8Bytes,
    effectiveUtf8Bytes,
    overLimit,
    inspection,
    reasons,
    canSave,
  }
}
