import { ipc } from './ipc-client'
import { randomUUID } from '../utils/id'
import { exportFileStem } from '../shared/project-file-name'
import { type ActionName, requireIpcSuccess } from './ipc-result'
import { useWorkflowStore } from '../stores/workflow-store'
import { currentInterfaceLocale, useLocaleStore } from '../stores/locale-store'
import { authorError, caughtFailure, failureText } from '../i18n/app-errors'
import { AuthorError, note } from '../shared/failure'
import { errorLocaleForRun } from '../i18n/core'
import type { Locale } from '../i18n/types'
import type { FileWriteCommitState, ProjectSessionContext } from '../shared/ipc-channels'
import type {
  FinalizedDraftExportAuthorityReceipt,
  FinalizedDraftExportSnapshot,
} from '../../electron/repositories/finalization-repository'
import {
  getActiveProjectSessionContext,
  sameProjectPathKey,
  sameProjectSessionContext,
} from '../shared/project-session-context'
import { type WritingLanguage, writingLanguageText } from '../shared/writing-language'
import { pluralEn } from '../shared/plural-en'
import { titleIsOwnChapterNumber } from '../shared/chapter-number-title'
import { stripLeadingDuplicateChapterHeading } from '../shared/manuscript-heading-dedup'


export type ExportFormat = 'merged-md' | 'split-md' | 'txt'

interface ExportOptions {
  format: ExportFormat
  grantId: string
  includeOutline?: boolean
  includeCharacters?: boolean
}

export interface ExportProjectSnapshot {
  id: string
  sessionLease: string
  path: string
  name: string
  novelConfig: Readonly<{
    genre: string
    targetAudience: string
    writingLanguage: WritingLanguage
  }>
}

function isProjectSessionCurrent(projectSession: ProjectSessionContext): boolean {
  return sameProjectSessionContext(projectSession, getActiveProjectSessionContext())
}

function isMatchingProjectSnapshot(
  project: ExportProjectSnapshot,
  projectSession: ProjectSessionContext,
): boolean {
  return project.id === projectSession.projectId
    && project.sessionLease === projectSession.leaseId
    && sameProjectPathKey(project.path, projectSession.projectPath)
}

function staleExportResult(locale: Locale): { success: false; error: string } {
  return {
    success: false,
    error: locale === 'en-US'
      ? 'The project session changed. This export was cancelled.'
      : '项目会话已变化，本次导出已取消',
  }
}

type ExportWriteFailureCommitState = Exclude<FileWriteCommitState, 'committed'>

function requireExportWriteSuccess(
  result: { success: boolean; commitState?: FileWriteCommitState; error?: string },
  fallback: ActionName,
): void {
  try {
    requireIpcSuccess(result, fallback)
  } catch (error) {
    throw Object.assign(
      error as AuthorError,
      {
        commitState: result.commitState === 'unknown'
          ? 'unknown'
          : 'not_committed',
      } satisfies { commitState: ExportWriteFailureCommitState },
    )
  }
}

function exportWriteFailureCommitState(error: unknown): ExportWriteFailureCommitState | undefined {
  if (!error || typeof error !== 'object' || !('commitState' in error)) return undefined
  const value = (error as { commitState?: unknown }).commitState
  return value === 'not_committed' || value === 'unknown' ? value : undefined
}

function splitWriteDetail(
  locale: Locale,
  confirmedWritten: readonly string[],
  possiblyWritten: readonly string[],
  definitelyFailed?: string,
): string {
  const none = locale === 'en-US' ? 'none' : '无'
  const detail = locale === 'en-US'
    ? `; confirmed written: ${confirmedWritten.join(', ') || none}; possibly written: ${possiblyWritten.join(', ') || none}; definitely failed: ${definitelyFailed || none}`
    : `；已确认写入: ${confirmedWritten.join(', ') || none}；可能已写入: ${possiblyWritten.join(', ') || none}；确定写入失败: ${definitelyFailed || none}`
  if (possiblyWritten.length === 0) return detail
  return `${detail}${locale === 'en-US'
    ? '; verify possibly written files before retrying; do not retry blindly'
    : '；请先核对可能已写入的文件，不要盲目重试'}`
}

