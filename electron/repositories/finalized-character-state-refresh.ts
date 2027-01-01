import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type BetterSqlite3 from 'better-sqlite3'
import {
  canRefreshDerivedContinuityEpoch,
  type CharacterFieldSnapshot,
  type DerivedSourceOrder,
} from '../../src/shared/character-identity'
import {
  latestNodesBefore,
  supersedesNode,
  type CharacterStateNode,
} from '../../src/shared/character-continuity'
import {
  CHARACTER_STATE_TEXT_FIELDS,
  characterRosterIdentityKey,
  type CharacterStateTextField,
} from '../../src/shared/character-roster'
import {
  parseFinalizedCharacterStateResponse,
  type FinalizedCharacterContext,
  type FinalizedCharacterReference,
  type FinalizedCharacterStateCandidate,
  type FinalizedCharacterStateCommitReceipt,
  type FinalizedCharacterStateResponse,
  type FinalizedRelationCandidate,
  type SaveFinalizedContinuityRequest,
} from '../../src/shared/finalized-continuity'
import type { ProjectEpoch } from '../../src/shared/source-ref'
import { hasCharacterIdentitySchema } from './character-repository'
import { refreshCharacterStateProjection } from './character-roster-repository'
import {
  CHARACTER_STATE_COLUMNS,
  appendDerivedCharacterStateNode,
  appendDerivedRelationNode,
  deleteDerivedContinuityForFinalization,
  readCharacterStateNodes,
  resolvePreChapterKeyItems,
  setCharacterStateColumnsAndMeta,
} from './character-continuity-repository'
import {
  deltaAllowsEmptyKeyItems,
  replayKeyItemsAfterChapter,
  resolveKeyItemsUpdateValue,
  stripMutableCharacterContext,
  toKeyItemsRecheckNotice,
} from './character-key-items-replay'
import {
  filterCurrentContinuityNodes,
  isDerivedGenerationCurrent,
  parseContinuityEpochGeneration,
  readGenerationTrustContext,
} from './derived-continuity-trust'
import {
  FINALIZED_CHARACTER_SNAPSHOT_KIND,
  assertContinuitySourceAndEvidence,
  buildFinalizedCharacterStateCandidate,
  candidateKeysInEitherDirection,
  canonicalizeAuthorRelations,
  currentCharacterStateCandidateRow,
  evaluateFinalizedLocalChapterProtection,
  hasLaterAuthoritativeDerivedOwner,
  isAuthoritativeSource,
  normalizeCharacterStateCandidates,
  oneStatementPerPair,
  parseCharacterStateCandidateStore,
  parseFacts,
  parseStoredCharacterStateProvenance,
  prepareValidatedContinuityWrite,
  queryAuthorRelationsForCharacters,
  readFinalizedNotesStatus,
  readFrozenCharacterSnapshot,
  readVerifiedFinalizedChapterSource,
  requireNotesRow,
  sha256,
  stateSnapshot,
  unorderedPairKey,
  type FinalizedCharacterSnapshot,
  type StoredCharacterFieldProvenance,
  type StoredCharacterStateProvenanceMap,
} from './finalized-character-state-helpers'

export function writeFrozenCharacterSnapshot(db: BetterSqlite3.Database, snapshot: FinalizedCharacterSnapshot): void {
  let factsCharacters: FinalizedCharacterReference[] | undefined
  if (snapshot.factsCharacters !== undefined) {
    const seen = new Set<string>()
    factsCharacters = []
    for (const item of snapshot.factsCharacters) {
      if (!item || typeof item.characterId !== 'string' || typeof item.displayNameSnapshot !== 'string') continue
      const characterId = item.characterId.trim()
      const displayNameSnapshot = item.displayNameSnapshot.trim()
      if (!characterId || !displayNameSnapshot || seen.has(characterId)) continue
      seen.add(characterId)
      factsCharacters.push({ characterId, displayNameSnapshot })
    }
  }
  const normalized: FinalizedCharacterSnapshot = {
    kind: FINALIZED_CHARACTER_SNAPSHOT_KIND,
    source: structuredClone(snapshot.source),
    identityRevision: snapshot.identityRevision,
    characters: structuredClone(snapshot.characters),
    ...(snapshot.preservedCharacterRefs?.length ? { preservedCharacterRefs: structuredClone(snapshot.preservedCharacterRefs) } : {}),
    ...(factsCharacters !== undefined ? { factsCharacters } : {}),
    ...(snapshot.factsLegacyUnbound === true ? { factsLegacyUnbound: true as const } : {}),
  }
  const raw = JSON.stringify(normalized)
  const proposalId = `fcs:${snapshot.source.finalizationId}`
  const updated = db.prepare('UPDATE character_identity_proposals SET source_hash=?,raw_value=? WHERE proposal_id=?')
    .run(sha256(raw), raw, proposalId)
  if (updated.changes === 0) {
    db.prepare('INSERT INTO character_identity_proposals(proposal_id,source_key,source_hash,raw_value,candidate_ids_json) VALUES(?,?,?,?,?)')
      .run(proposalId, FINALIZED_CHARACTER_SNAPSHOT_KIND, sha256(raw), raw, '[]')
  }
}

