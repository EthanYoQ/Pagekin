import { randomUUID } from 'node:crypto'
import type BetterSqlite3 from 'better-sqlite3'
import type { CharacterStateNode } from '../../src/shared/character-continuity'
import type { CharacterFieldSnapshot } from '../../src/shared/character-identity'
import { applyKeyItemsDelta, type CharacterKeyItemDelta } from '../../src/shared/character-key-items-merge'
import type { FinalizedCharacterContext, KeyItemsReplayNotice } from '../../src/shared/finalized-continuity'
import {
  replayDerivedKeyItemsAfterChapter,
  resolvePreChapterKeyItems,
  type KeyItemsReplayResult,
} from './character-continuity-repository'

export function stripMutableCharacterContext(
  characters: FinalizedCharacterContext['characters'],
) {
  return characters.map(({ fields: _fields, preChapterKeyItems: _preChapterKeyItems, ...character }) => {
    void _fields
    void _preChapterKeyItems
    return character
  })
}

export function deltaAllowsEmptyKeyItems(
  keyItemsDelta: readonly CharacterKeyItemDelta[] | undefined,
): boolean {
  return Boolean(keyItemsDelta?.some(delta => delta.op === 'consume' || delta.op === 'remove'))
}

export function resolveKeyItemsUpdateValue(input: {
  nodes: readonly CharacterStateNode[]
  chapterNumber: number
  actual: CharacterFieldSnapshot
  explicitValue?: string
  keyItemsDelta?: readonly CharacterKeyItemDelta[]
}): string {
  const { nodes, chapterNumber, actual, explicitValue, keyItemsDelta } = input
  if (!keyItemsDelta?.length) return explicitValue ?? ''
  const fallback = actual.provenance.kind === 'legacy' ? actual.value : ''
  const baseline = resolvePreChapterKeyItems(nodes, chapterNumber, fallback) ?? ''
  return applyKeyItemsDelta(baseline, keyItemsDelta)
}

export function toKeyItemsRecheckNotice(
  characterId: string,
  characterName: string,
  result: KeyItemsReplayResult,
): KeyItemsReplayNotice | null {
  if (
    result.needsRecheckFromChapter === undefined
    || !result.stopReason
    || result.stopReason === 'author-anchor'
  ) {
    return null
  }
  const notice: KeyItemsReplayNotice = {
    characterId,
    characterName,
    stoppedAtChapter: result.stoppedAtChapter ?? result.needsRecheckFromChapter,
    stopReason: result.stopReason,
    needsRecheckFromChapter: result.needsRecheckFromChapter,
  }
  console.warn('[character-key-items-replay] 关键物品派生重放遇到旧快照边界，需从对应章节核对', notice)
  return notice
}

export function replayKeyItemsAfterChapter(
  db: BetterSqlite3.Database,
  input: {
    characterId: string
    characterName: string
    afterChapter: number
    tokenPrefix: string
  },
): KeyItemsReplayResult {
  return replayDerivedKeyItemsAfterChapter(db, {
    characterId: input.characterId,
    characterName: input.characterName,
    afterChapter: input.afterChapter,
    replayToken: `${input.tokenPrefix}:${randomUUID().slice(0, 8)}`,
  })
}
