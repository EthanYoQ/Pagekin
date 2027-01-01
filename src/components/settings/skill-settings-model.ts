import type { LocalizedText } from '../../i18n/core'
import type { InterfaceLocale } from '../../i18n/types'
import { getBuiltinWritingSkillCopy, readBuiltinWritingSkill } from '../../shared/builtin-writing-skills'
import { note, type AuthorNote } from '../../shared/failure'
import type { ProjectSessionContext, SaveCustomWritingSkillRequest } from '../../shared/ipc-channels'
import { sameProjectSessionContext } from '../../shared/project-session-context'
import type { WritingLanguage } from '../../shared/writing-language'
import {
  canonicalWritingSkillPathKey,
  formatWritingSkillFrontmatterScalar,
  inspectLocalWritingSkill,
  inspectWritingSkillMarkdown,
  isValidWritingSkillDirectoryName,
  isValidWritingSkillHumanName,
  MAX_WRITING_SKILL_BYTES,
  MAX_WRITING_SKILL_HUMAN_NAME_LENGTH,
  WRITING_SKILL_STAGES,
  writingSkillSuggestedStages,
  writingSkillSupportsLanguage,
  type CustomWritingSkillScope,
  type LocalWritingSkillInspection,
  type LocalWritingSkillSourceKind,
  type RemoteWritingSkillInspection,
  type WritingSkillBundledFile,
  type WritingSkillCompatibilityReason,
  type WritingSkillInspection,
  type WritingSkillPackageInspection,
  type WritingSkillStage,
} from '../../shared/writing-skills'
import type { LoadedSkill } from '../../services/agent/skill-registry'
import type {
  BrokenStageBindingDiagnosis,
  StageBindingDiagnosis,
} from '../../services/agent/writing-skill-bindings'
import type { SegmentOption } from '../ui/SegmentedControl'

export const STAGE_COPY: Record<WritingSkillStage, readonly [string, string, string]> = {
  planning: ['设定与规划', 'Planning', '設定と計画'],
  drafting: ['章节正文', 'Chapter drafting', '章の本文'],
  review: ['AI 审稿', 'AI review', 'AIレビュー'],
  refinement: ['修稿与定稿前润色', 'Revision and pre-final polish', '改稿と定稿前の推敲'],
}

export const STAGE_DESC: Record<WritingSkillStage, readonly [string, string, string]> = {
  planning: ['用于构思故事架构、角色和章节蓝图', 'Used when planning story architecture, cast, and blueprints', '構成・登場人物・章別プロットの計画に使います'],
  drafting: ['用于 AI 写作章节正文草稿', 'Used when AI drafts chapter prose', 'AIによる章の本文執筆に使います'],
  review: ['用于 AI 审稿和发现剧情与文风问题', 'Used when AI reviews drafts and flags issues', 'AIレビューでの問題点の抽出に使います'],
  refinement: ['用于修稿与定稿前的文字打磨', 'Used when revising and polishing before finalizing', '改稿と定稿前の推敲に使います'],
}

export const SOURCE_COPY: Record<'builtin' | 'user' | 'project', readonly [string, string, string]> = {
  builtin: ['内置', 'Built-in', '組み込み'],
  user: ['全局库', 'Global library', '全体ライブラリ'],
  project: ['当前作品', 'Current book', 'この作品'],
}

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
  'hook-dependency': ['依赖自动触发脚本', 'Requires automated hooks', '自動実行への依存'],
  'subagent-dependency': ['依赖外部协作任务', 'Requires external helper agents', '外部連携への依存'],
  'tool-dependency': ['依赖外部工具操作', 'Requires external tool access', '外部ツール操作への依存'],
  'content-too-large': ['内容太长，超出了长度上限', 'Content exceeds the length limit', '内容が長さの上限を超えています'],
  'bundle-damaged': ['安装的附带文件缺失或已被改动，请卸载后重新导入', 'Installed reference files are missing or changed; uninstall and import the skill again', 'インストールした付属ファイルが見つからないか、変更されています。アンインストールしてから再度インポートしてください。'],
  'invalid-directory-name': ['目录名包含不支持的字符（如控制符、分隔符或系统保留名）', 'Directory name contains unsupported characters (such as control characters, separators, or reserved system names)', 'フォルダー名に使用できない文字（制御文字、区切り文字、予約名など）が含まれています'],
  'language-mismatch': ['目标语言与当前作品写作语言不匹配', 'Skill target language does not match the current book writing language', 'スキルの対象言語が現在の作品の執筆言語と一致しません'],
}

