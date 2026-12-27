import { ignoreFailure } from '../shared/ignore-failure'
import { ipc } from './ipc-client'
import { promptLanguageText } from './prompt-language'
import { activeNarrativeThreadBlock, listRelevantNarrativeThreads, readCharacterProfiles } from './workflows/chapter-context-readers'
import { blueprintCastMentionTexts, previousChapterEnding } from '../shared/character-context-selection'
import { localizeNovelConfigFacts } from '../shared/novel-config-localization'
import { EDITOR_CONTEXT_PLAN, EDITOR_CONTEXT_PREVIOUS_ENDING_BELOW, type EditorContextBlock, type EditorContextReadKind,
  type EditorInlineChapterContext, type EditorInlineRequest } from '../shared/editor-inline-generation'
import type { NovelConfig, ProjectSessionContext } from '../shared/ipc-channels'
import type { CharacterRosterSnapshot } from '../shared/character-roster'
import type { WritingLanguage } from '../shared/writing-language'
import { BLUEPRINT_BRIDGE_FIELDS } from '../shared/blueprint-bridge-fields'
import {
  MAX_INLINE_STORY_SECRETS_PROMPT_CHARS,
  formatEpistemicStorySecretsBlock,
  hasUnrevealedSelectedStorySecret,
  validateStorySecrets,
  type EpistemicCharacterRef,
  type StorySecret,
} from '../shared/story-secrets'
import { authorError } from '../i18n/app-errors'
import { note } from '../shared/failure'
import { currentInterfaceLocale } from '../stores/locale-store'

type Read = { text: string } | 'unreadable'
type RosterLoadResult = { status: 'ok'; roster: CharacterRosterSnapshot } | { status: 'unreadable' }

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
  const needsBlueprint = wanted.has('blueprint') || wanted.has('characters') || wanted.has('threads') || wanted.has('secrets')
  const needsSecrets = wanted.has('secrets')
  const needsRoster = wanted.has('characters') || needsSecrets
  const [blueprint, secrets, rosterLoad] = await Promise.all([
    needsBlueprint
      ? ignoreFailure('chapter blueprint unavailable', () =>
          ipc.invokeWithProjectSession(session, 'db:blueprint-get', chapterNumber, path))
      : Promise.resolve(null),
    needsSecrets
      ? ipc.invokeWithProjectSession(session, 'db:story-secrets-get', path)
          .then(raw => validateStorySecrets(raw))
          .catch(cause => {
            throw authorError(currentInterfaceLocale(), {
              note: note(
                '无法读取故事秘密，本次没有生成。请重试或检查作品文件。',
                'Could not read story secrets, so nothing was generated. Try again or check the project files.',
                '物語の秘密を読み込めなかったため、生成していません。もう一度お試しいただくか、作品ファイルを確認してください。',
              ),
            }, { cause })
          })
      : Promise.resolve<StorySecret[]>([]),
    needsRoster
      ? ipc.invokeWithProjectSession(session, 'db:character-roster-read', path)
          .then((roster): RosterLoadResult => ({ status: 'ok', roster }))
          .catch((): RosterLoadResult => ({ status: 'unreadable' }))
      : Promise.resolve<RosterLoadResult | null>(null),
  ])
  const names = blueprint?.characters ?? []
  const validRoster = rosterLoad?.status === 'ok' && (rosterLoad.roster.status === 'ready' || rosterLoad.roster.status === 'empty')
    ? rosterLoad.roster
    : undefined
  const rosterEntriesForSecrets: readonly EpistemicCharacterRef[] | undefined = validRoster?.entries
  const rosterAliasesForSecrets = validRoster?.aliases
  if (
    needsSecrets
    && rosterEntriesForSecrets === undefined
    && hasUnrevealedSelectedStorySecret(secrets, chapterNumber)
  ) {
    throw authorError(currentInterfaceLocale(), {
      note: note(
        '角色名册读取失败，无法核对秘密归属。请重试或检查角色页。',
        'Could not read the character roster to verify story secret ownership. Try again or check the Characters page.',
        '人物名簿を読み込めず、物語の秘密の知情者を確認できません。再試行するか人物ページを確認してください。',
      ),
    })
  }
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
      return { text: blueprintText }
    },
    secrets: async () => {
      if (secrets.length === 0) return { text: '' }
      return {
        text: formatEpistemicStorySecretsBlock(secrets, {
          chapterNumber,
          povCharacterName: blueprint?.povCharacter,
          characters: rosterEntriesForSecrets,
          historicalAliases: rosterAliasesForSecrets,
          writingLanguage: language,
          maxChars: MAX_INLINE_STORY_SECRETS_PROMPT_CHARS,
        }).combinedText,
      }
    },
    characters: async () => {
      if (rosterLoad?.status === 'unreadable') return 'unreadable'
      const profileNames = [...names, blueprint?.povCharacter?.trim() ?? ''].filter(Boolean)
      const previousRead = await readPreviousEnding()
      const previousEndingText = previousRead === 'unreadable' ? '' : previousRead.text
      const mentionTexts = blueprintCastMentionTexts(blueprint, previousEndingText)
      const preloadedRoster = rosterLoad?.status === 'ok' ? rosterLoad.roster : undefined
      const read = await readCharacterProfiles(path, session, language, chapterNumber, profileNames, undefined, mentionTexts, preloadedRoster)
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
