import { ChevronRight } from 'lucide-react'
import type { LocalizedText } from '../../i18n/core'
import { characterRosterIdentityKey, hasCharacterRenameImpact, type CharacterRenameCoreField, type CharacterRenameImpact } from '../../shared/character-roster'
import { pluralEn } from '../../shared/plural-en'
import { sameProjectPathKey, sameProjectSessionContext } from '../../shared/project-session-context'
import { useCharacterStore } from '../../stores/character-store'
import { useLocaleStore } from '../../stores/locale-store'
import { openBuiltinEditor } from '../../stores/open-builtin-editor'
import { useProjectStore } from '../../stores/project-store'
import { captureProjectSession } from '../project-session-gate'
import { Button } from '../ui/Button'
import { Notice, type NoticeTone } from '../ui/Notice'

type Trilingual = readonly [zh: string, en: string, ja: string]
interface ChapterRange { start: number; end: number }

const CORE_FIELD_LABELS: Readonly<Record<CharacterRenameCoreField, Trilingual>> = {
  coreOutline: ['核心大纲', 'Core outline', 'コアアウトライン'],
  worldSetting: ['世界观（设定）', 'World (Setup)', '世界観（設定）'],
  protagonistProfile: ['主角人设', 'Protagonist', '主人公の設定'],
  goldenFinger: ['金手指', 'Core hook', '特殊能力'],
  premise: ['故事前提', 'Premise', '物語の前提'],
  worldbuilding: ['世界观（架构）', 'World (Architecture)', '世界観（構成）'],
  synopsis: ['情节大纲', 'Outline', 'プロットアウトライン'],
  globalGuidance: ['全局写作要求', 'Global guidance', '作品全体の執筆指示'],
}
const MAX_INLINE_RANGES = 4
const MAX_INLINE_RENAMES = 3

function toChapterRanges(chapters: readonly number[]): ChapterRange[] {
  const sorted = [...new Set(chapters)].sort((a, b) => a - b)
  if (sorted.length === 0) return []
  const ranges: ChapterRange[] = [{ start: sorted[0]!, end: sorted[0]! }]
  for (let i = 1; i < sorted.length; i += 1) {
    const ch = sorted[i]!, current = ranges[ranges.length - 1]!
    if (ch === current.end + 1) current.end = ch
    else ranges.push({ start: ch, end: ch })
  }
  return ranges
}

function formatChapterList(chapters: readonly number[], text: LocalizedText) {
  const ranges = toChapterRanges(chapters), total = new Set(chapters).size, truncated = ranges.length > MAX_INLINE_RANGES
  const tokens = (items: readonly ChapterRange[], sep: string, dash: string) =>
    items.map(r => (r.start === r.end ? `${r.start}` : `${r.start}${dash}${r.end}`)).join(sep)
  const render = (items: readonly ChapterRange[], overflow: boolean) => {
    const enHeading = items.length === 1 && items[0]!.start === items[0]!.end && !overflow ? 'Chapter' : 'Chapters'
    return text(
      overflow ? `第 ${tokens(items, '、', '–')} 章等共 ${total} 章` : `第 ${tokens(items, '、', '–')} 章`,
      overflow ? `Chapters ${tokens(items, ', ', '–')} (${total} total)` : `${enHeading} ${tokens(items, ', ', '–')}`,
      overflow ? `第${tokens(items, '・', '〜')}章など計${total}章` : `第${tokens(items, '・', '〜')}章`,
    )
  }
  return { inline: render(truncated ? ranges.slice(0, MAX_INLINE_RANGES) : ranges, truncated), full: render(ranges, false), truncated }
}

function formatRenamePairs(impact: CharacterRenameImpact, text: LocalizedText, onlyApproved: boolean): string {
  const approved = onlyApproved ? impact.approvedBlueprintReplacements : undefined
  const matched = approved ? impact.renames.filter(item => Object.prototype.hasOwnProperty.call(approved, characterRosterIdentityKey(item.previousName))) : impact.renames
  const source = matched.length > 0 ? matched : impact.renames
  const pairs = source.slice(0, MAX_INLINE_RENAMES).map(item => text(`「${item.previousName}」→「${item.newName}」`, `"${item.previousName}" to "${item.newName}"`, `「${item.previousName}」→「${item.newName}」`)).join(text('、', ', ', '、'))
  if (source.length <= MAX_INLINE_RENAMES) return pairs
  return text(`${pairs}等 ${source.length} 位角色`, `${pairs}, and ${source.length - MAX_INLINE_RENAMES} more`, `${pairs}ほか計${source.length}人`)
}

function syncedFieldsLabel(charsCount: number, povCount: number, text: LocalizedText, quoted: boolean): string {
  const hasChars = charsCount > 0 || povCount === 0, hasPov = povCount > 0 || charsCount === 0
  if (hasChars && hasPov) return quoted ? text('「出场人物」与「视角人物」', 'Characters and Point of view', '「登場人物」と「視点人物」') : text('出场与视角人物', 'Characters and Point of view', '登場人物・視点人物')
  if (hasChars) return quoted ? text('「出场人物」', 'Characters', '「登場人物」') : text('出场人物', 'Characters', '登場人物')
  return quoted ? text('「视角人物」', 'Point of view', '「視点人物」') : text('视角人物', 'Point of view', '視点人物')
}