export function dedupeCharacterRefs(refs: readonly FinalizedCharacterReference[]): FinalizedCharacterReference[] {
  const byKey = new Map<string, FinalizedCharacterReference>()
  for (const ref of refs) {
    byKey.set(`${ref.characterId}\0${ref.displayNameSnapshot}`, {
      characterId: ref.characterId,
      displayNameSnapshot: ref.displayNameSnapshot,
    })
  }
  return [...byKey.values()].sort((left, right) =>
    left.characterId.localeCompare(right.characterId) || left.displayNameSnapshot.localeCompare(right.displayNameSnapshot),
  )
}

function fallbackFromRemainingNodes(
  db: BetterSqlite3.Database,
  projectId: string,
  nextRevision: number,
  defaultGeneration: number,
  fieldNodes: readonly CharacterStateNode[],
): {
  value: string
  provenance: StoredCharacterFieldProvenance
  snapshotProvenance: CharacterFieldSnapshot['provenance']
  sourceOrder?: DerivedSourceOrder
} {
  const candidates = fieldNodes.filter(node =>
    node.provenance.kind !== 'derived' || isAuthoritativeSource(db, node.provenance.source),
  )
  let winner: CharacterStateNode | undefined
  for (const node of candidates) {
    if (!winner || supersedesNode(node, winner)) winner = node
  }
  if (!winner) {
    return {
      value: '',
      provenance: { kind: 'legacy', revision: nextRevision },
      snapshotProvenance: { kind: 'legacy' },
    }
  }
  if (winner.provenance.kind === 'derived') {
    const source = structuredClone(winner.provenance.source)
    const draftVersion = (db.prepare('SELECT version FROM drafts WHERE id=?').pluck().get(source.draftId) as number | undefined) ?? 1
    const snapGeneration = currentCharacterStateCandidateRow(db, source.draftId)?.projectionGeneration
      ?? winner.provenance.projectionGeneration
      ?? defaultGeneration
    const sourceOrder: DerivedSourceOrder = {
      continuityEpoch: `${projectId}:${snapGeneration}`,
      chapterNumber: source.chapterNumber,
      authoritativeFinalizationRevision: draftVersion,
    }
    return {
      value: winner.value,
      provenance: { kind: 'derived', source, revision: nextRevision, sourceOrder },
      snapshotProvenance: { kind: 'derived', source: structuredClone(source) },
      sourceOrder: structuredClone(sourceOrder),
    }
  }
  if (winner.provenance.kind === 'author') {
    const chapter = Math.max(winner.effectiveChapter, winner.provenance.saveChapter ?? winner.effectiveChapter)
    return {
      value: winner.value,
      provenance: { kind: 'author', chapterNumber: chapter, revision: nextRevision },
      snapshotProvenance: { kind: 'author', chapterNumber: chapter },
    }
  }
  if (winner.provenance.kind === 'adopted') {
    const chapter = winner.provenance.source ? winner.provenance.source.chapterNumber : winner.effectiveChapter
    return {
      value: winner.value,
      provenance: { kind: 'author', chapterNumber: chapter, revision: nextRevision },
      snapshotProvenance: { kind: 'author', chapterNumber: chapter },
    }
  }
  if (winner.provenance.authorChapter !== undefined) {
    return {
      value: winner.value,
      provenance: { kind: 'author', chapterNumber: winner.provenance.authorChapter, revision: nextRevision },
      snapshotProvenance: { kind: 'author', chapterNumber: winner.provenance.authorChapter },
    }
  }
  return {
    value: winner.value,
    provenance: { kind: 'legacy', revision: nextRevision },
    snapshotProvenance: { kind: 'legacy' },
  }
}

function recomputeCharacterUpdatedAtChapter(
  db: BetterSqlite3.Database,
  characterId: string,
  values: Readonly<Record<CharacterStateTextField, string>>,
  provenance: StoredCharacterStateProvenanceMap,
): number | null {
  const afterNodes = filterCurrentContinuityNodes(db, readCharacterStateNodes(db, [characterId]))
  const chapters: number[] = []
  const fieldsWithAuthoredNodes = new Set<CharacterStateTextField>()
  for (const node of afterNodes) {
    if (node.provenance.kind === 'derived') {
      chapters.push(node.provenance.source.chapterNumber)
    } else if (node.provenance.kind === 'author') {
      chapters.push(node.effectiveChapter)
      fieldsWithAuthoredNodes.add(node.aspect)
    } else if (node.provenance.kind === 'adopted') {
      chapters.push(node.provenance.source ? node.provenance.source.chapterNumber : node.effectiveChapter)
      fieldsWithAuthoredNodes.add(node.aspect)
    } else if (node.provenance.authorChapter !== undefined) {
      chapters.push(node.provenance.authorChapter)
      fieldsWithAuthoredNodes.add(node.aspect)
    }
  }
  const trust = readGenerationTrustContext(db)
  for (const field of CHARACTER_STATE_TEXT_FIELDS) {
    const entry = provenance[field]
    if (!entry) continue
    if (entry.kind === 'author' && !fieldsWithAuthoredNodes.has(field) && Number.isSafeInteger(entry.chapterNumber)) {
      chapters.push(entry.chapterNumber)
    } else if (
      entry.kind === 'derived'
      && isAuthoritativeSource(db, entry.source)
      && isDerivedGenerationCurrent(entry.source, parseContinuityEpochGeneration(entry.sourceOrder?.continuityEpoch), trust)
    ) {
      chapters.push(entry.source.chapterNumber)
    }
  }
  if (chapters.length > 0) return Math.max(...chapters)
  return CHARACTER_STATE_TEXT_FIELDS.some(field => values[field] !== '') ? 0 : null
}