function staleSplitExportResult(
  locale: Locale,
  confirmedWritten: readonly string[],
  possiblyWritten: readonly string[] = [],
  definitelyFailed?: string,
): { success: false; error: string } {
  const stale = staleExportResult(locale)
  return {
    ...stale,
    error: `${stale.error}${splitWriteDetail(
      locale,
      confirmedWritten,
      possiblyWritten,
      definitelyFailed,
    )}`,
  }
}

function unknownSingleWriteDetail(locale: Locale, relativePath: string): string {
  return locale === 'en-US'
    ? `; ${relativePath} may have been written; verify it before retrying and do not retry blindly`
    : `；${relativePath} 可能已写入；请先核对，不要盲目重试`
}

function staleCommittedSingleExportResult(locale: Locale, relativePath: string): { success: false; error: string } {
  const stale = staleExportResult(locale)
  return {
    ...stale,
    error: `${stale.error}${locale === 'en-US'
      ? `; the exported file was already written: ${relativePath}`
      : `；导出文件已确认写入: ${relativePath}`}`,
  }
}

function changedFinalizationResult(
  locale: Locale,
  confirmedWritten: readonly string[] = [],
): { success: false; error: string } {
  const error = locale === 'en-US'
    ? 'The finalized chapters changed. Review the latest versions and confirm the export again.'
    : '定稿章节已变化，请检查最新版本并重新确认导出'
  return {
    success: false,
    error: confirmedWritten.length > 0
      ? `${error}${splitWriteDetail(locale, confirmedWritten, [])}`
      : error,
  }
}

function requireFinalizedExportSnapshot(
  value: unknown,
): FinalizedDraftExportSnapshot[] {
  if (!Array.isArray(value)) throw authorError(currentInterfaceLocale(), { note: note('定稿导出快照无效', 'The finalized export snapshot is invalid.', 'エクスポート用の定稿データが無効です。') })
  const seenChapters = new Set<number>()
  const rows = value.map((candidate) => {
    if (!candidate || typeof candidate !== 'object') throw authorError(currentInterfaceLocale(), { note: note('定稿导出快照无效', 'The finalized export snapshot is invalid.', 'エクスポート用の定稿データが無効です。') })
    const row = candidate as Partial<FinalizedDraftExportSnapshot>
    const { draftId, chapterNumber, version, title, content, finalizationId, contentHash } = row
    if (
      typeof draftId !== 'number' || !Number.isSafeInteger(draftId) || draftId < 1
      || typeof chapterNumber !== 'number' || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1
      || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
      || typeof title !== 'string'
      || typeof content !== 'string'
      || content.trim().length === 0
      || !(finalizationId === null
        || (typeof finalizationId === 'string' && finalizationId.trim().length > 0))
      || typeof contentHash !== 'string' || !/^[a-f0-9]{64}$/u.test(contentHash)
    ) throw authorError(currentInterfaceLocale(), { note: note('有一章的定稿数据不完整，没有导出。', "One chapter's finalized data is incomplete, so nothing was exported.", '1 章分の定稿データが不完全なため、エクスポートしませんでした。') })
    if (seenChapters.has(chapterNumber)) throw authorError(currentInterfaceLocale(), { note: note('第 {chapterNumber} 章存在重复定稿', 'Chapter {chapterNumber} has more than one finalized version.', '第 {chapterNumber} 章の定稿が複数あります。', { chapterNumber }) })
    seenChapters.add(chapterNumber)
    return Object.freeze({
      draftId,
      chapterNumber,
      version,
      title,
      content,
      finalizationId,
      contentHash,
    })
  })
  return rows.sort((left, right) => left.chapterNumber - right.chapterNumber)
}

function exportAuthorityReceipt(
  drafts: readonly FinalizedDraftExportSnapshot[],
): FinalizedDraftExportAuthorityReceipt {
  return drafts.map(({
    draftId,
    chapterNumber,
    version,
    finalizationId,
    contentHash,
  }) => ({ draftId, chapterNumber, version, finalizationId, contentHash }))
}

