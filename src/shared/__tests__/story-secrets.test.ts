import { describe, expect, it } from 'vitest'
import {
  MAX_INLINE_STORY_SECRETS_PROMPT_CHARS,
  MAX_WORKFLOW_STORY_SECRETS_PROMPT_CHARS,
  effectiveCharacterKnownChapter,
  formatBlueprintStorySecretsBlock,
  formatEpistemicStorySecretsBlock,
  hasActiveSelectedStorySecretInWindow,
  hasUnrevealedSelectedStorySecret,
  isStorySecretKnownByCharacter,
  partitionStorySecretsForChapter,
  storySecretKnownScopeLabel,
  validateStorySecrets,
  type StorySecret,
} from '../story-secrets'

const CHARACTERS = [
  { characterId: 'char-lin', name: '林岚', aliases: ['青霜剑客'] },
  { characterId: 'char-shen', name: '沈舟', aliases: [] },
]

function makeSecret(overrides: Partial<StorySecret> = {}): StorySecret {
  return {
    id: 'sec-1',
    title: '沈舟是内鬼',
    truth: '沈舟早已把北塔密钥交给黑潮会。',
    visibility: 'nobody',
    knownByCharacterIds: [],
    revealChapter: 10,
    revealedInFinalizedChapter: null,
    ...overrides,
  }
}

