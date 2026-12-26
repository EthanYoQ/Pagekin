import { describe, expect, it } from 'vitest'
import {
  formatBlueprintStorySecretsBlock,
  formatEpistemicStorySecretsBlock,
  isStorySecretKnownByCharacter,
  parseStorySecrets,
  partitionStorySecretsForChapter,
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
  it('parses valid JSON strings and arrays while dropping malformed entries and duplicate ids', () => {
    const raw = JSON.stringify([
      makeSecret({ id: 's1', visibility: 'selected', knownByCharacterIds: ['char-shen', 'char-shen', ''] }),
      makeSecret({ id: 's1', title: '重复' }),
      { id: 'bad', title: '', truth: '缺标题', visibility: 'nobody', knownByCharacterIds: [], revealChapter: null, revealedInFinalizedChapter: null },
      makeSecret({ id: 's2', visibility: 'nobody', knownByCharacterIds: ['char-lin'], revealChapter: null }),
    ])
    expect(parseStorySecrets(raw)).toEqual([
      makeSecret({ id: 's1', visibility: 'selected', knownByCharacterIds: ['char-shen'] }),
      makeSecret({ id: 's2', visibility: 'nobody', knownByCharacterIds: [], revealChapter: null }),
    ])
    expect(parseStorySecrets('not-json')).toEqual([])
  })

  it('throws STORY_SECRETS_INVALID on invalid payload during explicit validation', () => {
    expect(() => validateStorySecrets('bad')).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ id: 'dup' }), makeSecret({ id: 'dup' })])).toThrow('STORY_SECRETS_INVALID')
    expect(() => validateStorySecrets([makeSecret({ revealChapter: 0 })])).toThrow('STORY_SECRETS_INVALID')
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
    expect(linCh5.knownFacts.map(item => item.id)).toEqual(['selected-lin', 'public-secret', 'revealed-ch4', 'scheduled-ch5'])
    expect(linCh5.forbiddenSecrets.map(item => item.id)).toEqual(['nobody-future', 'selected-shen'])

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
})
