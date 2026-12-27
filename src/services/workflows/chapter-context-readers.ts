import { ipc } from '../ipc-client'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import type { WritingLanguage } from '../../shared/writing-language'
import { promptLanguageText } from '../prompt-language'
import { pluralEn } from '../../shared/plural-en'
import { CHARACTER_STATE_TEXT_FIELDS, type CharacterRosterEntry, type CharacterRosterSnapshot } from '../../shared/character-roster'
import { selectActiveCast } from '../../shared/character-context-selection'
import { characterTimelinePromptLines, type CharacterTimelinePromptLines } from '../../shared/character-timeline-prompt'
import { isChapterThreadTaskSchedule, narrativeThreadSchedule, type ChapterThreadTask, type NarrativeThreadView } from '../../shared/narrative-thread'
import { escapePromptTag } from '../../shared/story-secrets'

const ACTIVE_THREAD_CONTEXT_MAX_CHARS = 1200
const ACTIVE_THREAD_CONTEXT_MAX_ITEMS = 6

export interface CharacterProfilesRead {
  text: string
  timeline: CharacterTimelinePromptLines
  timelineUnits: number
  timelineUnavailable: boolean
  rosterRevision?: number
  entries?: readonly CharacterRosterEntry[]
  historicalAliases?: CharacterRosterSnapshot['aliases']
  unavailable?: true
}

async function readCharacterTimeline(
  projectPath: string,
  projectSession: ProjectSessionContext,
  language: WritingLanguage,
  chapterNumber: number,
  entries: readonly CharacterRosterEntry[],
  selected: ReadonlySet<CharacterRosterEntry>,
  mentionTexts: readonly string[] = [],
): Promise<CharacterTimelinePromptLines | null> {
  const characterIds = [...selected].flatMap(card => card.characterId ?? [])
  try {
    return characterTimelinePromptLines({
      nodes: await ipc.invokeWithProjectSession(projectSession, 'db:character-continuity-nodes', characterIds, projectPath),
      chapter: chapterNumber,
      characterIds,
      currentNames: new Map(entries.flatMap(card => card.characterId ? [[card.characterId, card.name] as const] : [])),
      language,
      mentionTexts,
    })
  } catch {
    return null
  }
}

export async function readCharacterProfiles(
  projectPath: string,
  projectSession: ProjectSessionContext,
  writingLanguage: WritingLanguage,
  chapterNumber: number,
  relevantCharacterNames: readonly string[],
  recordedTimeline: CharacterTimelinePromptLines | undefined,
  mentionTexts: readonly string[] = [],
  preloadedRoster?: CharacterRosterSnapshot,
  castOptions?: { povCharacterName?: string | null; previousEndingText?: string | null },
): Promise<CharacterProfilesRead> {
  const unavailable = (text: string, rosterRevision?: number): CharacterProfilesRead => ({ text, timeline: {}, timelineUnits: 0, timelineUnavailable: false, rosterRevision, unavailable: true })
  try {
    const roster = preloadedRoster ?? await ipc.invokeWithProjectSession(projectSession, 'db:character-roster-read', projectPath)
    if (roster.status !== 'ready' && roster.status !== 'empty') {
      return unavailable(promptLanguageText(
        writingLanguage,
        '（角色资料来源未知或待修复；未作为作者事实注入）',
        '(character-profile provenance is unknown or needs repair; it was not injected as author fact)',
      ), roster.revision)
    }
    const profiles: string[] = []
    const selected = new Set(selectActiveCast({
      entries: roster.entries,
      explicitNames: relevantCharacterNames,
      povCharacterName: castOptions?.povCharacterName,
      mentionTexts,
      previousEndingText: castOptions?.previousEndingText,
      historicalAliases: roster.aliases,
    }))
    const allMentionTexts = castOptions?.previousEndingText
      ? [...mentionTexts, castOptions.previousEndingText]
      : mentionTexts
    const read = recordedTimeline ?? await readCharacterTimeline(
      projectPath,
      projectSession,
      writingLanguage,
      chapterNumber,
      roster.entries,
      selected,
      allMentionTexts,
    )
    const timeline = read ?? {}
    let timelineUnits = 0
    for (const card of selected) {
      const timelineLines = card.characterId ? timeline[card.characterId] : undefined
      const facts = [
        card.gender && `gender: ${card.gender}`,
        card.age && `age: ${card.age}`,
        card.appearance && `appearance: ${card.appearance}`,
        card.personality && `personality: ${card.personality}`,
        card.background && `background: ${card.background}`,
        card.abilities && `abilities: ${card.abilities}`,
        card.motivation && `motivation: ${card.motivation}`,
        card.arc && `arc: ${card.arc}`,
        card.notes && `notes: ${card.notes}`,
      ].filter(Boolean)
      if (!timelineLines) for (const relationship of card.relationships ?? []) {
        const target = relationship.target?.trim()
        const relation = relationship.relation?.trim()
        if (target && relation) facts.push(`relationship: ${target} (${relation})`)
      }
      const legacyRelationshipNotes = card.legacyRelationshipNotes?.trim()
      if (legacyRelationshipNotes) {
        facts.push(promptLanguageText(
          writingLanguage,
          `relationship（legacy 来源未知）: ${legacyRelationshipNotes}`,
          `relationship (legacy provenance unknown): ${legacyRelationshipNotes}`,
        ))
      }
      if (timelineLines) {
        facts.push(...timelineLines)
        timelineUnits += new TextEncoder().encode(timelineLines.map(line => ` | ${line}`).join('')).length
      } else for (const field of CHARACTER_STATE_TEXT_FIELDS) {
        const provenance = card.currentState?.provenance?.[field]
        const value = card.currentState?.[field]?.trim()
        if (provenance?.kind === 'author' && provenance.chapterNumber <= chapterNumber && value) {
          facts.push(`${field}@chapter${provenance.chapterNumber}: ${value}`)
        }
      }
      profiles.push(`${card.name} (${card.role || 'unknown'})${facts.length ? ` | ${facts.join(' | ')}` : ''}`)
    }
    return {
      text: profiles.length > 0 ? profiles.join('\n') : '',
      timeline,
      timelineUnits,
      timelineUnavailable: read === null,
      rosterRevision: roster.revision,
      entries: roster.entries,
      historicalAliases: roster.aliases,
    }
  } catch {
    return unavailable(promptLanguageText(
      writingLanguage,
      '（角色资料读取失败；未把旧 currentState 或 characters_arch 当作作者事实）',
      '(character profiles unavailable; legacy currentState and characters_arch were not treated as author facts)',
    ))
  }
}