const SHORT_REASON_COPY: Record<WritingSkillCompatibilityReason, readonly [string, string, string]> = {
  'relative-reference': ['缺少附带文件', 'missing referenced files', '付属ファイル不足'],
  'script-dependency': ['依赖脚本', 'requires scripts', 'スクリプト依存'],
  'hook-dependency': ['包含不支持的功能', 'unsupported feature', '非対応の機能'],
  'subagent-dependency': ['包含不支持的功能', 'unsupported feature', '非対応の機能'],
  'tool-dependency': ['包含不支持的功能', 'unsupported feature', '非対応の機能'],
  'content-too-large': ['内容超过长度上限', 'exceeds length limit', '長さの上限超過'],
  'bundle-damaged': ['附带文件已损坏', 'bundled files damaged', '付属ファイル破損'],
  'invalid-directory-name': ['名称格式不支持', 'unsupported folder name', 'フォルダー名非対応'],
  'language-mismatch': ['与当前作品语言不匹配', 'language mismatch', '執筆言語と不一致'],
}

const APPROACHING_LIMIT_RATIO = 0.8

export type SkillCandidate =
  | { origin: 'github'; inspection: RemoteWritingSkillInspection }
  | { origin: 'local'; inspection: LocalWritingSkillInspection }

export type { BrokenStageBindingDiagnosis, StageBindingDiagnosis }

