import { ChevronRight } from 'lucide-react'
import type { LocalizedText } from '../../i18n/core'
import {
  hasCharacterRenameImpact,
  type CharacterRenameCoreField,
  type CharacterRenameImpact,
} from '../../shared/character-roster'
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

const CORE_FIELD_LABELS: Readonly<Record<CharacterRenameCoreField, Trilingual>> = {
  coreOutline: ['核心大纲', 'Core outline', 'コアアウトライン'],
  worldSetting: ['世界观', 'World', '世界観'],
  protagonistProfile: ['主角人设', 'Protagonist', '主人公の設定'],
  premise: ['故事前提', 'Premise', '物語の前提'],
  worldbuilding: ['世界观', 'World', '世界観'],
  synopsis: ['情节大纲', 'Outline', 'プロットアウトライン'],
  globalGuidance: ['全局写作要求', 'Global guidance', '作品全体の執筆指示'],
}

const MAX_INLINE_RANGES = 4
const MAX_INLINE_RENAMES = 3

interface ChapterRange {
  start: number
  end: number
}

function toChapterRanges(chapters: readonly number[]): ChapterRange[] {
  if (chapters.length === 0) return []
  const sorted = [...new Set(chapters)].sort((a, b) => a - b)
  const ranges: ChapterRange[] = [{ start: sorted[0]!, end: sorted[0]! }]
  for (let index = 1; index < sorted.length; index += 1) {
    const chapter = sorted[index]!
    const current = ranges[ranges.length - 1]!
    if (chapter === current.end + 1) current.end = chapter
    else ranges.push({ start: chapter, end: chapter })
  }
  return ranges
}

function formatRangeTokens(ranges: readonly ChapterRange[], separator: string, dash: string): string {
  return ranges.map(range => (range.start === range.end ? `${range.start}` : `${range.start}${dash}${range.end}`)).join(separator)
}

function formatChapterList(
  chapters: readonly number[],
  text: LocalizedText,
  limit = MAX_INLINE_RANGES,
): { inline: string; full: string; truncated: boolean } {
  const ranges = toChapterRanges(chapters)
  const total = new Set(chapters).size
  const truncated = ranges.length > limit
  const visible = truncated ? ranges.slice(0, limit) : ranges

  const render = (items: readonly ChapterRange[], withOverflow: boolean) => {
    const zhTokens = formatRangeTokens(items, '、', '–')
    const enTokens = formatRangeTokens(items, ', ', '–')
    const jaTokens = formatRangeTokens(items, '・', '〜')
    const single = items.length === 1 && items[0]!.start === items[0]!.end && !withOverflow
    return text(
      withOverflow ? `第 ${zhTokens} 章等共 ${total} 章` : `第 ${zhTokens} 章`,
      withOverflow
        ? `Chapters ${enTokens} (${total} total)`
        : `${single ? 'Chapter' : 'Chapters'} ${enTokens}`,
      withOverflow ? `第${jaTokens}章など計${total}章` : `第${jaTokens}章`,
    )
  }

  return {
    inline: render(visible, truncated),
    full: render(ranges, false),
    truncated,
  }
}

function formatRenamePairs(
  impact: CharacterRenameImpact,
  text: LocalizedText,
): string {
  const shown = impact.renames.slice(0, MAX_INLINE_RENAMES)
  const joiner = text('、', ', ', '、')
  const pairs = shown.map(item => text(
    `「${item.previousName}」→「${item.newName}」`,
    `"${item.previousName}" to "${item.newName}"`,
    `「${item.previousName}」→「${item.newName}」`,
  )).join(joiner)
  if (impact.renames.length <= MAX_INLINE_RENAMES) return pairs
  return text(
    `${pairs}等 ${impact.renames.length} 位角色`,
    `${pairs}, and ${impact.renames.length - MAX_INLINE_RENAMES} more`,
    `${pairs}ほか計${impact.renames.length}人`,
  )
}