function resolveNoticeTone(ambiguousCount: number, hasRemnants: boolean): NoticeTone {
  return ambiguousCount > 0 ? 'warn' : hasRemnants ? 'info' : 'ok'
}

function resolveNoticeTitle(syncedCount: number, ambiguousCount: number, fieldsLabel: string, text: LocalizedText): string {
  if (syncedCount > 0) return text(`已同步 ${syncedCount} 章蓝图的${fieldsLabel}`, `Updated ${fieldsLabel} in ${syncedCount} ${pluralEn(syncedCount, 'blueprint chapter')}`, `${syncedCount}章のブループリントの${fieldsLabel}を同期しました`)
  if (ambiguousCount > 0) return text('角色已改名，部分蓝图因同名未自动更新', 'Character renamed; some blueprints skipped due to shared names', '人物名を変更しました（同名のため一部ブループリントは未更新）')
  return text('角色已改名，以下内容仍保留旧名', 'Character renamed; existing content still keeps the previous name', '人物名を変更しました（以下の内容には旧名が残っています）')
}

function formatSyncedSentence(
  pairs: string,
  chaptersInline: string,
  bodyFields: string,
  hasPromptRemnants: boolean,
  ambiguousCount: number,
  text: LocalizedText,
): string {
  if (hasPromptRemnants) {
    return text(
      `已按 ${pairs} 同步更新${chaptersInline}蓝图的${bodyFields}；下方仍有相关内容保留旧名，写新章前建议一并核对。`,
      `Updated ${bodyFields} in ${chaptersInline} (${pairs}). Related content below still keeps the previous name; review it before drafting new chapters.`,
      `${pairs} に合わせて${chaptersInline}のブループリントの${bodyFields}を更新しました。下の関連内容には旧名が残っているため、新しい章を書く前にあわせてご確認ください。`,
    )
  }
  if (ambiguousCount > 0) {
    return text(
      `已按 ${pairs} 同步更新${chaptersInline}蓝图的${bodyFields}。`,
      `Updated ${bodyFields} in ${chaptersInline} (${pairs}).`,
      `${pairs} に合わせて${chaptersInline}のブループリントの${bodyFields}を更新しました。`,
    )
  }
  return text(
    `已按 ${pairs} 同步更新${chaptersInline}蓝图的${bodyFields}，新建草稿将直接使用新名。`,
    `Updated ${bodyFields} in ${chaptersInline} (${pairs}). New drafts will use the updated name.`,
    `${pairs} に合わせて${chaptersInline}のブループリントの${bodyFields}を更新しました。今後の新規草稿では新しい名前が使われます。`,
  )
}