export function readActiveFinalizedCharacterContextFromDb(
  draftId: number,
  scope: ProjectEpoch,
  db: BetterSqlite3.Database,
): FinalizedCharacterContext {
  return db.transaction(() => {
    const { snapshot, latestVersion } = readVerifiedFinalizedChapterSource(db, draftId)
    const notesStatus = readFinalizedNotesStatus(db, draftId)
    if (notesStatus.kind === 'stale') throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
    const projectionGeneration = notesStatus.kind === 'current' ? notesStatus.row.projectionGeneration : snapshot.projectionGeneration
    readFrozenCharacterSnapshot(db, snapshot.source)
    if (!hasCharacterIdentitySchema(db)) {
      return {
        projectId: scope.projectId,
        epoch: scope.epoch,
        source: snapshot.source,
        content: snapshot.content,
        projectionGeneration,
        identityRevision: 0,
        identityStatus: 'legacy' as const,
        sourceOrder: {
          continuityEpoch: `${scope.projectId}:${projectionGeneration}`,
          chapterNumber: snapshot.source.chapterNumber,
          authoritativeFinalizationRevision: latestVersion,
        },
        characters: [],
        authorRelations: [],
      }
    }
    const identityRevision = db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
    const activeRows = db.prepare('SELECT * FROM characters WHERE retired=0 ORDER BY character_id').all() as Record<string, unknown>[]
    const characters = activeRows.map(row => {
      const characterId = row.character_id as string
      const aliases = (db.prepare('SELECT DISTINCT name FROM character_aliases WHERE character_id=? AND valid_from<=? AND (valid_through IS NULL OR valid_through>=?) ORDER BY name')
        .all(characterId, identityRevision, identityRevision) as { name: string }[]).map(alias => alias.name)
      const stateNodes = filterCurrentContinuityNodes(db, readCharacterStateNodes(db, [characterId]))
      const preChapterKeyItems = resolvePreChapterKeyItems(stateNodes, snapshot.source.chapterNumber)
      return {
        characterId,
        displayNameSnapshot: String(row.name ?? ''),
        aliases,
        fields: CHARACTER_STATE_TEXT_FIELDS.map(field => stateSnapshot(row, field, scope)),
        ...(preChapterKeyItems !== undefined ? { preChapterKeyItems } : {}),
      }
    })
    const known = new Set(characters.map(character => character.characterId))
    const authorRelations = queryAuthorRelationsForCharacters(db, known)
    return {
      projectId: scope.projectId,
      epoch: scope.epoch,
      source: snapshot.source,
      content: snapshot.content,
      projectionGeneration,
      identityRevision,
      identityStatus: 'bound' as const,
      sourceOrder: {
        continuityEpoch: `${scope.projectId}:${projectionGeneration}`,
        chapterNumber: snapshot.source.chapterNumber,
        authoritativeFinalizationRevision: latestVersion,
      },
      characters,
      authorRelations,
    }
  })()
}