export type SkillEditorState =
  | {
      readonly kind: 'create'
      readonly scope: CustomWritingSkillScope
      readonly targetProjectSession: ProjectSessionContext | null
      readonly initialMarkdown: string
      readonly markdown: string
      readonly bundledFiles: readonly WritingSkillBundledFile[]
    }
  | {
      readonly kind: 'fork'
      readonly sourceSkillId: string
      readonly scope: CustomWritingSkillScope
      readonly targetProjectSession: ProjectSessionContext | null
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

export function isApproachingSkillLimit(bytes: number): boolean {
  return bytes >= Math.floor(MAX_WRITING_SKILL_BYTES * APPROACHING_LIMIT_RATIO) && bytes <= MAX_WRITING_SKILL_BYTES
}

export function languageLabel(language: string | undefined, text: LocalizedText): string {
  const normalized = (language ?? '').trim().toLowerCase()
  if (normalized === 'bilingual') return text('中英通用', 'Bilingual', '中国語・英語対応')
  if (normalized === 'zh-cn' || normalized === 'zh') return text('中文', 'Chinese', '中国語')
  if (normalized === 'en-us' || normalized === 'en') return text('英文', 'English', '英語')
  if (normalized === 'ja-jp' || normalized === 'ja') return text('日文', 'Japanese', '日本語')
  return language ?? ''
}

export function stripSkillFrontmatter(markdown: string): string {
  const cleaned = markdown.replace(/^\uFEFF/u, '')
  const match = cleaned.match(/^---\s*\r?\n[\s\S]*?\r?\n---(?:\s*(?:\r?\n|$))/)
  return match ? cleaned.slice(match[0].length).trim() : cleaned.trim()
}

export function shortIncompatibilitySummary(reasons: readonly WritingSkillCompatibilityReason[], text: LocalizedText): string {
  const primary = reasons.includes('bundle-damaged') ? 'bundle-damaged' : reasons[0]
  if (!primary) return text('不能用', 'Unavailable', '使用できません')
  const copy = SHORT_REASON_COPY[primary]
  const label = copy ? text(copy[0], copy[1], copy[2]) : primary
  return text(`不能用：${label}`, `Unavailable: ${label}`, `使用不可：${label}`)
}

export function skillLabel(skill: LoadedSkill): string {
  return skill.metadata.displayName ?? skill.metadata.name
}

export function localizedSkillLabel(skill: LoadedSkill, text: LocalizedText): string {
  const copy = skill.source === 'builtin' ? getBuiltinWritingSkillCopy(skill.skillId) : undefined
  return copy ? text(copy.name[0], copy.name[1], copy.name[2]) : skillLabel(skill)
}

export function localizedSkillDescription(skill: LoadedSkill, text: LocalizedText): string {
  const copy = skill.source === 'builtin' ? getBuiltinWritingSkillCopy(skill.skillId) : undefined
  return copy ? text(copy.description[0], copy.description[1], copy.description[2]) : skill.metadata.description
}

export function isEditableCustomSkill(
  skill: LoadedSkill,
): skill is LoadedSkill & { source: CustomWritingSkillScope } {
  return skill.source !== 'builtin'
    && isValidWritingSkillDirectoryName(skill.directoryName)
    && !skill.writingSkill.reasons.includes('bundle-damaged')
}

export const canEditWritingSkillInPlace = isEditableCustomSkill

export function installSkillConfirmCopy(name: string, isProjectScope: boolean, text: LocalizedText) {
  return {
    title: text('安装写作 Skill', 'Install writing skill', '執筆 Skill をインストール'),
    message: isProjectScope
      ? text(
          `确认把“${name}”安装到当前作品（随项目存档携带）？安装时会重新读取并核对内容。`,
          `Install “${name}” in the current book (carried with project backups)? Its content will be read again and verified.`,
          `「${name}」をこの作品（プロジェクトのバックアップに同梱）にインストールしますか？インストール時に内容を再読み込みして照合します。`,
        )
      : text(
          `确认把“${name}”安装到全局写作 Skill 库？安装时会重新读取并核对内容。`,
          `Install “${name}” in the global writing skill library? Its content will be read again and verified.`,
          `「${name}」を全体の執筆 Skill ライブラリにインストールしますか？インストール時に内容を再読み込みして照合します。`,
        ),
  }
}

export function removeSkillConfirmCopy(skill: LoadedSkill, isProjectSkill: boolean, text: LocalizedText) {
  const label = skillLabel(skill)
  return {
    title: isProjectSkill
      ? text('删除项目写作 Skill', 'Delete project writing skill', 'プロジェクトの執筆 Skill を削除')
      : text('卸载写作 Skill', 'Uninstall writing skill', '執筆 Skill をアンインストール'),
    message: isProjectSkill
      ? text(
          `从当前作品删除“${label}”？当前项目中的绑定也会解除。`,
          `Delete “${label}” from the current book? Its bindings in the current project will also be removed.`,
          `この作品から「${label}」を削除しますか？このプロジェクトの割り当ても解除されます。`,
        )
      : text(
          `卸载“${label}”？当前项目中的绑定也会解除。`,
          `Uninstall “${label}”? Its bindings in the current project will also be removed.`,
          `「${label}」をアンインストールしますか？このプロジェクトの割り当ても解除されます。`,
        ),
  }
}

export function languageMismatchBoundSaveConfirmCopy(
  skillName: string,
  boundStages: readonly WritingSkillStage[],
  text: LocalizedText,
) {
  const stageList = boundStages.map(stage => stageCopy(text, stage)).join(text('、', ', ', '、'))
  return {
    title: text(
      '保存后当前阶段绑定将失效',
      'Stage bindings will become invalid',
      '保存すると現在の工程割り当てが無効になります',
    ),
    message: text(
      `“${skillName}”的目标语言与当前作品写作语言不匹配。保存后，当前作品已启用的阶段绑定（${stageList}）将失效，需重新选择或清除绑定。仍要保存？`,
      `“${skillName}” does not match the current book’s writing language. Saving will invalidate its active stage bindings (${stageList}) until you reselect or clear them. Save anyway?`,
      `「${skillName}」の対象言語がこの作品の執筆言語と一致しません。保存すると割り当て済みの工程（${stageList}）が無効になり、選び直すか解除する必要があります。このまま保存しますか？`,
    ),
    confirmText: text('仍要保存', 'Save anyway', 'このまま保存'),
    cancelText: text('返回修改', 'Keep editing', '編集に戻る'),
  }
}

export function collectLegacyBoundStages(
  skillId: string,
  bindings: Partial<Record<WritingSkillStage, string>>,
  stageDiagnoses: Record<WritingSkillStage, StageBindingDiagnosis>,
): Partial<Record<WritingSkillStage, string>> {
  const legacy: Partial<Record<WritingSkillStage, string>> = {}
  for (const stage of WRITING_SKILL_STAGES) {
    const boundId = bindings[stage]
    const diagnosed = stageDiagnoses[stage]
    if (
      boundId
      && boundId !== skillId
      && (diagnosed.status === 'valid' || diagnosed.status === 'incompatible')
      && diagnosed.resolvedViaLegacyFrontmatter
      && diagnosed.skill.skillId === skillId
    ) {
      legacy[stage] = boundId
    }
  }
  return legacy
}

export function collectSkillBoundStages(
  skillId: string,
  bindings: Partial<Record<WritingSkillStage, string>>,
  stageDiagnoses: Record<WritingSkillStage, StageBindingDiagnosis>,
): WritingSkillStage[] {
  return WRITING_SKILL_STAGES.filter((stage) => {
    const diagnosis = stageDiagnoses[stage]
    return bindings[stage] === skillId
      || ((diagnosis.status === 'valid' || diagnosis.status === 'incompatible') && diagnosis.skill.skillId === skillId)
  })
}

export function isStaleProjectViewer(viewed: LoadedSkill | null, session: ProjectSessionContext | null): boolean {
  return Boolean(viewed && viewed.source === 'project' && !sameProjectSessionContext(viewed.projectSession, session))
}

export function isStaleCleanProjectEditor(current: SkillEditorState | null, session: ProjectSessionContext | null): boolean {
  if (!current || current.markdown !== current.initialMarkdown) return false
  if (current.kind === 'edit') {
    return current.skill.source === 'project' && !sameProjectSessionContext(current.skill.projectSession, session)
  }
  return current.scope === 'project' && !sameProjectSessionContext(current.targetProjectSession, session)
}

export function resolveEditorSaveTarget(
  editor: SkillEditorState,
  hasProjectSession: boolean,
  liveSession: ProjectSessionContext | null,
):
  | { readonly ok: true; readonly scope: CustomWritingSkillScope; readonly projectTarget: ProjectSessionContext | null }
  | { readonly ok: false; readonly failureNote: AuthorNote } {
  const scope: CustomWritingSkillScope = editor.kind === 'edit'
    ? editor.scope
    : (hasProjectSession ? editor.scope : 'user')
  if (editor.kind === 'edit' && editor.scope === 'project') {
    if (!liveSession || !sameProjectSessionContext(editor.skill.projectSession, liveSession)) {
      return {
        ok: false,
        failureNote: note('当前作品已切换，未覆盖新作品。', 'The open book changed, so nothing was overwritten.', '開いている作品が切り替わったため上書きしませんでした。'),
      }
    }
    return { ok: true, scope, projectTarget: editor.skill.projectSession ?? liveSession }
  }
  if (editor.kind !== 'edit' && scope === 'project') {
    if (!liveSession) {
      return {
        ok: false,
        failureNote: note('请先打开作品再保存到当前作品。', 'Open a book before saving to it.', '先に作品を開いてから保存してください。'),
      }
    }
    if (!sameProjectSessionContext(editor.targetProjectSession, liveSession)) {
      return {
        ok: false,
        failureNote: note('当前作品已切换，请重选保存位置。', 'The open book changed; reselect where to save.', '開いている作品が切り替わったため保存先を選び直してください。'),
      }
    }
    return { ok: true, scope, projectTarget: liveSession }
  }
  return { ok: true, scope, projectTarget: null }
}

export function buildSaveCustomSkillRequest(
  editor: SkillEditorState,
  scope: CustomWritingSkillScope,
  projectTarget: ProjectSessionContext | null,
): SaveCustomWritingSkillRequest {
  const scopeTarget = scope === 'project' && projectTarget
    ? { scope: 'project' as const, projectPath: projectTarget.projectPath, projectSession: projectTarget }
    : { scope: 'user' as const }
  if (editor.kind === 'edit') {
    return {
      ...scopeTarget,
      overwrite: true,
      directoryName: editor.skill.directoryName,
      markdown: editor.markdown,
      ...(editor.skill.contentSha256 ? { expectedContentSha256: editor.skill.contentSha256 } : {}),
      ...(editor.skill.managedBundleSha256 ? { expectedManagedBundleSha256: editor.skill.managedBundleSha256 } : {}),
    }
  }
  return {
    ...scopeTarget,
    overwrite: false,
    deduplicateDirectoryName: true,
    markdown: editor.markdown,
    ...(editor.bundledFiles.length > 0 ? { bundledFiles: [...editor.bundledFiles] } : {}),
  }
}

export function scopeSegmentOptions(
  text: LocalizedText,
  hasOpenProject: boolean,
  disabled = false,
): readonly SegmentOption<CustomWritingSkillScope>[] {
  return [
    { value: 'user', label: text(SCOPE_COPY.user[0], SCOPE_COPY.user[1], SCOPE_COPY.user[2]), disabled },
    { value: 'project', label: text(SCOPE_COPY.project[0], SCOPE_COPY.project[1], SCOPE_COPY.project[2]), disabled: disabled || !hasOpenProject },
  ]
}

export function stageCopy(text: LocalizedText, stage: WritingSkillStage): string {
  const copy = STAGE_COPY[stage]
  return text(copy[0], copy[1], copy[2])
}

export function suggestedStagesCopy(
  text: LocalizedText,
  inspection: Pick<WritingSkillInspection, 'metadata' | 'suggestedStage'>,
): string {
  const separator = text('、', ', ', '・')
  return writingSkillSuggestedStages(inspection).map(stage => stageCopy(text, stage)).join(separator)
}

export function bestForStagesCopy(
  text: LocalizedText,
  inspection: Pick<WritingSkillInspection, 'metadata' | 'suggestedStage'>,
): string {
  const label = suggestedStagesCopy(text, inspection)
  return text(`适合 ${label}`, `Best for ${label}`, `${label}向け`)
}

export function formatCompatibilityReasons(reasons: readonly WritingSkillCompatibilityReason[], text: LocalizedText): string {
  return reasons.map((reason) => {
    const copy = REASON_COPY[reason]
    return copy ? text(copy[0], copy[1], copy[2]) : reason
  }).join(text('；', '; ', '、'))
}

export function stageSelectValue(diagnosis: StageBindingDiagnosis): string {
  if (diagnosis.status === 'valid') return diagnosis.skill.skillId
  if (diagnosis.status === 'unbound') return ''
  return diagnosis.boundId
}

export function brokenBindingLabel(diagnosis: BrokenStageBindingDiagnosis, text: LocalizedText): string {
  const name = diagnosis.status === 'incompatible'
    ? localizedSkillLabel(diagnosis.skill, text)
    : diagnosis.boundId
  return text(`${name}（已失效）`, `${name} (Invalid)`, `${name}（無効）`)
}

export function brokenBindingReason(diagnosis: BrokenStageBindingDiagnosis, text: LocalizedText): string {
  if (diagnosis.status === 'missing') {
    return text(
      `未找到已绑定的 Skill「${diagnosis.boundId}」，可能已被删除或卸载。`,
      `Bound skill “${diagnosis.boundId}” was not found. It may have been deleted or uninstalled.`,
      `割り当てられた Skill「${diagnosis.boundId}」が見つかりません。削除またはアンインストールされた可能性があります。`,
    )
  }
  if (diagnosis.status === 'ambiguous') {
    const directories = diagnosis.candidates.map(candidate => candidate.directoryName).join(text('、', ', ', '、'))
    return text(
      `旧绑定「${diagnosis.boundId}」同时匹配到多个目录（${directories}），无法确定使用哪一个。`,
      `Legacy binding “${diagnosis.boundId}” matches multiple folders (${directories}) and cannot be resolved.`,
      `旧割り当て「${diagnosis.boundId}」が複数のフォルダー（${directories}）に一致するため特定できません。`,
    )
  }
  return formatCompatibilityReasons(diagnosis.reasons, text)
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

function customNameSuffix(locale: InterfaceLocale, index: number): string {
  if (locale === 'en-US') {
    return index === 1 ? ' (Custom)' : ` (Custom ${index})`
  }
  if (locale === 'ja-JP') {
    return index === 1 ? '（カスタム）' : `（カスタム ${index}）`
  }
  return index === 1 ? '（自定义）' : `（自定义 ${index}）`
}

function formatCustomNameCandidate(baseLabel: string, locale: InterfaceLocale, index: number): string {
  const suffix = customNameSuffix(locale, index)
  const sanitized = baseLabel.replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ').replace(/\s+/gu, ' ').trim() || 'Skill'
  const maxBaseCodePoints = Math.max(1, MAX_WRITING_SKILL_HUMAN_NAME_LENGTH - Array.from(suffix).length)
  const clampedHead = Array.from(sanitized).slice(0, maxBaseCodePoints).join('').trimEnd() || 'Skill'
  return `${clampedHead}${suffix}`
}

export function suggestForkSkillName(
  baseLabel: string,
  existingSkills: readonly LoadedSkill[],
  locale: InterfaceLocale,
  text: LocalizedText,
): string {
  const taken = new Set<string>()
  for (const skill of existingSkills) {
    const builtinCopy = skill.source === 'builtin' ? getBuiltinWritingSkillCopy(skill.skillId) : undefined
    for (const value of [
      localizedSkillLabel(skill, text),
      ...(builtinCopy ? builtinCopy.name : []),
      skill.metadata.name,
      skill.metadata.displayName ?? '',
      skill.directoryName,
    ]) {
      const trimmed = value.trim()
      if (trimmed) taken.add(canonicalWritingSkillPathKey(trimmed))
    }
  }
  for (let index = 1; ; index++) {
    const candidate = formatCustomNameCandidate(baseLabel, locale, index)
    if (!taken.has(canonicalWritingSkillPathKey(candidate))) {
      return candidate
    }
  }
}

const NAME_KEY_PATTERN = /^(name|名称)\s*([:：])\s*(.*?)\s*$/iu
const DISPLAY_NAME_KEY_PATTERN = /^(display_name|display-name|显示名称|标题)\s*[:：]\s*(.*?)\s*$/iu
const DESCRIPTION_KEY_PATTERN = /^(description|描述|简介|说明)\s*([:：])\s*(.*?)\s*$/iu
const LANGUAGE_KEY_PATTERN = /^(language|语言)\s*([:：])\s*(.*?)\s*$/iu
const PRESERVED_FIELD_PATTERN = /^\s*([^:#：][^:：]*)([:：])\s*(.*?)\s*$/u
const BLOCK_SCALAR_HEADER_PATTERN = /^[>|][+-0-9]*(?:\s+#.*)?$/u

function consumeBlockScalarContinuations(lines: readonly string[], startIndex: number, rawValue: string): number {
  if (!BLOCK_SCALAR_HEADER_PATTERN.test(rawValue.trim())) return startIndex
  let cursor = startIndex
  while (cursor + 1 < lines.length && (/^\s+\S/u.test(lines[cursor + 1]) || !lines[cursor + 1].trim())) {
    cursor++
  }
  return cursor
}

export function buildForkedSkillMarkdown(
  skill: LoadedSkill,
  existingSkills: readonly LoadedSkill[],
  locale: InterfaceLocale,
  preferredLanguage: WritingLanguage,
  text: LocalizedText,
): string {
  const builtinCopy = skill.source === 'builtin' ? getBuiltinWritingSkillCopy(skill.skillId) : undefined
  const forkBaseLabel = skill.source === 'builtin'
    ? (builtinCopy
        ? (preferredLanguage === 'en-US' ? builtinCopy.name[1] : builtinCopy.name[0])
        : (preferredLanguage === 'en-US' ? skill.metadata.name : skillLabel(skill)))
    : localizedSkillLabel(skill, text)
  const forkNameLocale: InterfaceLocale = skill.source === 'builtin' ? preferredLanguage : locale
  const suggestedName = suggestForkSkillName(forkBaseLabel, existingSkills, forkNameLocale, text)
  const encodedName = formatWritingSkillFrontmatterScalar(suggestedName)
  const raw = resolveSkillRawMarkdown(skill, preferredLanguage).replace(/^\uFEFF/u, '')
  const frontmatterMatch = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(\s*(?:\r?\n|$))/)
  if (!frontmatterMatch) {
    return `---\nname: ${encodedName}\n---\n\n${raw.trim()}`
  }

  const lines = frontmatterMatch[1].split(/\r?\n/)
  const body = raw.slice(frontmatterMatch[0].length).trim()
  const targetDescription = builtinCopy
    ? (preferredLanguage === 'en-US' ? builtinCopy.description[1] : builtinCopy.description[0])
    : undefined
  const targetLanguage = skill.source === 'builtin' ? preferredLanguage : undefined
  let replacedName = false
  let replacedLanguage = false
  const nextLines: string[] = []

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const displayNameMatch = line.match(DISPLAY_NAME_KEY_PATTERN)
    if (displayNameMatch) {
      index = consumeBlockScalarContinuations(lines, index, displayNameMatch[2])
      continue
    }
    const nameMatch = line.match(NAME_KEY_PATTERN)
    if (nameMatch) {
      const separator = nameMatch[2] === '：' ? '：' : ': '
      nextLines.push(`${nameMatch[1]}${separator}${encodedName}`)
      replacedName = true
      index = consumeBlockScalarContinuations(lines, index, nameMatch[3])
      continue
    }
    const descriptionMatch = targetDescription !== undefined ? line.match(DESCRIPTION_KEY_PATTERN) : null
    if (descriptionMatch && targetDescription !== undefined) {
      const separator = descriptionMatch[2] === '：' ? '：' : ': '
      nextLines.push(`${descriptionMatch[1]}${separator}${formatWritingSkillFrontmatterScalar(targetDescription)}`)
      index = consumeBlockScalarContinuations(lines, index, descriptionMatch[3])
      continue
    }
    const languageMatch = targetLanguage !== undefined ? line.match(LANGUAGE_KEY_PATTERN) : null
    if (languageMatch && targetLanguage !== undefined) {
      const separator = languageMatch[2] === '：' ? '：' : ': '
      nextLines.push(`${languageMatch[1]}${separator}${formatWritingSkillFrontmatterScalar(targetLanguage)}`)
      replacedLanguage = true
      index = consumeBlockScalarContinuations(lines, index, languageMatch[3])
      continue
    }
    nextLines.push(line)
    const preservedField = line.match(PRESERVED_FIELD_PATTERN)
    if (preservedField) {
      const blockEnd = consumeBlockScalarContinuations(lines, index, preservedField[3])
      while (index < blockEnd) {
        nextLines.push(lines[++index])
      }
    }
  }

  if (!replacedName) {
    nextLines.unshift(`name: ${encodedName}`)
  }
  if (targetLanguage !== undefined && !replacedLanguage) {
    nextLines.push(`language: ${formatWritingSkillFrontmatterScalar(targetLanguage)}`)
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

export interface EvaluatedSkillEditorDraft {
  readonly empty: boolean
  readonly hasNullByte: boolean
  readonly invalidName: boolean
  readonly languageMismatch: boolean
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
  expectedWritingLanguage?: WritingLanguage,
  manifestFree = false,
): EvaluatedSkillEditorDraft {
  const empty = !markdown.trim()
  const hasNullByte = markdown.includes('\0')
  const availableMap = new Map(bundledFiles.map(file => [canonicalWritingSkillPathKey(file.path), file.content]))
  const inspection: WritingSkillPackageInspection = manifestFree
    ? {
        ...inspectWritingSkillMarkdown(markdown, fallbackDirectoryName),
        bundledFiles: [],
        unbundledReferences: [],
      }
    : inspectLocalWritingSkill(markdown, {
        fallbackName: fallbackDirectoryName,
        readFile: relativePath => availableMap.get(canonicalWritingSkillPathKey(relativePath)),
      })
  const rawUtf8Bytes = UTF8_ENCODER.encode(markdown).byteLength
  const effectiveUtf8Bytes = Math.max(rawUtf8Bytes, inspection.utf8Bytes)
  const overLimit = effectiveUtf8Bytes > MAX_WRITING_SKILL_BYTES
  const validName = isValidWritingSkillHumanName(inspection.metadata.name)
  const invalidName = !empty && !validName
  const languageMismatch = !empty
    && expectedWritingLanguage !== undefined
    && !writingSkillSupportsLanguage(inspection.metadata.language, expectedWritingLanguage)
  const reasonSet = new Set<WritingSkillCompatibilityReason>(inspection.reasons)
  if (overLimit) reasonSet.add('content-too-large')
  if (languageMismatch) reasonSet.add('language-mismatch')
  const reasons = [...reasonSet]
  const canSave = !empty && !hasNullByte && !overLimit && validName && inspection.compatible

  return {
    empty,
    hasNullByte,
    invalidName,
    languageMismatch,
    rawUtf8Bytes,
    effectiveUtf8Bytes,
    overLimit,
    inspection,
    reasons,
    canSave,
  }
}