function renderMarkdownChapter(
  chapterNumber: number,
  title: string,
  content: string,
  writingLanguage: WritingLanguage,
): string {
  const subtitle = titleIsOwnChapterNumber(chapterNumber, title) ? '' : title
  const chapterTitle = writingLanguage === 'en-US'
    ? `Chapter ${chapterNumber}${subtitle ? ` ${subtitle}` : ''}`
    : `第${chapterNumber}章${subtitle ? ` ${subtitle}` : ''}`
  const heading = `# ${chapterTitle}`
  const body = stripLeadingDuplicateChapterHeading({
    chapterNumber,
    chapterTitle: title,
    content,
  })
  return body ? `${heading}\n\n${body}` : heading
}

const PLAIN_OUTLINE_HEADING = /^(?:(?:情节大纲|故事大纲|剧情大纲|章节大纲|大纲|故事梗概|剧情梗概|内容梗概|梗概|故事简介|剧情简介|内容简介|plot[ \t]+outline|story[ \t]+outline|chapter[ \t]+outline|outline|story[ \t]+synopsis|synopsis|(?:story|plot)[ \t]+summary|プロットアウトライン|あらすじ)(?:$|[\s:：])|(?:简介|summary)(?:$|[ \t]*[:：]))/iu
const SENTENCE_TERMINAL_END = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*$/u

function markdownToPlainText(markdown: string, collapseBlankLines = false): string {
  const plain = markdown
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/`(.*?)`/g, '$1')
    .replace(/---+/g, '\n')
  return (collapseBlankLines ? plain.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n') : plain).trim()
}

function formatPlainTextOutline(outline: string, writingLanguage: WritingLanguage): string {
  const withoutQuotes = outline
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
  const plain = markdownToPlainText(withoutQuotes, true)
    .replace(/^[ \t]*={2,}[ \t]*$/gm, '')
    .replace(/\n(?:[ \t]*\n){2,}/g, '\n\n')
    .trim()
  if (!plain) return ''
  const firstLine = plain.split('\n', 1)[0].trim()
  if (PLAIN_OUTLINE_HEADING.test(firstLine) && !SENTENCE_TERMINAL_END.test(firstLine)) {
    return plain
  }
  const heading = writingLanguageText(writingLanguage, '故事大纲', 'Story Outline')
  return `${heading}\n\n${plain}`
}

function splitOutlineFileName(writingLanguage: WritingLanguage): string {
  return writingLanguageText(writingLanguage, '00_故事大纲.md', '00_story_outline.md')
}

function exportOutputName(name: string, format: ExportFormat, disambiguate = false): string {
  const { stem, renamedDevice } = exportFileStem(name)
  const extension = { 'merged-md': '.md', 'split-md': '', txt: '.txt' }[format]
  const suffix = disambiguate || renamedDevice || format === 'split-md' ? `-${randomUUID()}${extension}` : extension
  const encoder = new TextEncoder()
  const byteBudget = 255 - encoder.encode(suffix).length
  const { read } = encoder.encodeInto(stem, new Uint8Array(byteBudget))
  return stem.slice(0, read) + suffix
}