export function refreshFinalizedContinuityInDb(
  input: SaveFinalizedContinuityRequest,
  db: BetterSqlite3.Database,
): void {
  const { chapterNotes, normalized, factsJson } = prepareValidatedContinuityWrite(input)
  db.transaction(() => {
    const snapshot = assertContinuitySourceAndEvidence(db, input, normalized)
    const notesStatus = readFinalizedNotesStatus(db, input.draftId)
    if (notesStatus.kind === 'stale') throw new Error('CONTINUITY_GENERATION_STALE')
    const expectedGeneration = notesStatus.kind === 'current' ? notesStatus.row.projectionGeneration : snapshot.projectionGeneration
    if (input.projectionGeneration !== expectedGeneration) throw new Error('CONTINUITY_GENERATION_STALE')

    if (hasCharacterIdentitySchema(db)) {
      const frozen = readFrozenCharacterSnapshot(db, snapshot.source)
      const activeCharacters = db.prepare('SELECT character_id AS characterId, name AS displayNameSnapshot FROM characters WHERE retired=0 ORDER BY character_id')
        .all() as FinalizedCharacterReference[]
      const matchesActiveUnique = (characterId: string, displayName: string) =>
        activeCharacters.some(character => character.characterId === characterId && character.displayNameSnapshot === displayName)
        && activeCharacters.filter(character => character.displayNameSnapshot === displayName).length === 1
      const matchesFrozenUnique = (characterId: string, displayName: string) =>
        frozen !== null
        && frozen.characters.some(character => character.characterId === characterId && character.displayNameSnapshot === displayName)
        && frozen.characters.filter(character => character.displayNameSnapshot === displayName).length === 1
      const matchesPreserved = (characterId: string, displayName: string) =>
        (frozen?.preservedCharacterRefs ?? []).some(ref => ref.characterId === characterId && ref.displayNameSnapshot === displayName)
      const validRef = (ref: FinalizedCharacterReference) =>
        matchesActiveUnique(ref.characterId, ref.displayNameSnapshot)
        || matchesFrozenUnique(ref.characterId, ref.displayNameSnapshot)
        || matchesPreserved(ref.characterId, ref.displayNameSnapshot)

      for (const fact of normalized) {
        if (fact.characterRefs?.some(ref => !validRef(ref))) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
        if (fact.entities.some(entity => {
          if (!activeCharacters.some(character => character.displayNameSnapshot === entity)) return false
          const refs = fact.characterRefs?.filter(ref => ref.displayNameSnapshot === entity) ?? []
          return refs.length !== 1 || !matchesActiveUnique(refs[0]!.characterId, entity)
        })) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
      }

      const factsCharacters = activeCharacters.map(({ characterId, displayNameSnapshot }) => ({
        characterId,
        displayNameSnapshot,
      }))
      if (frozen) {
        const nextPreserved = dedupeCharacterRefs(
          normalized.flatMap(fact => fact.characterRefs ?? []).filter(ref =>
            !matchesFrozenUnique(ref.characterId, ref.displayNameSnapshot),
          ),
        )
        writeFrozenCharacterSnapshot(db, {
          ...frozen,
          factsCharacters,
          factsLegacyUnbound: undefined,
          ...(nextPreserved.length ? { preservedCharacterRefs: nextPreserved } : { preservedCharacterRefs: undefined }),
        })
      } else {
        const identityRevision = db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
        const characters = activeCharacters.map(character => ({
          characterId: character.characterId,
          displayNameSnapshot: character.displayNameSnapshot,
          aliases: (db.prepare('SELECT DISTINCT name FROM character_aliases WHERE character_id=? AND valid_from<=? AND (valid_through IS NULL OR valid_through>=?) ORDER BY name')
            .all(character.characterId, identityRevision, identityRevision) as { name: string }[]).map(alias => alias.name),
        }))
        const nextPreserved = dedupeCharacterRefs(
          normalized.flatMap(fact => fact.characterRefs ?? []).filter(ref =>
            !matchesActiveUnique(ref.characterId, ref.displayNameSnapshot),
          ),
        )
        writeFrozenCharacterSnapshot(db, {
          kind: FINALIZED_CHARACTER_SNAPSHOT_KIND,
          source: snapshot.source,
          identityRevision,
          characters,
          ...(nextPreserved.length ? { preservedCharacterRefs: nextPreserved } : {}),
          factsCharacters,
        })
      }
    }

    if (notesStatus.kind === 'current') {
      db.prepare(`
        UPDATE summary_snapshots_all
        SET chapter_notes = ?, continuity_facts = ?, created_at = datetime('now')
        WHERE id = ?
      `).run(chapterNotes, factsJson, notesStatus.row.id)
    } else {
      db.prepare(`
        INSERT INTO summary_snapshots_all (
          draft_id, chapter_number, chapter_notes, continuity_facts,
          source_finalization_id, source_content_hash, projection_generation
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.draftId,
        input.chapterNumber,
        chapterNotes,
        factsJson,
        input.source.finalizationId,
        input.source.contentHash,
        input.projectionGeneration,
      )
    }
  })()
}

export interface RefreshedFinalizedCharacterStateCommitOptions {
  preserveUnmentionedCharacters?: boolean
}

export function commitRefreshedFinalizedCharacterStatesInDb(
  context: FinalizedCharacterContext,
  response: FinalizedCharacterStateResponse,
  db: BetterSqlite3.Database,
  originProjectId?: string,
  refreshToken: string = randomUUID(),
  options?: RefreshedFinalizedCharacterStateCommitOptions,
): FinalizedCharacterStateCommitReceipt {
  const preserveUnmentioned = options?.preserveUnmentionedCharacters === true
  return db.transaction(() => {
    const current = readActiveFinalizedCharacterContextFromDb(context.source.draftId, context, db)
    const refreshIdentity = (value: FinalizedCharacterContext) => ({
      source: value.source,
      content: value.content,
      projectionGeneration: value.projectionGeneration,
      identityRevision: value.identityRevision,
      identityStatus: value.identityStatus,
      sourceOrder: value.sourceOrder,
      characters: stripMutableCharacterContext(value.characters),
      authorRelations: canonicalizeAuthorRelations(value.authorRelations),
    })
    if (
      !isDeepStrictEqual(refreshIdentity(current), refreshIdentity(context))
      || context.characters.some(character => character.fields.some(field =>
        field.characterId !== character.characterId || field.projectId !== context.projectId || field.epoch !== context.epoch))
    ) {
      throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')
    }
    const verified = parseFinalizedCharacterStateResponse(
      JSON.stringify({
        updates: response.updates,
        relations: response.relations.map(({ sourceId, targetId, ...change }) => ({ ...change, source: sourceId, target: targetId })),
      }),
      context,
    )
    if (verified.unresolved.length) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
    const notesRow = requireNotesRow(db, context.source.draftId)
    if (notesRow.projectionGeneration !== context.projectionGeneration) throw new Error('CONTINUITY_GENERATION_STALE')

    let matchesNextUnique: ((characterId: string, displayName: string) => boolean) | undefined
    if (hasCharacterIdentitySchema(db) && current.identityStatus === 'bound') {
      const previousFrozen = readFrozenCharacterSnapshot(db, context.source)
      const nextCharacters = current.characters.map(character => ({
        characterId: character.characterId,
        displayNameSnapshot: character.displayNameSnapshot,
        aliases: [...character.aliases],
      }))
      const matchesCurrentUnique = (characterId: string, displayName: string) =>
        nextCharacters.some(character => character.characterId === characterId && character.displayNameSnapshot === displayName)
        && nextCharacters.filter(character => character.displayNameSnapshot === displayName).length === 1
      matchesNextUnique = matchesCurrentUnique
      const rawFacts = db.prepare('SELECT continuity_facts FROM summary_snapshots WHERE id=?').pluck().get(notesRow.id) as string | undefined
      const existingFacts = rawFacts ? parseFacts(rawFacts, context.source.chapterNumber) : []
      const existingRefs = existingFacts.flatMap(fact => fact.characterRefs ?? [])
      let nextPreserved: FinalizedCharacterReference[]
      if (previousFrozen) {
        const previouslyAllowed = new Set(
          [...previousFrozen.characters, ...(previousFrozen.preservedCharacterRefs ?? [])]
            .map(ref => `${ref.characterId}\0${ref.displayNameSnapshot}`),
        )
        nextPreserved = dedupeCharacterRefs(
          existingRefs.filter(ref =>
            previouslyAllowed.has(`${ref.characterId}\0${ref.displayNameSnapshot}`)
            && !matchesCurrentUnique(ref.characterId, ref.displayNameSnapshot),
          ),
        )
      } else {
        const knownCharacterIds = new Set(
          db.prepare('SELECT character_id FROM characters').pluck().all() as string[],
        )
        const idsByDisplayName = new Map<string, Set<string>>()
        for (const ref of existingRefs) {
          const set = idsByDisplayName.get(ref.displayNameSnapshot) ?? new Set<string>()
          set.add(ref.characterId)
          idsByDisplayName.set(ref.displayNameSnapshot, set)
        }
        nextPreserved = dedupeCharacterRefs(
          existingRefs.filter(ref =>
            knownCharacterIds.has(ref.characterId)
            && idsByDisplayName.get(ref.displayNameSnapshot)?.size === 1
            && !matchesCurrentUnique(ref.characterId, ref.displayNameSnapshot),
          ),
        )
      }
      const factsCharacters = previousFrozen
        ? (previousFrozen.factsCharacters ?? previousFrozen.characters.map(({ characterId, displayNameSnapshot }) => ({
          characterId,
          displayNameSnapshot,
        })))
        : undefined
      const factsLegacyUnbound = previousFrozen
        ? previousFrozen.factsLegacyUnbound
        : (existingFacts.some(fact =>
          fact.entities.some(entity => !fact.characterRefs?.some(ref => ref.displayNameSnapshot === entity)),
        ) ? true as const : undefined)
      writeFrozenCharacterSnapshot(db, {
        kind: FINALIZED_CHARACTER_SNAPSHOT_KIND,
        source: context.source,
        identityRevision: current.identityRevision,
        characters: nextCharacters,
        ...(nextPreserved.length ? { preservedCharacterRefs: nextPreserved } : {}),
        ...(factsCharacters !== undefined ? { factsCharacters } : {}),
        ...(factsLegacyUnbound ? { factsLegacyUnbound } : {}),
      })
    }

    const updatesByCharacter = new Map(verified.updates.map(update => [update.characterId, update]))
    const relationPairs = verified.relations.map(({ sourceId, targetId }) => ({ sourceId, targetId }))
    const touchedRelationPairs = new Set(relationPairs.map(pair => unorderedPairKey(pair.sourceId, pair.targetId)))
    const hadDerivedKeyItemsForFinalization = new Set(
      (db.prepare(`SELECT DISTINCT subject_id FROM character_continuity_events
        WHERE aspect='keyItems'
          AND json_extract(provenance_json,'$.kind')='derived'
          AND json_extract(provenance_json,'$.source.finalizationId')=?`).pluck().all(context.source.finalizationId) as string[]),
    )
    let stateProjectionDirty = deleteDerivedContinuityForFinalization(
      db,
      context.source.finalizationId,
      preserveUnmentioned
        ? { stateCharacterIds: [...updatesByCharacter.keys()], relationPairs }
        : undefined,
    )

    const chapterNumber = context.source.chapterNumber
    const trust = readGenerationTrustContext(db)
    const receipt: FinalizedCharacterStateCommitReceipt = { applied: 0, unchanged: 0, candidates: [] }
    const appliedCharacterIds = new Set<string>()
    const keyItemsRecheckNotices: NonNullable<FinalizedCharacterStateCommitReceipt['keyItemsRecheckNotices']> = []

    for (const currentCharacter of current.characters) {
      const captured = context.characters.find(item => item.characterId === currentCharacter.characterId)!
      const update = updatesByCharacter.get(currentCharacter.characterId)
      if (preserveUnmentioned && !update) continue
      const hasSelfOwnedColumn = currentCharacter.fields.some(field =>
        field.provenance.kind === 'derived' && field.provenance.source.finalizationId === context.source.finalizationId,
      )
      const hadKeyItemsNode = hadDerivedKeyItemsForFinalization.has(currentCharacter.characterId)
      if (!update && !hasSelfOwnedColumn && !hadKeyItemsNode) continue

      const row = db.prepare('SELECT * FROM characters WHERE character_id=? AND retired=0').get(currentCharacter.characterId) as Record<string, unknown> | undefined
      if (!row) throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')
      const nextValues = Object.fromEntries(
        CHARACTER_STATE_TEXT_FIELDS.map(field => [field, String(row[CHARACTER_STATE_COLUMNS[field]] ?? '')]),
      ) as Record<CharacterStateTextField, string>
      const nextProvenance: StoredCharacterStateProvenanceMap = parseStoredCharacterStateProvenance(String(row.cs_provenance || '{}'))
      const nodes = filterCurrentContinuityNodes(db, readCharacterStateNodes(db, [currentCharacter.characterId]))
      const chapterStart = latestNodesBefore(nodes, chapterNumber).states
      let columnsChanged = false
      let keyItemsTouched = hadKeyItemsNode

      for (const field of CHARACTER_STATE_TEXT_FIELDS) {
        const fieldNodes = nodes.filter(node => node.aspect === field)
        const base = captured.fields.find(item => item.field === field)
        const actual = currentCharacter.fields.find(item => item.field === field)!
        if (!base || base.valueHash !== sha256(base.value)) throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')

        const ownedBySelf = actual.provenance.kind === 'derived'
          && actual.provenance.source.finalizationId === context.source.finalizationId
        const ownerDraftAuthoritative = actual.provenance.kind === 'derived'
          && isAuthoritativeSource(db, actual.provenance.source)
        const ownerGenerationCurrent = actual.provenance.kind !== 'derived'
          || isDerivedGenerationCurrent(
            actual.provenance.source,
            parseContinuityEpochGeneration(actual.sourceOrder?.continuityEpoch),
            trust,
          )
        const ownerAuthoritative = ownerDraftAuthoritative && ownerGenerationCurrent
        const ownedByLaterAuthoritativeDerived = hasLaterAuthoritativeDerivedOwner(db, {
          actual,
          fieldNodes,
          chapterNumber,
          excludeFinalizationId: context.source.finalizationId,
          trust,
        })

        const keyItemsDelta = field === 'keyItems' ? update?.keyItemsDelta : undefined
        const hasDelta = Boolean(keyItemsDelta?.length)
        const hasUpdateValue = update !== undefined && (Object.hasOwn(update.currentState, field) || hasDelta)
        if (!hasUpdateValue) {
          if (ownedBySelf) {
            if (actual.revision !== base.revision || actual.valueHash !== base.valueHash || !isDeepStrictEqual(actual.provenance, base.provenance)) {
              throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
            }
            const fallback = fallbackFromRemainingNodes(
              db, context.projectId, actual.revision + 1, context.projectionGeneration, fieldNodes,
            )
            nextValues[field] = fallback.value
            nextProvenance[field] = fallback.provenance
            columnsChanged = true
            stateProjectionDirty = true
          }
          continue
        }

        const value = resolveKeyItemsUpdateValue({
          nodes,
          chapterNumber,
          actual,
          explicitValue: update!.currentState[field],
          keyItemsDelta,
        })
        const allowEmptyValue = deltaAllowsEmptyKeyItems(keyItemsDelta)
        const protection = evaluateFinalizedLocalChapterProtection({
          field,
          value,
          displayName: captured.displayNameSnapshot,
          chapterNumber,
          actual,
          nodes,
          chapterStart,
        })
        const historicalBelowLaterAuthor = field === 'keyItems'
          && !protection.locallyProtectedAtChapter
          && protection.hasStrictlyLaterAuthor
        const effectiveLocallyProtected = historicalBelowLaterAuthor ? false : protection.locallyProtected
        const blanksAuthorOrDeath = !value.trim() && (
          protection.guardedDeath
          || (!allowEmptyValue && (effectiveLocallyProtected || protection.authorBefore))
        )

        if (effectiveLocallyProtected || blanksAuthorOrDeath) {
          let candidateActual: CharacterFieldSnapshot = actual
          if (ownedBySelf) {
            if (actual.revision !== base.revision || actual.valueHash !== base.valueHash || !isDeepStrictEqual(actual.provenance, base.provenance)) {
              throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
            }
            const fallback = fallbackFromRemainingNodes(
              db, context.projectId, actual.revision + 1, context.projectionGeneration, fieldNodes,
            )
            nextValues[field] = fallback.value
            nextProvenance[field] = fallback.provenance
            columnsChanged = true
            stateProjectionDirty = true
            candidateActual = {
              ...actual,
              revision: actual.revision + 1,
              value: fallback.value,
              valueHash: sha256(fallback.value),
              provenance: fallback.snapshotProvenance,
              ...(fallback.sourceOrder ? { sourceOrder: fallback.sourceOrder } : { sourceOrder: undefined }),
            }
          }
          if (blanksAuthorOrDeath || ownedByLaterAuthoritativeDerived || (candidateActual.provenance.kind !== 'derived' && value === candidateActual.value)) {
            receipt.unchanged++
            continue
          }
          receipt.candidates.push(buildFinalizedCharacterStateCandidate({
            source: context.source,
            characterId: currentCharacter.characterId,
            displayName: captured.displayNameSnapshot,
            field,
            value,
            evidence: update!.evidence,
            actual: candidateActual,
            rawValue: update,
            reason: candidateActual.provenance.kind === 'legacy' || (protection.hasUnknownChapterLegacy && candidateActual.provenance.kind !== 'author')
              ? 'legacy-protected'
              : 'author-protected',
          }))
          continue
        }

        if (ownedByLaterAuthoritativeDerived || historicalBelowLaterAuthor) {
          const appended = appendDerivedCharacterStateNode(db, {
            characterId: currentCharacter.characterId,
            characterName: captured.displayNameSnapshot,
            field,
            value,
            source: context.source,
            quote: update!.evidence,
            projectionGeneration: context.projectionGeneration,
            ...(hasDelta ? { keyItemsDelta } : {}),
            refreshToken,
          })
          if (appended) {
            receipt.applied++
            appliedCharacterIds.add(currentCharacter.characterId)
            stateProjectionDirty = true
            if (field === 'keyItems') keyItemsTouched = true
          }
          continue
        }

        if (actual.revision !== base.revision || actual.valueHash !== base.valueHash || !isDeepStrictEqual(actual.provenance, base.provenance)) {
          throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
        }
        if (actual.provenance.kind === 'derived') {
          const prevOrder = actual.sourceOrder
          if (
            !prevOrder
            || prevOrder.chapterNumber !== actual.provenance.source.chapterNumber
            || !prevOrder.continuityEpoch
            || !Number.isSafeInteger(prevOrder.authoritativeFinalizationRevision)
            || prevOrder.authoritativeFinalizationRevision < 1
          ) {
            throw new Error('FINALIZED_CHARACTER_SOURCE_CONFLICT')
          }
          const validEpoch = canRefreshDerivedContinuityEpoch(
            context.projectId,
            prevOrder.continuityEpoch,
            current.sourceOrder.continuityEpoch,
            { originProjectId, ownerDraftAuthoritative: ownerAuthoritative },
          )
          if (
            !validEpoch
            || (ownerAuthoritative && prevOrder.chapterNumber === chapterNumber
              && prevOrder.authoritativeFinalizationRevision > current.sourceOrder.authoritativeFinalizationRevision)
          ) {
            throw new Error('FINALIZED_CHARACTER_SOURCE_CONFLICT')
          }
        }

        const nextRevision = actual.revision + 1
        appendDerivedCharacterStateNode(db, {
          characterId: currentCharacter.characterId,
          characterName: captured.displayNameSnapshot,
          field,
          value,
          source: context.source,
          quote: update!.evidence,
          projectionGeneration: context.projectionGeneration,
          ...(hasDelta ? { keyItemsDelta } : {}),
          refreshToken: `${refreshToken}:${nextRevision}`,
        })
        nextValues[field] = value
        nextProvenance[field] = {
          kind: 'derived',
          source: structuredClone(context.source),
          revision: nextRevision,
          sourceOrder: structuredClone(context.sourceOrder),
        }
        columnsChanged = true
        stateProjectionDirty = true
        if (field === 'keyItems') keyItemsTouched = true
        receipt.applied++
        appliedCharacterIds.add(currentCharacter.characterId)
      }

      if (columnsChanged) {
        const updatedAtChapter = recomputeCharacterUpdatedAtChapter(db, currentCharacter.characterId, nextValues, nextProvenance)
        setCharacterStateColumnsAndMeta(db, {
          characterId: currentCharacter.characterId,
          values: nextValues,
          provenance: nextProvenance,
          updatedAtChapter,
        })
      }

      if (keyItemsTouched) {
        const replayResult = replayKeyItemsAfterChapter(db, {
          characterId: currentCharacter.characterId,
          characterName: captured.displayNameSnapshot,
          afterChapter: chapterNumber,
          tokenPrefix: refreshToken,
        })
        if (replayResult.replayed) stateProjectionDirty = true
        const notice = toKeyItemsRecheckNotice(currentCharacter.characterId, captured.displayNameSnapshot, replayResult)
        if (notice) keyItemsRecheckNotices.push(notice)
      }
    }
    if (appliedCharacterIds.size > 0) receipt.appliedCharacterIds = [...appliedCharacterIds]
    if (keyItemsRecheckNotices.length) receipt.keyItemsRecheckNotices = keyItemsRecheckNotices

    const store = parseCharacterStateCandidateStore(notesRow.candidates)
    const decided = new Set(store.receipts.map(item => item.candidateKey))

    const normalizedStateCandidates = receipt.candidates.length
      ? normalizeCharacterStateCandidates(db, receipt.candidates, context.source)
      : []
    const filteredStateCandidates = normalizedStateCandidates.filter(candidate =>
      !candidate.candidateKey || !decided.has(candidate.candidateKey),
    )
    receipt.candidates = filteredStateCandidates

    const mergedStatePending = new Map<string, FinalizedCharacterStateCandidate>()
    for (const existing of store.pending) {
      const belongsToCurrentSource = existing.source?.finalizationId === context.source.finalizationId
      if (belongsToCurrentSource) {
        if (
          !preserveUnmentioned
          || (existing.characterId !== undefined && updatesByCharacter.has(existing.characterId))
          || (matchesNextUnique !== undefined && (!existing.characterId || !matchesNextUnique(existing.characterId, existing.characterName)))
        ) {
          continue
        }
      } else if (
        preserveUnmentioned
        && existing.source === undefined
        && matchesNextUnique !== undefined
        && (!existing.characterId || !matchesNextUnique(existing.characterId, existing.characterName))
      ) {
        continue
      }
      mergedStatePending.set(`${existing.characterId ?? `legacy:${characterRosterIdentityKey(existing.characterName)}`}\u0000${existing.field}`, existing)
    }
    for (const candidate of filteredStateCandidates) {
      mergedStatePending.set(`${candidate.characterId ?? `legacy:${characterRosterIdentityKey(candidate.characterName)}`}\u0000${candidate.field}`, candidate)
    }
    store.pending = [...mergedStatePending.values()]

    const nameOf = (id: string) => current.characters.find(character => character.characterId === id)!.displayNameSnapshot
    const previousRelationByKey = new Map(store.relationPending.map(item => [item.candidateKey, item]))
    const nextRelationPending: FinalizedRelationCandidate[] = store.relationPending.filter(item => {
      if (item.source?.finalizationId !== context.source.finalizationId) return true
      return preserveUnmentioned && !touchedRelationPairs.has(unorderedPairKey(item.sourceId, item.targetId))
    })
    const byPair = new Map(nextRelationPending.map(item => [unorderedPairKey(item.sourceId, item.targetId), item]))
    for (const { change, matchesAuthor, authorLinesAtExtraction } of oneStatementPerPair(verified.relations, current.authorRelations)) {
      const names = { sourceName: nameOf(change.sourceId), targetName: nameOf(change.targetId) }
      appendDerivedRelationNode(db, {
        ...change,
        ...names,
        source: context.source,
        quote: change.evidence,
        matchedAuthor: matchesAuthor,
        projectionGeneration: context.projectionGeneration,
      })
      stateProjectionDirty = true
      if (authorLinesAtExtraction?.length && !matchesAuthor) {
        const keys = candidateKeysInEitherDirection(context.source, { sourceId: change.sourceId, targetId: change.targetId, relation: change.relation })
        if (keys.some(key => decided.has(key))) continue
        const earlier = keys.map(key => previousRelationByKey.get(key)).find(Boolean)
        byPair.set(unorderedPairKey(change.sourceId, change.targetId), {
          candidateKey: keys[0]!,
          source: structuredClone(context.source),
          sourceId: change.sourceId,
          targetId: change.targetId,
          ...names,
          value: change.relation,
          evidence: change.evidence,
          authorLinesAtCreation: earlier?.authorLinesAtCreation ?? authorLinesAtExtraction,
        })
      }
    }
    store.relationPending = [...byPair.values()]
    db.prepare("UPDATE summary_snapshots_all SET character_state_candidates=?,created_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(store), notesRow.id)

    if (receipt.applied || stateProjectionDirty) refreshCharacterStateProjection(db)
    return receipt
  }).immediate()
}