export function CharacterRenameImpactNotice({ projectKey }: { projectKey: string }) {
  const text = useLocaleStore(state => state.text)
  const currentProject = useProjectStore(state => state.currentProject)
  const renameImpact = useCharacterStore(state => state.renameImpact)
  const dismissRenameImpact = useCharacterStore(state => state.dismissRenameImpact)
  const currentSession = captureProjectSession(currentProject)
  if (!renameImpact || !currentSession || !sameProjectSessionContext(renameImpact.projectSession, currentSession)
    || !sameProjectPathKey(renameImpact.projectSession.projectPath, projectKey) || !hasCharacterRenameImpact(renameImpact.impact)) {
    return null
  }
  const { impact } = renameImpact, { remnants } = impact
  const syncedCount = impact.syncedBlueprintChapters.length, ambiguousCount = impact.skippedAmbiguousBlueprintChapters.length
  const hasPromptRemnants = remnants.blueprintProseChapters.length > 0 || remnants.coreFields.length > 0
    || remnants.characterProfileCount > 0 || remnants.continuityChapters.length > 0
  const hasRemnants = hasPromptRemnants || remnants.finalizedChapters.length > 0 || remnants.draftChapters.length > 0
  const tone = resolveNoticeTone(ambiguousCount, hasRemnants)
  const titleFields = syncedFieldsLabel(impact.syncedCharactersFieldCount, impact.syncedPovFieldCount, text, false)
  const bodyFields = syncedFieldsLabel(impact.syncedCharactersFieldCount, impact.syncedPovFieldCount, text, true)
  const title = resolveNoticeTitle(syncedCount, ambiguousCount, titleFields, text)
  const pairs = formatRenamePairs(impact, text, syncedCount > 0)
  const syncedChapters = syncedCount > 0 ? formatChapterList(impact.syncedBlueprintChapters, text) : null
  const ambiguousChapters = ambiguousCount > 0 ? formatChapterList(impact.skippedAmbiguousBlueprintChapters, text) : null
  const leadSentence = syncedChapters
    ? formatSyncedSentence(pairs, syncedChapters.inline, bodyFields, hasPromptRemnants, ambiguousCount, text)
    : (pairs ? text(`本次改名：${pairs}。`, `Renamed: ${pairs}.`, `今回の変更：${pairs}。`) : null)

  const scopeItems: string[] = []
  const overflowDetails: Array<{ label: string; full: string }> = []
  const addChapterScope = (chapters: readonly number[], label: string) => {
    if (chapters.length === 0) return
    const formatted = formatChapterList(chapters, text)
    scopeItems.push(text(`${label}（${formatted.inline}）`, `${label} (${formatted.inline})`, `${label}（${formatted.inline}）`))
    if (formatted.truncated) overflowDetails.push({ label, full: formatted.full })
  }
  if (syncedChapters?.truncated) overflowDetails.push({ label: text('已同步蓝图', 'Synced blueprints', '同期済みブループリント'), full: syncedChapters.full })
  if (ambiguousChapters?.truncated) overflowDetails.push({ label: text('同名未自动更新', 'Skipped due to shared names', '同名のため未更新'), full: ambiguousChapters.full })
  addChapterScope(remnants.blueprintProseChapters, text('蓝图剧情描述', 'Blueprint descriptions', 'ブループリント本文'))
  if (remnants.coreFields.length > 0) {
    const joined = [...new Set(remnants.coreFields.map(field => text(...CORE_FIELD_LABELS[field])))].join(text('、', ', ', '、'))
    scopeItems.push(text(`设定与架构（${joined}）`, `Setup and architecture (${joined})`, `設定・構成（${joined}）`))
  }
  if (remnants.characterProfileCount > 0) {
    const count = remnants.characterProfileCount
    scopeItems.push(text(`角色档案文本（${count} 位）`, `Character profiles (${count} ${pluralEn(count, 'character')})`, `人物プロフィール本文（${count}人）`))
  }
  addChapterScope(remnants.finalizedChapters, text('已定稿正文', 'Finalized chapters', '定稿本文'))
  addChapterScope(remnants.draftChapters, text('未定稿草稿', 'Working drafts', '未定稿の草稿'))
  addChapterScope(remnants.continuityChapters, text('章节要点与连续性记录', 'Chapter notes and continuity records', '章の要点・整合性記録'))

  const firstBlueprintChapter = impact.syncedBlueprintChapters[0] ?? impact.skippedAmbiguousBlueprintChapters[0] ?? remnants.blueprintProseChapters[0]
  const openBlueprints = () => openBuiltinEditor('chapter-card-editor', text('章节蓝图', 'Chapter blueprint', '章のブループリント'), 'chapter-card', undefined, firstBlueprintChapter)
  const ambiguousSingular = new Set(impact.skippedAmbiguousBlueprintChapters).size === 1

  return (
    <Notice
      tone={tone}
      title={title}
      actions={(
        <>
          {firstBlueprintChapter !== undefined && (
            <Button variant="secondary" size="sm" onClick={openBlueprints}>{text('前往蓝图', 'Open blueprints', 'ブループリントを開く')}</Button>
          )}
          <Button variant="text" size="sm" onClick={dismissRenameImpact}>{text('知道了', 'Dismiss', '閉じる')}</Button>
        </>
      )}
    >
      {leadSentence && <p>{leadSentence}</p>}
      {ambiguousChapters && (
        <p>{text(
          `${ambiguousChapters.inline}蓝图存在同名角色，对应的同名引用未自动改写，请前往蓝图手动确认。`,
          `${ambiguousChapters.inline} ${ambiguousSingular ? 'contains' : 'contain'} a name shared with another cast member, so the matching ambiguous references were left unchanged for you to review.`,
          `${ambiguousChapters.inline}のブループリントには同名の人物があるため、該当する同名参照は自動更新していません。ブループリントで手動確認してください。`,
        )}</p>
      )}
      {hasRemnants && (
        <p>{text(
          `已定稿正文、大纲与剧情描述等自由文本按设计不会自动替换，仍保留旧名：${scopeItems.join('；')}。可按需核对。`,
          `Finalized prose, outlines, and free-text descriptions are not replaced automatically and still keep the previous name: ${scopeItems.join('; ')}. Review as needed.`,
          `定稿本文、アウトライン、あらすじなどの自由記述は設計上自動置換されません。旧名が残っている箇所：${scopeItems.join('・')}。必要に応じてご確認ください。`,
        )}</p>
      )}
      {overflowDetails.length > 0 && (
        <details className="cast-rename-details">
          <summary><ChevronRight size={13} aria-hidden />{text('查看全部涉及章节', 'View all affected chapters', '対象の章をすべて表示')}</summary>
          <ul>{overflowDetails.map(item => <li key={item.label}>{item.label}{text('：', ': ', '：')}{item.full}</li>)}</ul>
        </details>
      )}
    </Notice>
  )
}