describe('story-secrets', () => {
  it('normalizes valid secrets and deduplicates trimmed knownByCharacterIds on selected visibility', () => {
    const validated = validateStorySecrets([
      makeSecret({
        id: ' s1 ',
        title: ' 沈舟是内鬼 ',
        truth: ' 沈舟早已把北塔密钥交给黑潮会。 ',
        visibility: 'selected',
        knownByCharacterIds: [' char-shen ', 'char-shen', 'char-lin'],
      }),
      makeSecret({ id: 's2', visibility: 'nobody', knownByCharacterIds: [], revealChapter: null }),
      makeSecret({ id: 's3', visibility: 'public', knownByCharacterIds: [], revealChapter: null }),
    ])
    expect(validated).toEqual([
      makeSecret({
        id: 's1',
        title: '沈舟是内鬼',
        truth: '沈舟早已把北塔密钥交给黑潮会。',
        visibility: 'selected',
        knownByCharacterIds: ['char-shen', 'char-lin'],
      }),
      makeSecret({ id: 's2', visibility: 'nobody', knownByCharacterIds: [], revealChapter: null }),
      makeSecret({ id: 's3', visibility: 'public', knownByCharacterIds: [], revealChapter: null }),
    ])
    expect(validateStorySecrets([])).toEqual([])
  })

  it('throws STORY_SECRETS_INVALID on malformed or inconsistent payloads', () => {
    expect(() => validateStorySecrets('not-json')).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets('bad')).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets(null)).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([null])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ id: ' ' })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ title: '' })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ truth: '   ' })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ id: 'dup' }), makeSecret({ id: ' dup ' })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ revealChapter: 0 })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ revealedInFinalizedChapter: -1 })])).toThrow('STORY_SECRETS_INVALID')
    const withoutRevealChapter: Record<string, unknown> = { ...makeSecret() }
    delete withoutRevealChapter.revealChapter
    const withoutRevealedInFinalizedChapter: Record<string, unknown> = { ...makeSecret() }
    delete withoutRevealedInFinalizedChapter.revealedInFinalizedChapter
    expect(() => validateStorySecrets([withoutRevealChapter])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret(), revealChapter: undefined }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret(), revealChapter: '' }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([withoutRevealedInFinalizedChapter])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret(), revealedInFinalizedChapter: undefined }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret(), revealedInFinalizedChapter: '' }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret(), visibility: 'secret' }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret({ visibility: 'selected' }), knownByCharacterIds: 'char-1' }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret({ visibility: 'nobody' }), knownByCharacterIds: 'char-1' }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([{ ...makeSecret({ visibility: 'selected' }), knownByCharacterIds: ['char-1', 42] }])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ visibility: 'selected', knownByCharacterIds: [''] })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ visibility: 'selected', knownByCharacterIds: ['   '] })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ visibility: 'selected', knownByCharacterIds: ['c'.repeat(81)] })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ visibility: 'nobody', knownByCharacterIds: ['char-1'] })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ visibility: 'public', knownByCharacterIds: ['char-1'] })])).toThrow('STORY_SECRETS_INVALID')
    expect(validateStorySecrets([makeSecret()])).toHaveLength(1)
  })

  it('partitions knownFacts vs forbiddenSecrets by visibility, reveal chapter, finalized reveal, and POV identity/alias', () => {
    const secrets: StorySecret[] = [
      makeSecret({ id: 'nobody-future', visibility: 'nobody', revealChapter: 10 }),
      makeSecret({ id: 'selected-shen', visibility: 'selected', knownByCharacterIds: ['char-shen'], revealChapter: 12 }),
      makeSecret({ id: 'selected-lin', visibility: 'selected', knownByCharacterIds: ['char-lin'], revealChapter: 12 }),
      makeSecret({ id: 'public-secret', visibility: 'public', revealChapter: null }),
      makeSecret({ id: 'revealed-ch4', visibility: 'nobody', revealChapter: 15, revealedInFinalizedChapter: 4 }),
      makeSecret({ id: 'scheduled-ch5', visibility: 'nobody', revealChapter: 5 }),
    ]

    const linCh5 = partitionStorySecretsForChapter(secrets, {
      chapterNumber: 5,
      povCharacterName: '青霜剑客',
      characters: CHARACTERS,
    })
    expect(linCh5.knownFacts.map(item => item.id)).toEqual(['selected-lin', 'public-secret', 'revealed-ch4'])
    expect(linCh5.forbiddenSecrets.map(item => item.id)).toEqual(['nobody-future', 'selected-shen', 'scheduled-ch5'])

    const linCh3 = partitionStorySecretsForChapter(secrets, {
      chapterNumber: 3,
      povCharacterId: 'char-lin',
      characters: CHARACTERS,
    })
    expect(linCh3.knownFacts.map(item => item.id)).toEqual(['selected-lin', 'public-secret'])
    expect(linCh3.forbiddenSecrets.map(item => item.id)).toEqual(['nobody-future', 'selected-shen', 'revealed-ch4', 'scheduled-ch5'])

    expect(isStorySecretKnownByCharacter(secrets[1]!, 'char-shen')).toBe(true)
    expect(isStorySecretKnownByCharacter(secrets[1]!, 'char-lin')).toBe(false)
  })

  it('separates planned reveal, reader-only reveal, per-character learning chapter, and public reveal across chapters 19-81', () => {
    const cast = [
      { characterId: 'char-protagonist', name: '主角', aliases: [] },
      { characterId: 'char-villain', name: '反派', aliases: [] },
      { characterId: 'char-bystander', name: '路人', aliases: [] },
    ]
    const perCharacterSecret = validateStorySecrets([
      makeSecret({
        id: 'sec-mentor',
        title: '师父是真凶',
        truth: '师父正是当年灭门案的幕后真凶。',
        visibility: 'selected',
        knownByCharacterIds: ['char-villain', 'char-protagonist'],
        knownByFromChapter: { 'char-protagonist': 80 },
        revealChapter: 20,
        readerRevealedChapter: 20,
        revealedInFinalizedChapter: null,
      }),
    ])[0]!

    for (const chapterNumber of [19, 20, 21, 79]) {
      const protagonistDraft = formatEpistemicStorySecretsBlock([perCharacterSecret], {
        chapterNumber,
        povCharacterId: 'char-protagonist',
        characters: cast,
        writingLanguage: 'zh-CN',
      })
      expect(protagonistDraft.knownFacts).toEqual([])
      expect(protagonistDraft.forbiddenSecrets.map(item => item.id)).toEqual(['sec-mentor'])
      expect(protagonistDraft.knownText).toBe('')
      expect(protagonistDraft.forbiddenText).toContain('<epistemic_forbidden_knowledge>')
      expect(protagonistDraft.forbiddenText).toContain('师父是真凶')
      expect(protagonistDraft.forbiddenText).toContain('知情范围：反派')
      expect(protagonistDraft.forbiddenText).not.toContain('知情范围：反派、主角')
      expect(protagonistDraft.forbiddenText).toContain('第 20 章仅向读者揭晓')

      const villainDraft = partitionStorySecretsForChapter([perCharacterSecret], {
        chapterNumber,
        povCharacterId: 'char-villain',
        characters: cast,
      })
      expect(villainDraft.knownFacts.map(item => item.id)).toEqual(['sec-mentor'])
      expect(villainDraft.forbiddenSecrets).toEqual([])

      const blueprintBlock = formatBlueprintStorySecretsBlock([perCharacterSecret], {
        startChapter: chapterNumber,
        endChapter: chapterNumber,
        writingLanguage: 'zh-CN',
        characters: cast,
      })
      expect(blueprintBlock).toContain('<epistemic_forbidden_knowledge>')
      expect(blueprintBlock).toContain('师父是真凶')
      expect(blueprintBlock).toContain('反派、主角（第 80 章起）')
      expect(blueprintBlock).toContain('第 20 章仅向读者揭晓')
    }

    for (const chapterNumber of [80, 81]) {
      const protagonistDraft = formatEpistemicStorySecretsBlock([perCharacterSecret], {
        chapterNumber,
        povCharacterId: 'char-protagonist',
        characters: cast,
        writingLanguage: 'zh-CN',
      })
      expect(protagonistDraft.knownFacts.map(item => item.id)).toEqual(['sec-mentor'])
      expect(protagonistDraft.forbiddenSecrets).toEqual([])
      expect(protagonistDraft.knownText).toContain('【当前视角已知真相】')
      expect(protagonistDraft.knownText).toContain('师父是真凶')
      expect(protagonistDraft.forbiddenText).toBe('')

      const bystanderDraft = partitionStorySecretsForChapter([perCharacterSecret], {
        chapterNumber,
        povCharacterId: 'char-bystander',
        characters: cast,
      })
      expect(bystanderDraft.knownFacts).toEqual([])
      expect(bystanderDraft.forbiddenSecrets.map(item => item.id)).toEqual(['sec-mentor'])
    }

    expect(isStorySecretKnownByCharacter(perCharacterSecret, 'char-villain')).toBe(true)
    expect(isStorySecretKnownByCharacter(perCharacterSecret, 'char-protagonist')).toBe(false)

    const publicFromCh80 = validateStorySecrets([
      makeSecret({
        id: 'sec-mentor-public',
        title: '师父是真凶',
        truth: '师父正是当年灭门案的幕后真凶。',
        visibility: 'selected',
        knownByCharacterIds: ['char-villain'],
        revealChapter: 20,
        readerRevealedChapter: 20,
        publiclyKnownFromChapter: 80,
        revealedInFinalizedChapter: null,
      }),
    ])[0]!

    for (const chapterNumber of [19, 20, 21, 79]) {
      expect(isStorySecretKnownByCharacter(publicFromCh80, 'char-protagonist', chapterNumber)).toBe(false)
      expect(formatBlueprintStorySecretsBlock([publicFromCh80], {
        startChapter: chapterNumber,
        endChapter: chapterNumber,
        writingLanguage: 'zh-CN',
        characters: cast,
      })).toContain('师父是真凶')
    }
    for (const chapterNumber of [80, 81]) {
      expect(isStorySecretKnownByCharacter(publicFromCh80, 'char-protagonist', chapterNumber)).toBe(true)
      expect(formatBlueprintStorySecretsBlock([publicFromCh80], {
        startChapter: chapterNumber,
        endChapter: chapterNumber,
        writingLanguage: 'zh-CN',
        characters: cast,
      })).toBe('')
    }
  })

  it('validates knownByFromChapter, readerRevealedChapter, and publiclyKnownFromChapter strictly', () => {
    expect(() => validateStorySecrets([
      makeSecret({ visibility: 'selected', knownByCharacterIds: ['char-shen'], knownByFromChapter: { 'char-lin': 5 } }),
    ])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([
      makeSecret({ visibility: 'nobody', knownByCharacterIds: [], knownByFromChapter: { 'char-shen': 5 } }),
    ])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([
      makeSecret({ visibility: 'selected', knownByCharacterIds: ['char-shen'], knownByFromChapter: { 'char-shen': 0 } }),
    ])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([
      makeSecret({ readerRevealedChapter: 0 }),
    ])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([
      makeSecret({ publiclyKnownFromChapter: -2 }),
    ])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([
      makeSecret({ visibility: 'public', publiclyKnownFromChapter: 10 }),
    ])).toThrow('STORY_SECRETS_INVALID')
  })

  it('unifies Chapter 1 public reveal and min-chapter effectiveCharacterKnownChapter across summary and drafting', () => {
    const publicAtCh1 = validateStorySecrets([
      makeSecret({
        id: 'sec-public-ch1',
        visibility: 'nobody',
        publiclyKnownFromChapter: 1,
        revealedInFinalizedChapter: null,
      }),
    ])[0]!
    expect(effectiveCharacterKnownChapter(publicAtCh1, 'char-lin')).toBe(1)
    expect(isStorySecretKnownByCharacter(publicAtCh1, 'char-lin', 1)).toBe(true)
    expect(isStorySecretKnownByCharacter(publicAtCh1, 'char-lin')).toBe(true)

    const earlierPublicThanPersonal = validateStorySecrets([
      makeSecret({
        id: 'sec-min-ch',
        visibility: 'selected',
        knownByCharacterIds: ['char-lin'],
        knownByFromChapter: { 'char-lin': 80 },
        publiclyKnownFromChapter: 20,
        revealedInFinalizedChapter: null,
      }),
    ])[0]!
    expect(effectiveCharacterKnownChapter(earlierPublicThanPersonal, 'char-lin')).toBe(20)
    expect(isStorySecretKnownByCharacter(earlierPublicThanPersonal, 'char-lin')).toBe(false)
    expect(isStorySecretKnownByCharacter(earlierPublicThanPersonal, 'char-lin', 19)).toBe(false)
    expect(isStorySecretKnownByCharacter(earlierPublicThanPersonal, 'char-lin', 20)).toBe(true)
  })

  it('preserves __proto__ and prototype keys safely in knownByFromChapter without corrupting prototypes', () => {
    const rawKnownByFromChapter: Record<string, number> = {}
    Object.defineProperty(rawKnownByFromChapter, '__proto__', {
      value: 5,
      enumerable: true,
      writable: true,
      configurable: true,
    })
    const [validated] = validateStorySecrets([
      makeSecret({
        id: 'sec-proto-key',
        visibility: 'selected',
        knownByCharacterIds: ['__proto__', 'constructor'],
        knownByFromChapter: rawKnownByFromChapter,
      }),
    ])
    expect(validated?.knownByFromChapter).toBeDefined()
    expect(Object.getPrototypeOf(validated!.knownByFromChapter)).toBe(Object.prototype)
    expect(Object.hasOwn(validated!.knownByFromChapter!, '__proto__')).toBe(true)
    expect(Object.entries(validated!.knownByFromChapter!)).toEqual([['__proto__', 5]])
    expect(effectiveCharacterKnownChapter(validated!, '__proto__')).toBe(5)
    expect(isStorySecretKnownByCharacter(validated!, '__proto__', 4)).toBe(false)
    expect(isStorySecretKnownByCharacter(validated!, '__proto__', 5)).toBe(true)
    expect(effectiveCharacterKnownChapter(validated!, 'constructor')).toBe(1)
    expect(isStorySecretKnownByCharacter(validated!, 'constructor', 1)).toBe(true)
  })

  it('formats knownFacts and <epistemic_forbidden_knowledge> cleanly in zh-CN and en-US', () => {
    const secrets = [
      makeSecret({ id: 's-forbid', title: '幕后主使', truth: '议长才是黑潮会首领。', visibility: 'selected', knownByCharacterIds: ['char-shen'], revealChapter: 14 }),
      makeSecret({ id: 's-known', title: '失窃印章', truth: '林岚私藏了北塔印章。', visibility: 'selected', knownByCharacterIds: ['char-lin'], revealChapter: 8 }),
    ]
    const zh = formatEpistemicStorySecretsBlock(secrets, {
      chapterNumber: 4,
      povCharacterName: '林岚',
      characters: CHARACTERS,
      writingLanguage: 'zh-CN',
    })
    expect(zh.knownText).toContain('【当前视角已知真相】')
    expect(zh.knownText).toContain('失窃印章')
    expect(zh.forbiddenText).toContain('<epistemic_forbidden_knowledge>')
    expect(zh.forbiddenText).toContain('幕后主使')
    expect(zh.forbiddenText).toContain('知情范围：沈舟')
    expect(zh.forbiddenText).toContain('计划第 14 章揭晓')
    expect(zh.forbiddenText).toContain('</epistemic_forbidden_knowledge>')

    const en = formatEpistemicStorySecretsBlock(secrets, {
      chapterNumber: 4,
      povCharacterName: '林岚',
      characters: CHARACTERS,
      writingLanguage: 'en-US',
    })
    expect(en.knownText).toContain('[Known story facts for current chapter and POV]')
    expect(en.forbiddenText).toContain('<epistemic_forbidden_knowledge>')
    expect(en.forbiddenText).toContain('planned reveal Chapter 14')

    const bp = formatBlueprintStorySecretsBlock(secrets, {
      startChapter: 1,
      endChapter: 5,
      writingLanguage: 'zh-CN',
      characters: CHARACTERS,
    })
    expect(bp).toContain('<epistemic_forbidden_knowledge>')
    expect(bp).toContain('幕后主使')
    expect(bp).toContain('失窃印章')
  })

  it('rejects more than MAX_STORY_SECRET_KNOWN_BY characters in validateStorySecrets instead of truncating', () => {
    const tooMany = Array.from({ length: 51 }, (_, index) => `char-${index + 1}`)
    expect(() => validateStorySecrets([
      makeSecret({ id: 'over-limit', visibility: 'selected', knownByCharacterIds: tooMany }),
    ])).toThrow('STORY_SECRETS_INVALID')
    expect(validateStorySecrets([
      makeSecret({ id: 'at-limit', visibility: 'selected', knownByCharacterIds: tooMany.slice(0, 50) }),
    ])[0]!.knownByCharacterIds).toHaveLength(50)
  })

  it('treats ambiguous POV alias/name collisions as unknown so unrevealed secrets never leak', () => {
    const ambiguousRoster = [
      { characterId: 'char-aaron', name: 'Aaron', aliases: ['Bob'] },
      { characterId: 'char-bob', name: 'Bob', aliases: [] },
    ]
    const secret = makeSecret({
      id: 'sec-aaron-only',
      visibility: 'selected',
      knownByCharacterIds: ['char-aaron'],
      revealChapter: 20,
    })
    const partitioned = partitionStorySecretsForChapter([secret], {
      chapterNumber: 3,
      povCharacterName: 'Bob',
      characters: ambiguousRoster,
    })
    expect(partitioned.knownFacts).toEqual([])
    expect(partitioned.forbiddenSecrets.map(item => item.id)).toEqual(['sec-aaron-only'])
  })

  it('resolves unambiguous historical primary names, blocks rename collisions, and ignores retired secondary aliases', () => {
    const renamedRoster = [
      { characterId: 'char-a', name: '林青', aliases: [] },
      { characterId: 'char-shen', name: '沈舟', aliases: [] },
    ]
    const secretA = makeSecret({
      id: 'sec-a-only',
      visibility: 'selected',
      knownByCharacterIds: ['char-a'],
      revealChapter: 20,
    })
    const resolvedRenamed = partitionStorySecretsForChapter([secretA], {
      chapterNumber: 3,
      povCharacterName: '林岚',
      characters: renamedRoster,
      historicalAliases: [
        { characterId: 'char-a', name: '林岚', sourceKey: 'op-1', validThrough: 1 },
      ],
    })
    expect(resolvedRenamed.knownFacts.map(item => item.id)).toEqual(['sec-a-only'])
    expect(resolvedRenamed.forbiddenSecrets).toEqual([])

    const collidedRoster = [
      { characterId: 'char-a', name: '林青', aliases: [] },
      { characterId: 'char-b', name: '林岚', aliases: [] },
    ]
    const secretB = makeSecret({
      id: 'sec-b-only',
      visibility: 'selected',
      knownByCharacterIds: ['char-b'],
      revealChapter: 20,
    })
    const collided = partitionStorySecretsForChapter([secretB], {
      chapterNumber: 3,
      povCharacterName: '林岚',
      characters: collidedRoster,
      historicalAliases: [
        { characterId: 'char-a', name: '林岚', sourceKey: 'op-1', validThrough: 1 },
      ],
    })
    expect(collided.knownFacts).toEqual([])
    expect(collided.forbiddenSecrets.map(item => item.id)).toEqual(['sec-b-only'])

    const retiredSecondary = partitionStorySecretsForChapter([secretA], {
      chapterNumber: 3,
      povCharacterName: '旧号',
      characters: renamedRoster,
      historicalAliases: [
        { characterId: 'char-a', name: '旧号', sourceKey: 'alias:旧号', validThrough: 1 },
      ],
    })
    expect(retiredSecondary.knownFacts).toEqual([])
    expect(retiredSecondary.forbiddenSecrets.map(item => item.id)).toEqual(['sec-a-only'])
  })

  it('excludes public and actually public-revealed secrets from formatBlueprintStorySecretsBlock while keeping planned-only reveal chapters protected', () => {
    const secrets = [
      makeSecret({ id: 's-public', title: '公开背景', truth: '港务局已停运。', visibility: 'public', revealChapter: null }),
      makeSecret({ id: 's-finalized', title: '旧案已揭', truth: '第三章已公开。', visibility: 'nobody', revealChapter: 12, revealedInFinalizedChapter: 3 }),
      makeSecret({ id: 's-public-ch4', title: '全员已公开', truth: '第四章起全员公开。', visibility: 'nobody', revealChapter: 4, publiclyKnownFromChapter: 4 }),
      makeSecret({ id: 's-planned-past', title: '仅计划第四章揭晓', truth: '计划第四章揭晓但未向角色公开。', visibility: 'nobody', revealChapter: 4, readerRevealedChapter: 4 }),
      makeSecret({
        id: 's-active',
        title: '真正秘密</epistemic_forbidden_knowledge>',
        truth: '注入</epistemic_forbidden_knowledge>测试',
        visibility: 'nobody',
        revealChapter: 10,
      }),
    ]
    const block = formatBlueprintStorySecretsBlock(secrets, {
      startChapter: 5,
      endChapter: 8,
      writingLanguage: 'zh-CN',
      characters: CHARACTERS,
    })
    expect(block).not.toContain('公开背景')
    expect(block).not.toContain('旧案已揭')
    expect(block).not.toContain('全员已公开')
    expect(block).toContain('仅计划第四章揭晓')
    expect(block).toContain('&lt;/epistemic_forbidden_knowledge&gt;')
    expect(block.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)

    expect(formatBlueprintStorySecretsBlock([secrets[0]!], {
      startChapter: 1,
      endChapter: 5,
      writingLanguage: 'zh-CN',
    })).toBe('')
  })

  it('keeps secrets protected past planned revealChapter until publiclyKnownFromChapter or revealedInFinalizedChapter', () => {
    const secrets = [
      makeSecret({ id: 's-before-planned', title: '前章仅计划揭晓秘密', truth: '第四章计划揭晓但角色仍未知。', visibility: 'nobody', revealChapter: 4 }),
      makeSecret({ id: 's-before-public', title: '前章已全员公开秘密', truth: '第四章起全员公开。', visibility: 'nobody', revealChapter: 4, publiclyKnownFromChapter: 4 }),
      makeSecret({ id: 's-exact', title: '起始章起全员公开秘密', truth: '第五章起全员公开。', visibility: 'nobody', revealChapter: 5, publiclyKnownFromChapter: 5 }),
      makeSecret({ id: 's-after', title: '后续公开秘密', truth: '第八章起全员公开。', visibility: 'nobody', revealChapter: 8, publiclyKnownFromChapter: 8 }),
      makeSecret({ id: 's-finalized-same', title: '已定稿揭晓秘密', truth: '第五章定稿已揭晓。', visibility: 'nobody', revealChapter: 10, revealedInFinalizedChapter: 5 }),
    ]
    const block = formatBlueprintStorySecretsBlock(secrets, {
      startChapter: 5,
      endChapter: 8,
      writingLanguage: 'zh-CN',
      characters: CHARACTERS,
    })
    expect(block).toContain('前章仅计划揭晓秘密')
    expect(block).not.toContain('前章已全员公开秘密')
    expect(block).not.toContain('起始章起全员公开秘密')
    expect(block).not.toContain('已定稿揭晓秘密')
    expect(block).toContain('后续公开秘密')
  })

  it('never leaks raw character UUIDs in storySecretKnownScopeLabel and detects active unrevealed selected secrets', () => {
    const selected = makeSecret({
      id: 'sec-uuid',
      visibility: 'selected',
      knownByCharacterIds: ['char-uuid-999', 'char-lin', 'char-uuid-888'],
      revealChapter: 10,
    })
    const selectedPublicCh10 = makeSecret({
      id: 'sec-public-ch10',
      visibility: 'selected',
      knownByCharacterIds: ['char-lin'],
      revealChapter: 10,
      publiclyKnownFromChapter: 10,
    })
    const partialZh = storySecretKnownScopeLabel(selected, 'zh-CN', CHARACTERS)
    expect(partialZh).toContain('林岚')
    expect(partialZh).toContain('2 位未命名角色')
    expect(partialZh).not.toContain('char-uuid-999')
    expect(partialZh).not.toContain('char-uuid-888')

    const allMissingEn = storySecretKnownScopeLabel(
      makeSecret({ id: 'sec-one', visibility: 'selected', knownByCharacterIds: ['char-uuid-777'] }),
      'en-US',
      [],
    )
    expect(allMissingEn).toBe('1 unnamed character')
    expect(allMissingEn).not.toContain('char-uuid-777')

    expect(hasUnrevealedSelectedStorySecret([selected], 5)).toBe(true)
    expect(hasUnrevealedSelectedStorySecret([selected], 10)).toBe(true)
    expect(hasUnrevealedSelectedStorySecret([selectedPublicCh10], 9)).toBe(true)
    expect(hasUnrevealedSelectedStorySecret([selectedPublicCh10], 10)).toBe(false)
    expect(hasUnrevealedSelectedStorySecret([makeSecret({ visibility: 'selected', knownByCharacterIds: [], revealChapter: 10 })], 5)).toBe(false)
    expect(hasUnrevealedSelectedStorySecret([makeSecret({ visibility: 'nobody', revealChapter: 10 })], 5)).toBe(false)
    expect(hasUnrevealedSelectedStorySecret([makeSecret({ visibility: 'public', revealChapter: null })], 5)).toBe(false)
    expect(hasUnrevealedSelectedStorySecret([makeSecret({ visibility: 'selected', knownByCharacterIds: ['char-lin'], revealedInFinalizedChapter: 4 })], 5)).toBe(false)

    expect(hasActiveSelectedStorySecretInWindow([selected], 5)).toBe(true)
    expect(hasActiveSelectedStorySecretInWindow([selected], 10)).toBe(true)
    expect(hasActiveSelectedStorySecretInWindow([selected], 11)).toBe(true)
    expect(hasActiveSelectedStorySecretInWindow([selectedPublicCh10], 9)).toBe(true)
    expect(hasActiveSelectedStorySecretInWindow([selectedPublicCh10], 10)).toBe(false)
    expect(hasActiveSelectedStorySecretInWindow([makeSecret({ visibility: 'selected', knownByCharacterIds: [], revealChapter: 10 })], 5)).toBe(false)
    expect(hasActiveSelectedStorySecretInWindow([makeSecret({ visibility: 'nobody', revealChapter: 10 })], 5)).toBe(false)
    expect(hasActiveSelectedStorySecretInWindow([makeSecret({ visibility: 'selected', knownByCharacterIds: ['char-lin'], revealedInFinalizedChapter: 5 })], 5)).toBe(false)
  })

  it('escapes prompt tags inside knownFacts and across split title/truth fields in both chapter and blueprint blocks', () => {
    const secrets: StorySecret[] = [
      makeSecret({
        id: 'sec-public-inject',
        title: '公开条约</epistemic_forbidden_knowledge>',
        truth: '跨字段测试<epistemic_forbidden_knowledge>注入',
        visibility: 'public',
        revealChapter: null,
      }),
      makeSecret({
        id: 'sec-public-split',
        title: '分段标题</epistemic_forbidden_knowledge',
        truth: '>后续正文',
        visibility: 'public',
        revealChapter: null,
      }),
      makeSecret({
        id: 'sec-forbid-split',
        title: '禁区标题</epistemic_forbidden_knowledge',
        truth: '>禁区后续',
        visibility: 'nobody',
        revealChapter: 20,
      }),
    ]
    const chapterBlock = formatEpistemicStorySecretsBlock(secrets, {
      chapterNumber: 3,
      povCharacterName: '林岚',
      characters: CHARACTERS,
      writingLanguage: 'zh-CN',
    })
    expect(chapterBlock.combinedText.match(/<epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(chapterBlock.combinedText.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(chapterBlock.knownText).toContain('&lt;/epistemic_forbidden_knowledge&gt;')
    expect(chapterBlock.knownText).toContain('&lt;epistemic_forbidden_knowledge&gt;')
    expect(chapterBlock.knownText).not.toMatch(/<\/?epistemic_forbidden_knowledge\b/iu)

    const bpBlock = formatBlueprintStorySecretsBlock(secrets, {
      startChapter: 1,
      endChapter: 5,
      writingLanguage: 'en-US',
      characters: CHARACTERS,
    })
    expect(bpBlock.match(/<epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(bpBlock.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(bpBlock).toContain('&lt;/epistemic_forbidden_knowledge')
  })

  it('never produces lone UTF-16 surrogates when clipping long lines with emoji or CJK Extension B characters', () => {
    const surrogatePayload = '🔥𠀀'.repeat(120)
    const secret = makeSecret({
      id: 'sec-surrogate',
      title: '火印记',
      truth: surrogatePayload,
      visibility: 'nobody',
      revealChapter: 20,
    })
    for (let maxChars = 140; maxChars <= 200; maxChars += 1) {
      const formatted = formatEpistemicStorySecretsBlock([secret], {
        chapterNumber: 2,
        writingLanguage: 'zh-CN',
        maxChars,
      })
      expect(formatted.combinedText.length).toBeLessThanOrEqual(maxChars)
      expect(formatted.combinedText).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u)
      expect(formatted.combinedText).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u)
    }
  })

  it('discloses omitted knownFacts when forbiddenSecrets overflow maxChars while keeping budget and tag invariants', () => {
    const secrets: StorySecret[] = [
      ...Array.from({ length: 8 }, (_, index) => makeSecret({
        id: `forbid-${index + 1}`,
        title: `禁区${index + 1}`,
        truth: `未公开核心内容${index + 1}：${'绝密细节。'.repeat(25)}`,
        visibility: 'nobody',
        revealChapter: 20,
      })),
      ...Array.from({ length: 3 }, (_, index) => makeSecret({
        id: `known-${index + 1}`,
        title: `已知${index + 1}`,
        truth: `公开事实${index + 1}`,
        visibility: 'public',
        revealChapter: null,
      })),
    ]
    const zh = formatEpistemicStorySecretsBlock(secrets, {
      chapterNumber: 3,
      writingLanguage: 'zh-CN',
      maxChars: 650,
    })
    expect(zh.combinedText.length).toBeLessThanOrEqual(650)
    expect(zh.knownText).toBe('')
    expect(zh.forbiddenText).toContain('3 条已知真相')
    expect(zh.combinedText.match(/<epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(zh.combinedText.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)

    const en = formatEpistemicStorySecretsBlock(secrets, {
      chapterNumber: 3,
      writingLanguage: 'en-US',
      maxChars: 750,
    })
    expect(en.combinedText.length).toBeLessThanOrEqual(750)
    expect(en.knownText).toBe('')
    expect(en.forbiddenText).toContain('3 known facts omitted due to length limit')
    expect(en.combinedText.match(/<epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(en.combinedText.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
  })

  it('bounds formatEpistemicStorySecretsBlock and formatBlueprintStorySecretsBlock to maxChars with forbidden-first priority and valid XML tags', () => {
    expect(MAX_INLINE_STORY_SECRETS_PROMPT_CHARS).toBe(4_000)
    expect(MAX_WORKFLOW_STORY_SECRETS_PROMPT_CHARS).toBe(12_000)

    const manySecrets: StorySecret[] = [
      ...Array.from({ length: 12 }, (_, index) => makeSecret({
        id: `forbid-${index + 1}`,
        title: `禁区秘密${index + 1}`,
        truth: `核心禁区真相${index + 1}：${'保密详情。'.repeat(25)}`,
        visibility: 'nobody',
        revealChapter: 20,
      })),
      ...Array.from({ length: 12 }, (_, index) => makeSecret({
        id: `known-${index + 1}`,
        title: `已知真相${index + 1}`,
        truth: `已公开背景${index + 1}：${'公开说明。'.repeat(25)}`,
        visibility: 'public',
        revealChapter: null,
      })),
    ]

    const bounded = formatEpistemicStorySecretsBlock(manySecrets, {
      chapterNumber: 3,
      povCharacterName: '林岚',
      characters: CHARACTERS,
      writingLanguage: 'zh-CN',
      maxChars: 900,
    })
    expect(bounded.combinedText.length).toBeLessThanOrEqual(900)
    expect(bounded.forbiddenText).toContain('<epistemic_forbidden_knowledge>')
    expect(bounded.forbiddenText).toContain('</epistemic_forbidden_knowledge>')
    expect(bounded.forbiddenText.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(bounded.forbiddenText).toContain('禁区秘密1')
    expect(bounded.forbiddenText).toContain('因长度上限已省略')
    expect(bounded.knownText).toBe('')

    const roomForBoth = formatEpistemicStorySecretsBlock(
      [manySecrets[0]!, manySecrets[12]!, manySecrets[13]!],
      {
        chapterNumber: 3,
        povCharacterName: '林岚',
        characters: CHARACTERS,
        writingLanguage: 'en-US',
        maxChars: 800,
      },
    )
    expect(roomForBoth.combinedText.length).toBeLessThanOrEqual(800)
    expect(roomForBoth.forbiddenText).toContain('</epistemic_forbidden_knowledge>')
    expect(roomForBoth.knownText).toContain('[Known story facts for current chapter and POV]')

    const boundedBp = formatBlueprintStorySecretsBlock(manySecrets, {
      startChapter: 1,
      endChapter: 5,
      writingLanguage: 'zh-CN',
      characters: CHARACTERS,
      maxChars: 750,
    })
    expect(boundedBp.length).toBeLessThanOrEqual(750)
    expect(boundedBp).toContain('<epistemic_forbidden_knowledge>')
    expect(boundedBp).toContain('</epistemic_forbidden_knowledge>')
    expect(boundedBp.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
    expect(boundedBp).toContain('因长度上限已省略')
  })

  it('reserves omission disclosure space at inline and workflow budget boundaries when forbidden secrets nearly fill or clip at maxChars', () => {
    const budgets = [
      MAX_INLINE_STORY_SECRETS_PROMPT_CHARS,
      MAX_WORKFLOW_STORY_SECRETS_PROMPT_CHARS,
    ]
    const knownFacts: StorySecret[] = [
      makeSecret({
        id: 'known-boundary-1',
        title: '已知背景一',
        truth: '北塔在十年前曾发生过一次封锁事故。',
        visibility: 'public',
        revealChapter: null,
      }),
      makeSecret({
        id: 'known-boundary-2',
        title: '已知背景二',
        truth: '港务局已正式撤离东侧码头。',
        visibility: 'public',
        revealChapter: null,
      }),
    ]

    for (const budget of budgets) {
      for (const writingLanguage of ['zh-CN', 'en-US'] as const) {
        const forbidden: StorySecret[] = []
        for (let index = 1; index <= 40; index += 1) {
          const candidate = makeSecret({
            id: `forbid-near-${budget}-${index}`,
            title: `禁区条目${index}`,
            truth: '密'.repeat(650),
            visibility: 'nobody',
            revealChapter: 20,
          })
          const next = [...forbidden, candidate]
          const nextLength = formatEpistemicStorySecretsBlock(next, {
            chapterNumber: 3,
            writingLanguage,
            characters: CHARACTERS,
          }).forbiddenText.length
          if (nextLength > budget - 150) {
            break
          }
          forbidden.push(candidate)
        }
        const probeSecret = makeSecret({
          id: `forbid-near-${budget}-tail`,
          title: '禁区尾项',
          truth: '甲',
          visibility: 'nobody',
          revealChapter: 20,
        })
        const probeLength = formatEpistemicStorySecretsBlock([...forbidden, probeSecret], {
          chapterNumber: 3,
          writingLanguage,
          characters: CHARACTERS,
        }).forbiddenText.length
        const padLength = budget - 10 - probeLength
        expect(padLength).toBeGreaterThan(0)
        const nearFullForbidden: StorySecret[] = [
          ...forbidden,
          { ...probeSecret, truth: `甲${'乙'.repeat(padLength)}` },
        ]
        const unreserved = formatEpistemicStorySecretsBlock(nearFullForbidden, {
          chapterNumber: 3,
          writingLanguage,
          characters: CHARACTERS,
        })
        expect(unreserved.forbiddenText.length).toBeGreaterThanOrEqual(budget - 20)
        expect(unreserved.forbiddenText.length).toBeLessThanOrEqual(budget)

        const multiBoundary = formatEpistemicStorySecretsBlock(
          [...nearFullForbidden, ...knownFacts],
          {
            chapterNumber: 3,
            writingLanguage,
            characters: CHARACTERS,
            maxChars: budget,
          },
        )
        expect(multiBoundary.combinedText.length).toBeLessThanOrEqual(budget)
        expect(multiBoundary.combinedText.match(/<epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
        expect(multiBoundary.combinedText.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
        if (writingLanguage === 'zh-CN') {
          expect(multiBoundary.combinedText).toContain('2 条已知真相因长度上限已省略')
        } else {
          expect(multiBoundary.combinedText).toContain('2 known facts omitted due to length limit')
        }

        const singleHugeForbidden = makeSecret({
          id: `forbid-huge-${budget}`,
          title: '超长禁区秘密',
          truth: '绝密'.repeat(budget),
          visibility: 'nobody',
          revealChapter: 20,
        })
        const singleClipped = formatEpistemicStorySecretsBlock(
          [singleHugeForbidden, ...knownFacts],
          {
            chapterNumber: 3,
            writingLanguage,
            characters: CHARACTERS,
            maxChars: budget,
          },
        )
        expect(singleClipped.combinedText.length).toBeLessThanOrEqual(budget)
        expect(singleClipped.combinedText.match(/<epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
        expect(singleClipped.combinedText.match(/<\/epistemic_forbidden_knowledge>/gu)).toHaveLength(1)
        if (writingLanguage === 'zh-CN') {
          expect(singleClipped.combinedText).toContain('2 条已知真相因长度上限已省略')
        } else {
          expect(singleClipped.combinedText).toContain('2 additional known facts omitted due to length limit')
        }
      }
    }
  })
})