export function CharacterRenameImpactNotice({ projectKey }: { projectKey: string }) {
  const text = useLocaleStore(state => state.text)
  const currentProject = useProjectStore(state => state.currentProject)
  const renameImpact = useCharacterStore(state => state.renameImpact)
  const dismissRenameImpact = useCharacterStore(state => state.dismissRenameImpact)

  const currentSession = captureProjectSession(currentProject)
  if (
    !renameImpact
    || !currentSession
    || !sameProjectSessionContext(renameImpact.projectSession, currentSession)
    || !sameProjectPathKey(renameImpact.projectSession.projectPath, projectKey)
    || !hasCharacterRenameImpact(renameImpact.impact)
  ) {
    return null
  }

  const { impact } = renameImpact
  const { remnants } = impact
  const syncedCount = impact.syncedBlueprintChapters.length
  const ambiguousCount = impact.skippedAmbiguousBlueprintChapters.length
  const hasRemnants = remnants.blueprintProseChapters.length > 0
    || remnants.coreFields.length > 0
    || remnants.characterProfileCount > 0
    || remnants.finalizedChapters.length > 0
    || remnants.draftChapters.length > 0

  const tone: NoticeTone = ambiguousCount > 0 ? 'warn' : hasRemnants ? 'info' : 'ok'
  const title = syncedCount > 0
    ? text(
        `已同步 ${syncedCount} 章蓝图的出场与视角人物`,
        `Updated Characters and Point of view in ${syncedCount} ${pluralEn(syncedCount, 'blueprint chapter')}`,
        `${syncedCount}章のブループリントの登場人物・視点人物を同期しました`,
      )
    : ambiguousCount > 0
      ? text(
          '角色已改名，部分蓝图因同名未自动更新',
          'Character renamed; some blueprints skipped due to shared names',
          '人物名を変更しました（同名のため一部ブループリントは未更新）',
        )
      : text(
          '角色已改名，以下内容仍保留旧名',
          'Character renamed; existing prose still uses the previous name',
          '人物名を変更しました（以下の本文には旧名が残っています）',
        )

  const pairs = formatRenamePairs(impact, text)
  const syncedChaptersText = syncedCount > 0 ? formatChapterList(impact.syncedBlueprintChapters, text) : null
  const ambiguousChaptersText = ambiguousCount > 0 ? formatChapterList(impact.skippedAmbiguousBlueprintChapters, text) : null

  const scopeItems: string[] = []
  const overflowDetails: Array<{ label: string; full: string }> = []

  if (remnants.blueprintProseChapters.length > 0) {
    const formatted = formatChapterList(remnants.blueprintProseChapters, text)
    const label = text('蓝图剧情描述', 'Blueprint descriptions', 'ブループリント本文')
    scopeItems.push(text(`${label}（${formatted.inline}）`, `${label} (${formatted.inline})`, `${label}（${formatted.inline}）`))
    if (formatted.truncated) overflowDetails.push({ label, full: formatted.full })
  }

  if (remnants.coreFields.length > 0) {
    const labels = [...new Set(remnants.coreFields.map(field => text(...CORE_FIELD_LABELS[field])))]
    const joined = labels.join(text('、', ', ', '、'))
    scopeItems.push(text(`设定与架构（${joined}）`, `Setup and architecture (${joined})`, `設定・構成（${joined}）`))
  }

  if (remnants.characterProfileCount > 0) {
    const count = remnants.characterProfileCount
    scopeItems.push(text(
      `角色档案文本（${count} 位）`,
      `Character profiles (${count} ${pluralEn(count, 'character')})`,
      `人物プロフィール本文（${count}人）`,
    ))
  }

  if (remnants.finalizedChapters.length > 0) {
    const formatted = formatChapterList(remnants.finalizedChapters, text)
    const label = text('已定稿正文', 'Finalized chapters', '定稿本文')
    scopeItems.push(text(`${label}（${formatted.inline}）`, `${label} (${formatted.inline})`, `${label}（${formatted.inline}）`))
    if (formatted.truncated) overflowDetails.push({ label, full: formatted.full })
  }

  if (remnants.draftChapters.length > 0) {
    const formatted = formatChapterList(remnants.draftChapters, text)
    const label = text('未定稿草稿', 'Working drafts', '未定稿の草稿')
    scopeItems.push(text(`${label}（${formatted.inline}）`, `${label} (${formatted.inline})`, `${label}（${formatted.inline}）`))
    if (formatted.truncated) overflowDetails.push({ label, full: formatted.full })
  }

  if (syncedChaptersText?.truncated) {
    overflowDetails.unshift({
      label: text('已同步蓝图', 'Synced blueprints', '同期済みブループリント'),
      full: syncedChaptersText.full,
    })
  }

  const firstBlueprintChapter = impact.syncedBlueprintChapters[0]
    ?? impact.skippedAmbiguousBlueprintChapters[0]
    ?? remnants.blueprintProseChapters[0]

  const openBlueprints = () => {
    openBuiltinEditor(
      'chapter-card-editor',
      text('章节蓝图', 'Chapter blueprint', '章のブループリント'),
      'chapter-card',
      undefined,
      firstBlueprintChapter,
    )
  }

  return (
    <Notice
      tone={tone}
      title={title}
      actions={(
        <>
          {firstBlueprintChapter !== undefined && (
            <Button variant="secondary" size="sm" onClick={openBlueprints}>
              {text('前往蓝图', 'Open blueprints', 'ブループリントを開く')}
            </Button>
          )}
          <Button variant="text" size="sm" onClick={dismissRenameImpact}>
            {text('知道了', 'Dismiss', '閉じる')}
          </Button>
        </>
      )}
    >
      {syncedChaptersText && (
        <p>
          {text(
            `已按 ${pairs} 同步更新${syncedChaptersText.inline}蓝图的「出场人物」与「视角人物」，新建草稿将直接使用新名。`,
            `Updated Characters and Point of view in ${syncedChaptersText.inline} (${pairs}). New drafts will use the updated name.`,
            `${pairs} に合わせて${syncedChaptersText.inline}のブループリントの「登場人物」と「視点人物」を更新しました。今後の新規草稿では新しい名前が使われます。`,
          )}
        </p>
      )}
      {ambiguousChaptersText && (
        <p>
          {text(
            `${ambiguousChaptersText.inline}蓝图存在同名角色，未自动改写「出场人物」或「视角人物」，请前往蓝图手动确认。`,
            `${ambiguousChaptersText.inline} share a character name with another cast member, so Characters and Point of view were left unchanged for you to review.`,
            `${ambiguousChaptersText.inline}のブループリントには同名の人物があるため、「登場人物」「視点人物」は自動更新していません。ブループリントで手動確認してください。`,
          )}
        </p>
      )}
      {hasRemnants && (
        <p>
          {text(
            `已定稿正文、大纲与剧情描述等自由文本按设计不会自动替换，仍保留旧名：${scopeItems.join('；')}。可按需核对。`,
            `Finalized prose, outlines, and free-text descriptions are not replaced automatically and still keep the previous name: ${scopeItems.join('; ')}. Review as needed.`,
            `定稿本文、アウトライン、あらすじなどの自由記述は設計上自動置換されません。旧名が残っている箇所：${scopeItems.join('・')}。必要に応じてご確認ください。`,
          )}
        </p>
      )}
      {overflowDetails.length > 0 && (
        <details className="cast-rename-details">
          <summary>
            <ChevronRight size={13} aria-hidden />
            {text('查看全部涉及章节', 'View all affected chapters', '対象の章をすべて表示')}
          </summary>
          <ul>
            {overflowDetails.map(item => (
              <li key={item.label}>{item.label}{text('：', ': ', '：')}{item.full}</li>
            ))}
          </ul>
        </details>
      )}
    </Notice>
  )
}