export async function exportNovel(
  options: ExportOptions,
  project: ExportProjectSnapshot,
  projectSession: ProjectSessionContext,
): Promise<{ success: boolean; path?: string; error?: string }> {
  const uiLocale = useLocaleStore.getState().locale
  const errorLocale = errorLocaleForRun(uiLocale, currentInterfaceLocale())
  const text = (zhCNText: string, enUSText: string) => uiLocale === 'en-US' ? enUSText : zhCNText
  const writtenSplitFiles: string[] = []
  let activeWritePath: string | undefined
  if (!isMatchingProjectSnapshot(project, projectSession) || !isProjectSessionCurrent(projectSession)) {
    return staleExportResult(uiLocale)
  }

  const addLog = useWorkflowStore.getState().addLog
  addLog('info', text(
    `开始导出（${formatLabel(options.format, uiLocale)}）...`,
    `Starting export (${formatLabel(options.format, uiLocale)})...`,
  ), uiLocale)

  try {
    const frozenDrafts = requireFinalizedExportSnapshot(await ipc.invokeWithProjectSession(
      projectSession,
      'db:draft-export-snapshot',
      projectSession.projectPath,
    ))
    const authorityReceipt = exportAuthorityReceipt(frozenDrafts)
    if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
    const chapterContents = frozenDrafts.map(draft => ({
      chapterNumber: draft.chapterNumber,
      title: draft.title.trim(),
      name: `chapter_${draft.chapterNumber}.md`,
      content: draft.content,
      markdownContent: renderMarkdownChapter(
        draft.chapterNumber,
        draft.title.trim(),
        draft.content,
        project.novelConfig.writingLanguage,
      ),
    }))

    if (chapterContents.length === 0) {
      return {
        success: false,
        error: text('无可导出的章节（无定稿章节）', 'There are no finalized chapters to export.'),
      }
    }

    if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
    addLog('info', text(
      `找到 ${chapterContents.length} 个已定稿章节`,
      `Found ${chapterContents.length} finalized ${pluralEn(chapterContents.length, 'chapter')}.`,
    ), uiLocale)

    let outline = ''
    if (options.includeOutline) {
      const core = await ipc.invokeWithProjectSession(
        projectSession,
        'db:project-core-get',
        projectSession.projectPath,
      )
      if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
      outline = core?.synopsis?.trim() ?? ''
    }

    let outputPath = exportOutputName(project.name, options.format)
    let singleContent: string | undefined

    switch (options.format) {
      case 'merged-md': {
        let content = `# ${project.name}\n\n`
        content += `> ${project.novelConfig.genre} · ${project.novelConfig.targetAudience}\n\n---\n\n`

        if (outline) {
          content += `${outline}\n\n---\n\n`
        }

        for (const ch of chapterContents) {
          content += ch.markdownContent + '\n\n---\n\n'
        }

        singleContent = content
        break
      }

      case 'split-md': {
        const authorityCurrent = await ipc.invokeWithProjectSession(
          projectSession,
          'db:draft-export-authority-current',
          authorityReceipt,
          projectSession.projectPath,
        )
        if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
        if (!authorityCurrent) return changedFinalizationResult(uiLocale)
        const mkdirResult = await ipc.invoke('fs:grant-mkdir', options.grantId, outputPath)
        if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
        requireIpcSuccess(
          mkdirResult,
          ['创建导出目录', 'create the export directory', 'エクスポート先フォルダーの作成'],
        )

        const outlineFileName = splitOutlineFileName(project.novelConfig.writingLanguage)
        const splitFiles: Array<{ name: string; content: string; action: ActionName }> = [
          ...(outline ? [{
            name: outlineFileName,
            content: outline,
            action: [
              `导出大纲 ${outlineFileName}`,
              `export outline ${outlineFileName}`,
              `${outlineFileName} のエクスポート`,
            ] as const,
          }] : []),
          ...chapterContents.map(ch => ({
            name: ch.name,
            content: ch.markdownContent,
            action: [
              `导出章节 chapter_${ch.chapterNumber}.md`,
              `export chapter chapter_${ch.chapterNumber}.md`,
              `chapter_${ch.chapterNumber}.md のエクスポート`,
            ] as const,
          })),
        ]

        for (const file of splitFiles) {
          const stillCurrent = await ipc.invokeWithProjectSession(
            projectSession,
            'db:draft-export-authority-current',
            authorityReceipt,
            projectSession.projectPath,
          )
          if (!isProjectSessionCurrent(projectSession)) {
            return staleSplitExportResult(uiLocale, writtenSplitFiles)
          }
          if (!stillCurrent) return changedFinalizationResult(uiLocale, writtenSplitFiles)
          activeWritePath = `${outputPath}/${file.name}`
          const writeResult = await ipc.invoke('fs:grant-write-file', options.grantId, activeWritePath, file.content)
          requireExportWriteSuccess(writeResult, file.action)
          writtenSplitFiles.push(activeWritePath)
          activeWritePath = undefined
          if (!isProjectSessionCurrent(projectSession)) {
            return staleSplitExportResult(uiLocale, writtenSplitFiles)
          }
        }

        break
      }

      case 'txt': {
        const bannerRule = '='.repeat(project.name.length * 2)
        let content = `${project.name}\n${bannerRule}\n\n`
        const plainOutline = outline
          ? formatPlainTextOutline(outline, project.novelConfig.writingLanguage)
          : ''
        if (plainOutline) {
          content += `${plainOutline}\n\n${bannerRule}\n\n`
        }

        for (const ch of chapterContents) {
          const plainText = markdownToPlainText(ch.markdownContent)
          content += `${plainText}\n\n`
        }

        singleContent = content
        break
      }
    }

    if (singleContent !== undefined) {
      for (const retry of [false, true]) {
        const authorityCurrent = await ipc.invokeWithProjectSession(
          projectSession,
          'db:draft-export-authority-current',
          authorityReceipt,
          projectSession.projectPath,
        )
        if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
        if (!authorityCurrent) return changedFinalizationResult(uiLocale)
        activeWritePath = outputPath
        const writeResult = await ipc.invoke('fs:grant-write-file', options.grantId, outputPath, singleContent)
        if (!retry && !writeResult.success && writeResult.commitState === 'not_committed'
          && writeResult.failure?.code === 'SECURE_FS_ALREADY_EXISTS') {
          activeWritePath = undefined
          if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
          outputPath = exportOutputName(project.name, options.format, true)
          continue
        }
        requireExportWriteSuccess(writeResult, ['写入导出文件', 'write the exported file', 'エクスポート先のファイルへの書き込み'])
        activeWritePath = undefined
        if (!isProjectSessionCurrent(projectSession)) {
          return staleCommittedSingleExportResult(uiLocale, outputPath)
        }
        break
      }
    }

    if (!isProjectSessionCurrent(projectSession)) return staleExportResult(uiLocale)
    addLog('info', text(`导出完成: ${outputPath}`, `Export complete: ${outputPath}`), uiLocale)
    return { success: true, path: outputPath }
  } catch (error) {
    const commitState = activeWritePath
      ? exportWriteFailureCommitState(error) ?? 'unknown'
      : undefined
    const possiblyWritten = activeWritePath && commitState === 'unknown'
      ? [activeWritePath]
      : []
    const definitelyFailed = activeWritePath && commitState === 'not_committed'
      ? activeWritePath
      : undefined
    if (!isProjectSessionCurrent(projectSession)) {
      if (options.format === 'split-md' && (writtenSplitFiles.length > 0 || activeWritePath)) {
        return staleSplitExportResult(
          uiLocale,
          writtenSplitFiles,
          possiblyWritten,
          definitelyFailed,
        )
      }
      const stale = staleExportResult(uiLocale)
      return activeWritePath && commitState === 'unknown'
        ? { ...stale, error: `${stale.error}${unknownSingleWriteDetail(uiLocale, activeWritePath)}` }
        : stale
    }
    const partialWriteDetail = options.format === 'split-md' && (writtenSplitFiles.length > 0 || activeWritePath)
      ? splitWriteDetail(uiLocale, writtenSplitFiles, possiblyWritten, definitelyFailed)
      : activeWritePath && commitState === 'unknown'
        ? unknownSingleWriteDetail(uiLocale, activeWritePath)
        : ''
    const fallback = commitState === 'unknown'
      ? note('无法确认写入结果', 'Could not confirm the write', '書き込み結果を確認できません')
      : undefined
    const errorMessage = `${failureText(errorLocale, caughtFailure(error), { fallback })}${partialWriteDetail}`
    addLog('error', text(`导出失败: ${errorMessage}`, `Export failed: ${errorMessage}`), uiLocale)
    return { success: false, error: errorMessage }
  }
}

function formatLabel(format: ExportFormat, locale: Locale): string {
  const labels: Record<ExportFormat, readonly [string, string]> = {
    'merged-md': ['合并 Markdown', 'Merged Markdown'],
    'split-md': ['分章 Markdown', 'Split Markdown'],
    'txt': ['纯文本 TXT', 'Plain text (TXT)'],
  }
  return labels[format][locale === 'en-US' ? 1 : 0]
}