export async function listRelevantNarrativeThreads(
  projectPath: string,
  projectSession: ProjectSessionContext,
  chapter: { chapterNumber: number; title: string; keyEvents: string; characters: readonly string[] },
): Promise<NarrativeThreadView[] | null> {
  try {
    return await ipc.invokeWithProjectSession(
      projectSession,
      'db:narrative-thread-list-relevant',
      { chapterNumber: chapter.chapterNumber, title: chapter.title, keyEvents: chapter.keyEvents, characters: [...chapter.characters] },
      projectPath,
    )
  } catch {
    return null
  }
}

export function threadScheduleNote(schedule: ChapterThreadTask['schedule']): { zhCN: string; enUS: string } {
  if (schedule.kind === 'overdue') {
    return { zhCN: `已逾期 ${schedule.chaptersOverdue} 章`, enUS: `overdue by ${schedule.chaptersOverdue} ${pluralEn(schedule.chaptersOverdue, 'chapter')}` }
  }
  return schedule.kind === 'assigned'
    ? { zhCN: '作者指定本章推进', enUS: 'assigned by the author to this chapter' }
    : { zhCN: '本章到期', enUS: 'due this chapter' }
}

export function activeNarrativeThreadBlock(
  threads: readonly NarrativeThreadView[],
  chapterNumber: number,
  writingLanguage: WritingLanguage,
): { text: string; lines: string[]; count: number; leftOut: number } {
  const header = promptLanguageText(
    writingLanguage,
    '【当前相关活跃叙事线索】',
    '[Relevant active narrative threads]',
  )
  const lines: string[] = []
  let usedChars = header.length + 1
  let eligibleCount = 0
  for (const thread of threads) {
    const source = thread.events.filter(event => event.chapterNumber < chapterNumber).at(-1)
    const schedule = narrativeThreadSchedule(thread, chapterNumber)
    if (!schedule || schedule.kind === 'terminal') continue
    if (schedule.kind === 'later' && !source) continue
    eligibleCount += 1
    if (lines.length === ACTIVE_THREAD_CONTEXT_MAX_ITEMS) continue
    let line: string
    if (schedule.kind === 'later') {
      const safeEvidence = escapePromptTag(source!.evidence, 'director_foreshadowing_only')
      line = promptLanguageText(
        writingLanguage,
        `- 已发生正文事实（来源第${source!.chapterNumber}章：${safeEvidence}）`,
        `- Established prose fact (source Chapter ${source!.chapterNumber}: ${safeEvidence})`,
      )
    } else {
      const note = isChapterThreadTaskSchedule(schedule) ? threadScheduleNote(schedule) : null
      const mark = note ? promptLanguageText(writingLanguage, `${note.zhCN}；`, `${note.enUS}; `) : ''
      const knownPart = source
        ? promptLanguageText(
          writingLanguage,
          `；已发生正文事实（来源第${source.chapterNumber}章：${source.evidence}）`,
          `; established fact (source Chapter ${source.chapterNumber}: ${source.evidence})`,
        )
        : promptLanguageText(writingLanguage, '；尚未在正文显露', '; not yet revealed in prose')
      const safeIntent = escapePromptTag(thread.authorIntent, 'director_foreshadowing_only')
      const directorIntent = promptLanguageText(
        writingLanguage,
        `<director_foreshadowing_only>仅导演暗线意图，未揭晓前人物不得知晓或说破：${safeIntent}</director_foreshadowing_only>`,
        `<director_foreshadowing_only>director-only foreshadowing intent; characters must not know or state before reveal: ${safeIntent}</director_foreshadowing_only>`,
      )
      line = promptLanguageText(
        writingLanguage,
        `- ${thread.title} [${thread.status}]（${mark}目标第${thread.targetStartChapter}–${thread.targetEndChapter}章${knownPart}；${directorIntent}）`,
        `- ${thread.title} [${thread.status}] (${mark}target Chapters ${thread.targetStartChapter}–${thread.targetEndChapter}${knownPart}; ${directorIntent})`,
      )
    }
    const nextLength = line.length + (lines.length > 0 ? 1 : 0)
    if (usedChars + nextLength > ACTIVE_THREAD_CONTEXT_MAX_CHARS) continue
    lines.push(line)
    usedChars += nextLength
  }
  const leftOut = eligibleCount - lines.length
  if (lines.length === 0) return { text: '', lines, count: 0, leftOut }
  return { text: `${header}\n${lines.join('\n')}`, lines, count: lines.length, leftOut }
}
