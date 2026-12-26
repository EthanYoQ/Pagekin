import { ignoreFailure } from '../shared/ignore-failure'
import { ipc } from './ipc-client'
import { promptLanguageText } from './prompt-language'
import { activeNarrativeThreadBlock, listRelevantNarrativeThreads, readCharacterProfiles } from './workflows/chapter-context-readers'
import { blueprintCastMentionTexts, previousChapterEnding } from '../shared/character-context-selection'
import { localizeNovelConfigFacts } from '../shared/novel-config-localization'
import { EDITOR_CONTEXT_PLAN, EDITOR_CONTEXT_PREVIOUS_ENDING_BELOW, type EditorContextBlock, type EditorContextReadKind,
  type EditorInlineChapterContext, type EditorInlineRequest } from '../shared/editor-inline-generation'
import type { NovelConfig, ProjectSessionContext } from '../shared/ipc-channels'
import type { WritingLanguage } from '../shared/writing-language'
import { BLUEPRINT_BRIDGE_FIELDS } from '../shared/blueprint-bridge-fields'
import { formatEpistemicStorySecretsBlock, parseStorySecrets, type EpistemicCharacterRef, type StorySecret } from '../shared/story-secrets'

type Read = { text: string } | 'unreadable'

export async function prepareEditorChapterContext(request: {
  session: ProjectSessionContext
  novelConfig: Partial<NovelConfig>
  language: WritingLanguage
  chapterNumber: number
  action: EditorInlineRequest['action']
  precedingChars: number
}): Promise<{ context: EditorInlineChapterContext; threadsLeftOut: number }> {
  const { session, language, chapterNumber } = request
  const path = session.projectPath
  const say = (zh: string, en: string) => promptLanguageText(language, zh, en)
  const wanted = new Map(EDITOR_CONTEXT_PLAN[request.action].flatMap(entry => 'maxChars' in entry ? [] : [[entry.kind, entry.required] as const]))
  let threadsLeftOut = 0
  const blueprint = wanted.has('blueprint') || wanted.has('characters') || wanted.has('threads')
    ? await ignoreFailure('chapter blueprint unavailable', () =>
      ipc.invokeWithProjectSession(session, 'db:blueprint-get', chapterNumber, path)) : null
  const storySecrets: StorySecret[] = wanted.has('blueprint') || wanted.has('threads')
    ? parseStorySecrets(await ignoreFailure('story secrets unavailable', () =>
      ipc.invokeWithProjectSession(session, 'db:story-secrets-get', path)))
    : []
  const names = blueprint?.characters ?? []
  let rosterEntriesForSecrets: readonly EpistemicCharacterRef[] | undefined
  if (storySecrets.length > 0 && blueprint?.povCharacter?.trim()) {
    const roster = await ignoreFailure('character roster unavailable for story secrets', () =>
      ipc.invokeWithProjectSession(session, 'db:character-roster-read', path))
    if (roster && (roster.status === 'ready' || roster.status === 'empty')) {
      rosterEntriesForSecrets = roster.entries
    }
  }
  const epistemicSecretsText = storySecrets.length > 0
    ? formatEpistemicStorySecretsBlock(storySecrets, {
        chapterNumber,
        povCharacterName: blueprint?.povCharacter,
        characters: rosterEntriesForSecrets,
        writingLanguage: language,
      }).combinedText
    : ''
  let previousEndingPromise: Promise<Read> | null = null
  const readPreviousEnding = (): Promise<Read> => {
    if (chapterNumber <= 1 || request.precedingChars >= EDITOR_CONTEXT_PREVIOUS_ENDING_BELOW) {
      return Promise.resolve({ text: '' })
    }
    if (!previousEndingPromise) {
      previousEndingPromise = (async (): Promise<Read> => {
        try {
          const meta = await ipc.invokeWithProjectSession(session, 'db:draft-get-finalized', chapterNumber - 1, path)
          const full = meta ? await ipc.invokeWithProjectSession(session, 'db:draft-get-full', meta.id, path) : null
          return { text: full ? previousChapterEnding(full.content) : '' }
        } catch {
          return 'unreadable'
        }
      })()
    }
    return previousEndingPromise
  }
  const reads: Partial<Record<EditorContextReadKind, () => Promise<Read>>> = {
    style: async () => {
      const pov = localizeNovelConfigFacts({ narrativePOV: request.novelConfig.narrativePOV }, language).narrativePOV
      return { text: [pov && say(`叙事视角：${pov}`, `Point of view: ${pov}`),
        request.novelConfig.writingStyle?.trim() && say(`文风：${request.novelConfig.writingStyle.trim()}`, `Style: ${request.novelConfig.writingStyle.trim()}`),
        request.novelConfig.globalGuidance?.trim() && say(`全局写作要求：${request.novelConfig.globalGuidance.trim()}`, `Global requirements: ${request.novelConfig.globalGuidance.trim()}`),
      ].filter(Boolean).join('\n') }
    },
    blueprint: async () => {
      if (blueprint === undefined) return 'unreadable'
      const blueprintText = !blueprint ? '' : [
        [say('标题', 'Title'), blueprint.title], [say('本章作用', 'Role'), blueprint.role], [say('本章目的', 'Purpose'), blueprint.purpose],
        [say('关键事件', 'Key events'), blueprint.keyEvents], [say('出场人物', 'Characters'), blueprint.characters.join(say('、', ', '))],
        [say('悬念钩子', 'Hook'), blueprint.suspenseHook], [say('作者微操', 'Author guidance'), blueprint.userGuidance],
        ...BLUEPRINT_BRIDGE_FIELDS.map(({ key, contract }) => [say(contract.zhCN, contract.enUS), blueprint[key]]),
      ].filter(([, value]) => value?.trim()).map(([label, value]) => `${label}${say('：', ': ')}${value!.trim()}`).join('\n')
      return { text: [blueprintText, epistemicSecretsText].filter(Boolean).join('\n\n') }
    },
    characters: async () => {
      const profileNames = [...names, blueprint?.povCharacter?.trim() ?? ''].filter(Boolean)
      const previousRead = await readPreviousEnding()
      const previousEndingText = previousRead === 'unreadable' ? '' : previousRead.text
      const mentionTexts = blueprintCastMentionTexts(blueprint, previousEndingText)
      const read = await readCharacterProfiles(path, session, language, chapterNumber, profileNames, undefined, mentionTexts)
      return read.unavailable ? 'unreadable' : { text: read.text }
    },
    threads: async () => {
      const threads = await listRelevantNarrativeThreads(path, session, { chapterNumber, title: blueprint?.title ?? '', keyEvents: blueprint?.keyEvents ?? '', characters: names })
      if (threads === null) return 'unreadable'
      const block = activeNarrativeThreadBlock(threads, chapterNumber, language)
      threadsLeftOut = block.leftOut
      return { text: block.lines.join('\n') }
    },
    'previous-ending': () => readPreviousEnding(),
  }
  const blocks: EditorContextBlock[] = []
  const unreadable: EditorContextReadKind[] = []
  await Promise.all([...wanted].map(async ([kind, required]) => {
    const read = await reads[kind]!().catch((): Read => 'unreadable')
    if (read === 'unreadable') unreadable.push(kind)
    else if (read.text.trim()) blocks.push({ kind, text: read.text, required })
  }))
  const order = [...wanted.keys()]
  blocks.sort((a, b) => order.indexOf(a.kind as EditorContextReadKind) - order.indexOf(b.kind as EditorContextReadKind))
  unreadable.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return { context: { version: 1, chapterNumber, blocks, unreadable }, threadsLeftOut }
}
