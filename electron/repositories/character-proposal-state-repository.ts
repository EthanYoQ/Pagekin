import { isDeepStrictEqual } from 'node:util'
import type BetterSqlite3 from 'better-sqlite3'
import { isDeathState } from '../../src/shared/character-death-state'
import type { CharacterProposalDecision, CharacterProposalItem } from '../../src/shared/character-proposal'
import { extractFinalizedProposalStateForApproval, extractImportProposalCurrentState } from '../../src/shared/character-proposal-state'
import { CHARACTER_STATE_TEXT_FIELDS, type CharacterStateTextField } from '../../src/shared/character-roster'
import { latestNodesBefore, type CharacterStateNode } from '../../src/shared/character-continuity'
import type { DerivedSourceOrder } from '../../src/shared/character-identity'
import { applyKeyItemsDelta, type CharacterKeyItemDelta } from '../../src/shared/character-key-items-merge'
import type { FinalizedCharacterContext, FinalizedCharacterEvidence, FinalizedCharacterStateCandidate, KeyItemsReplayNotice } from '../../src/shared/finalized-continuity'
import { currentCharacterProjection } from '../services/current-character-projection'
import {
  CHARACTER_STATE_COLUMNS,
  appendAdoptedCharacterStateNode,
  appendDerivedCharacterStateNode,
  readCharacterStateNodes,
  updateCharacterStateMeta,
  writeCharacterStateField,
} from './character-continuity-repository'
import {
  deltaAllowsEmptyKeyItems,
  replayKeyItemsAfterChapter,
  resolveKeyItemsUpdateValue,
  toKeyItemsRecheckNotice,
} from './character-key-items-replay'
import { filterCurrentContinuityNodes } from './derived-continuity-trust'
import {
  activeCharacterRow,
  buildFinalizedCharacterStateCandidate,
  evaluateFinalizedFieldPatch,
  evaluateFinalizedLocalChapterProtection,
  hasLaterAuthoritativeDerivedOwner,
  hasUniqueFrozenDisplayName,
  parseStoredCharacterStateProvenance,
  readFinalizedProposalNotesStatus,
  readFrozenCharacterSnapshot,
  sameSource,
  stateSnapshot,
} from './finalized-character-state-helpers'
import { SummaryRepository } from './summary-repository'

const IMPORT_BASELINE_CHAPTER = 0

interface CreatedSelection {
  selectionKey: string
  characterId: string
}

interface AdoptedProposalEntry {
  item: CharacterProposalItem
  action: 'create' | 'map'
  characterId: string
}

function resolveAdoptedProposalEntries(
  items: readonly CharacterProposalItem[],
  selections: readonly CharacterProposalDecision[],
  created: readonly CreatedSelection[],
): AdoptedProposalEntry[] {
  const selectionByKey = new Map(selections.map(selection => [selection.selectionKey, selection]))
  const createdByKey = new Map(created.map(entry => [entry.selectionKey, entry.characterId]))
  const resolved: AdoptedProposalEntry[] = []
  for (const item of items) {
    const selection = selectionByKey.get(item.selectionKey)
    if (!selection || selection.action === 'keep-unresolved') continue
    const characterId = selection.action === 'map'
      ? selection.characterId
      : createdByKey.get(selection.selectionKey)
    if (!characterId) continue
    resolved.push({ item, action: selection.action, characterId })
  }
  return resolved
}

export interface ApplyImportProposalStatesInput {
  projectId: string
  originProjectId?: string
  operationId: string
  items: readonly CharacterProposalItem[]
  selections: readonly CharacterProposalDecision[]
  created: readonly CreatedSelection[]
}

export function applyImportProposalCharacterStates(
  db: BetterSqlite3.Database,
  input: ApplyImportProposalStatesInput,
): { applied: number; skipped: number } {
  const { projectId, originProjectId, operationId, items, selections, created } = input
  const updatesByCharacter = new Map<string, {
    action: 'create' | 'map'
    fields: Partial<Record<CharacterStateTextField, string>>
  }>()

  for (const { item, action, characterId } of resolveAdoptedProposalEntries(items, selections, created)) {
    const extracted = extractImportProposalCurrentState(item.rawValue)
    if (!Object.keys(extracted).length) continue
    const existing = updatesByCharacter.get(characterId) ?? { action, fields: {} }
    for (const field of CHARACTER_STATE_TEXT_FIELDS) {
      if (!Object.hasOwn(extracted, field) || Object.hasOwn(existing.fields, field)) continue
      existing.fields[field] = extracted[field]!
    }
    updatesByCharacter.set(characterId, existing)
  }

  if (!updatesByCharacter.size) return { applied: 0, skipped: 0 }
  const hasMap = [...updatesByCharacter.values()].some(entry => entry.action === 'map')
  const projectedById = hasMap
    ? new Map(currentCharacterProjection(db, projectId, originProjectId).map(row => [String(row.character_id), row]))
    : null
  let applied = 0
  let skipped = 0

  for (const [characterId, { action, fields }] of updatesByCharacter) {
    const row = activeCharacterRow(db, characterId)
    if (!row) continue
    const provenance = parseStoredCharacterStateProvenance(String(row.cs_provenance || '{}'))
    const projectedRow = action === 'map' ? projectedById?.get(characterId) : undefined
    const projectedProvenance = projectedRow
      ? JSON.parse(String(projectedRow.cs_provenance || '{}')) as Record<string, { kind?: string }>
      : {}
    const nodes = action === 'map' ? readCharacterStateNodes(db, [characterId]) : []
    let changed = false

    for (const field of CHARACTER_STATE_TEXT_FIELDS) {
      if (!Object.hasOwn(fields, field)) continue
      if (action === 'map') {
        const column = CHARACTER_STATE_COLUMNS[field]
        const projectedValue = typeof projectedRow?.[column] === 'string' ? projectedRow[column] : ''
        const hasTrustedDerived = projectedProvenance[field]?.kind === 'derived'
        const rawEntry = provenance[field]
        const isLegacyRaw = (!rawEntry || rawEntry.kind === 'legacy') && String(row[column] ?? '').trim().length > 0
        const hasAuthorCleared = nodes.some(node => node.aspect === field
          && (node.provenance.kind === 'author' || node.provenance.kind === 'adopted')
          && node.effectiveChapter > 0)
        if (projectedValue.trim().length > 0 || hasTrustedDerived || isLegacyRaw || hasAuthorCleared) {
          skipped++
          continue
        }
      }
      const prevRevision = Number.isSafeInteger(provenance[field]?.revision) ? Number(provenance[field]!.revision) : 0
      if (!writeCharacterStateField(db, {
        characterId,
        characterName: String(row.name),
        field,
        value: fields[field]!,
        origin: { kind: 'adopted', operationId, effectiveChapter: IMPORT_BASELINE_CHAPTER },
      })) {
        skipped++
        continue
      }
      provenance[field] = { kind: 'author', chapterNumber: IMPORT_BASELINE_CHAPTER, revision: prevRevision + 1 }
      applied++
      changed = true
    }

    if (changed) updateCharacterStateMeta(db, characterId, provenance, IMPORT_BASELINE_CHAPTER)
  }

  return { applied, skipped }
}

export interface ApplyFinalizedProposalStatesInput {
  projectId: string
  originProjectId?: string
  operationId: string
  context: FinalizedCharacterContext
  proposalGeneration?: number
  items: readonly CharacterProposalItem[]
  selections: readonly CharacterProposalDecision[]
  created: readonly CreatedSelection[]
}

function isLatestChapterStateNodeMatching(
  nodes: readonly CharacterStateNode[],
  field: CharacterStateTextField,
  chapterNumber: number,
  finalizationId: string,
  value: string,
  keyItemsDelta: readonly CharacterKeyItemDelta[] | undefined,
): boolean {
  const latest = nodes
    .filter(node => node.aspect === field && node.effectiveChapter === chapterNumber)
    .sort((left, right) => left.seq - right.seq)
    .at(-1)
  if (!latest) return false
  const matchesFinalization =
    (latest.provenance.kind === 'derived' && latest.provenance.source.finalizationId === finalizationId)
    || (latest.provenance.kind === 'adopted' && latest.provenance.source?.finalizationId === finalizationId)
  if (!matchesFinalization || latest.value !== value) return false
  if (field !== 'keyItems') return true
  return isDeepStrictEqual(latest.keyItemsDelta ?? undefined, keyItemsDelta)
}

function canBackfillHistoricalTimelineNode(
  db: BetterSqlite3.Database,
  input: {
    field: CharacterStateTextField
    value: string
    characterName: string
    chapterNumber: number
    actual: ReturnType<typeof stateSnapshot>
    nodes: readonly CharacterStateNode[]
    chapterStart: readonly CharacterStateNode[]
    allowEmptyValue?: boolean
  },
): boolean {
  const { field, value, characterName, chapterNumber, actual, nodes, chapterStart, allowEmptyValue = false } = input
  if (!value.trim() && !allowEmptyValue) return false
  const protection = evaluateFinalizedLocalChapterProtection({
    field,
    value,
    displayName: characterName,
    chapterNumber,
    actual,
    nodes,
    chapterStart,
  })
  if (
    protection.hasSameChapterAuthor
    || protection.inAuthorSaveWindow
    || protection.hasUnknownChapterLegacy
    || (protection.guardedDeath && !isDeathState(value, characterName))
  ) {
    return false
  }
  if (protection.hasStrictlyLaterAuthor) return true
  return hasLaterAuthoritativeDerivedOwner(db, {
    actual,
    fieldNodes: nodes.filter(node => node.aspect === field),
    chapterNumber,
  })
}

export function applyFinalizedProposalCharacterStates(
  db: BetterSqlite3.Database,
  input: ApplyFinalizedProposalStatesInput,
): { applied: number; skipped: number; keyItemsRecheckNotices?: KeyItemsReplayNotice[] } {
  if (!db.inTransaction) throw new Error('FINALIZED_CHARACTER_TRANSACTION_REQUIRED')
  const { projectId, originProjectId, operationId, context, proposalGeneration, items, selections, created } = input
  const { source, sourceOrder, projectionGeneration, epoch, content } = context
  const notesStatus = readFinalizedProposalNotesStatus(db, source.draftId, proposalGeneration)
  if (notesStatus.kind === 'stale') throw new Error('CHARACTER_PROPOSAL_SOURCE_CHANGED')

  const patchesByCharacter = new Map<string, Partial<Record<CharacterStateTextField, {
    value?: string
    keyItemsDelta?: CharacterKeyItemDelta[]
    allowEmptyValue?: boolean
    evidence: FinalizedCharacterEvidence
  }>>>()
  const keyItemsAccByCharacter = new Map<string, {
    explicitKeyItems?: string
    accumulatedDeltas: CharacterKeyItemDelta[]
    keyItemsEvidence?: FinalizedCharacterEvidence
  }>()

  for (const { item, characterId } of resolveAdoptedProposalEntries(items, selections, created)) {
    const extracted = extractFinalizedProposalStateForApproval(item.rawValue, content)
    if (!extracted) continue
    const patch = patchesByCharacter.get(characterId) ?? {}
    for (const field of CHARACTER_STATE_TEXT_FIELDS) {
      if (field === 'keyItems' || !Object.hasOwn(extracted.currentState, field)) continue
      patch[field] = { value: extracted.currentState[field]!, evidence: extracted.evidence }
    }
    const hasExplicitKeyItems = Object.hasOwn(extracted.currentState, 'keyItems')
    const hasIncomingKeyItemsDelta = Boolean(extracted.keyItemsDelta?.length)
    if (hasIncomingKeyItemsDelta || hasExplicitKeyItems) {
      const acc = keyItemsAccByCharacter.get(characterId) ?? { accumulatedDeltas: [] }
      if (hasIncomingKeyItemsDelta) {
        acc.accumulatedDeltas.push(...extracted.keyItemsDelta!)
      } else if (hasExplicitKeyItems) {
        acc.explicitKeyItems = extracted.currentState.keyItems!
      }
      acc.keyItemsEvidence = extracted.evidence
      keyItemsAccByCharacter.set(characterId, acc)
    }
    if (Object.keys(patch).length || keyItemsAccByCharacter.has(characterId)) {
      patchesByCharacter.set(characterId, patch)
    }
  }

  for (const [characterId, { explicitKeyItems, accumulatedDeltas, keyItemsEvidence }] of keyItemsAccByCharacter) {
    const patch = patchesByCharacter.get(characterId) ?? {}
    if (explicitKeyItems !== undefined) {
      patch.keyItems = {
        value: accumulatedDeltas.length
          ? applyKeyItemsDelta(explicitKeyItems, accumulatedDeltas)
          : explicitKeyItems,
        allowEmptyValue: deltaAllowsEmptyKeyItems(accumulatedDeltas),
        evidence: keyItemsEvidence!,
      }
    } else if (accumulatedDeltas.length > 0) {
      patch.keyItems = {
        keyItemsDelta: accumulatedDeltas,
        allowEmptyValue: deltaAllowsEmptyKeyItems(accumulatedDeltas),
        evidence: keyItemsEvidence!,
      }
    }
    patchesByCharacter.set(characterId, patch)
  }

  if (!patchesByCharacter.size) return { applied: 0, skipped: 0 }

  const notesRow = notesStatus.kind === 'current' ? notesStatus.row : undefined
  const effectiveSourceOrder: DerivedSourceOrder = notesRow
    ? { ...sourceOrder, continuityEpoch: `${projectId}:${notesRow.projectionGeneration}` }
    : sourceOrder
  const frozen = notesRow ? readFrozenCharacterSnapshot(db, source) : null
  const candidates: FinalizedCharacterStateCandidate[] = []
  const keyItemsRecheckNotices: KeyItemsReplayNotice[] = []
  let applied = 0
  let skipped = 0

  for (const [characterId, fields] of patchesByCharacter) {
    const characterRow = activeCharacterRow(db, characterId)
    if (!characterRow) continue
    const characterName = String(characterRow.name)
    const provenance = parseStoredCharacterStateProvenance(String(characterRow.cs_provenance || '{}'))
    const nodes = filterCurrentContinuityNodes(db, readCharacterStateNodes(db, [characterId]))
    const chapterStart = latestNodesBefore(nodes, source.chapterNumber).states
    const uniqueFrozenCharacter = notesRow && frozen ? hasUniqueFrozenDisplayName(frozen, characterId) : null
    let changed = false
    let keyItemsTouched = false

    for (const field of CHARACTER_STATE_TEXT_FIELDS) {
      if (!Object.hasOwn(fields, field)) continue
      const entry = fields[field]!
      const incomingKeyItemsDelta = field === 'keyItems' ? entry.keyItemsDelta : undefined
      const hasIncomingDelta = Boolean(incomingKeyItemsDelta?.length)
      const actual = stateSnapshot(characterRow, field, { projectId, epoch })
      const sameFinalizationKeyItemsNode = field === 'keyItems'
        ? nodes
          .filter(node =>
            node.aspect === 'keyItems'
            && node.effectiveChapter === source.chapterNumber
            && (
              (node.provenance.kind === 'derived' && node.provenance.source.finalizationId === source.finalizationId)
              || (node.provenance.kind === 'adopted' && node.provenance.source?.finalizationId === source.finalizationId)
            ),
          )
          .sort((left, right) => left.seq - right.seq)
          .at(-1)
        : undefined
      let keyItemsDelta: CharacterKeyItemDelta[] | undefined
      let resolvedValue: string
      if (field === 'keyItems' && hasIncomingDelta) {
        if (sameFinalizationKeyItemsNode) {
          if (sameFinalizationKeyItemsNode.keyItemsDelta?.length) {
            keyItemsDelta = [...sameFinalizationKeyItemsNode.keyItemsDelta, ...incomingKeyItemsDelta!]
            resolvedValue = resolveKeyItemsUpdateValue({
              nodes,
              chapterNumber: source.chapterNumber,
              actual,
              explicitValue: undefined,
              keyItemsDelta,
            })
          } else {
            keyItemsDelta = undefined
            resolvedValue = applyKeyItemsDelta(sameFinalizationKeyItemsNode.value, incomingKeyItemsDelta!)
          }
        } else if (actual.provenance.kind === 'derived' && sameSource(actual.provenance.source, source)) {
          keyItemsDelta = undefined
          resolvedValue = applyKeyItemsDelta(actual.value, incomingKeyItemsDelta!)
        } else {
          keyItemsDelta = incomingKeyItemsDelta
          resolvedValue = resolveKeyItemsUpdateValue({
            nodes,
            chapterNumber: source.chapterNumber,
            actual,
            explicitValue: entry.value,
            keyItemsDelta,
          })
        }
      } else {
        keyItemsDelta = undefined
        const priorChapterDelta = field === 'keyItems' ? sameFinalizationKeyItemsNode?.keyItemsDelta : undefined
        const baseExplicit = resolveKeyItemsUpdateValue({
          nodes,
          chapterNumber: source.chapterNumber,
          actual,
          explicitValue: entry.value,
        })
        resolvedValue = priorChapterDelta?.length
          ? applyKeyItemsDelta(baseExplicit, priorChapterDelta)
          : baseExplicit
      }
      const hasDelta = Boolean(keyItemsDelta?.length)
      const allowEmptyValue = Boolean(entry.allowEmptyValue) || deltaAllowsEmptyKeyItems(
        keyItemsDelta ?? incomingKeyItemsDelta ?? (field === 'keyItems' ? sameFinalizationKeyItemsNode?.keyItemsDelta : undefined),
      )
      const outcome = evaluateFinalizedFieldPatch(db, {
        displayName: characterName,
        value: resolvedValue,
        actual,
        base: actual,
        source,
        sourceOrder: effectiveSourceOrder,
        originProjectId,
        nodes,
        chapterStart,
        allowEmptyValue,
      })
      if (outcome.kind === 'field-conflict') throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
      if (outcome.kind === 'source-conflict') { skipped++; continue }
      if (outcome.kind === 'unchanged' || outcome.kind === 'later-source-owns' || outcome.kind === 'candidate') {
        const shouldBackfill = canBackfillHistoricalTimelineNode(db, {
          field,
          value: resolvedValue,
          characterName,
          chapterNumber: source.chapterNumber,
          actual,
          nodes,
          chapterStart,
          allowEmptyValue,
        })
        if (shouldBackfill) {
          const expectedKeyItemsDelta = notesRow && hasDelta ? keyItemsDelta : undefined
          if (!isLatestChapterStateNodeMatching(nodes, field, source.chapterNumber, source.finalizationId, resolvedValue, expectedKeyItemsDelta)) {
            if (notesRow) {
              appendDerivedCharacterStateNode(db, {
                characterId,
                characterName,
                field,
                value: resolvedValue,
                source,
                quote: entry.evidence,
                projectionGeneration: notesRow.projectionGeneration,
                ...(hasDelta ? { keyItemsDelta } : {}),
                refreshToken: `proposal:${operationId}`,
              })
            } else {
              appendAdoptedCharacterStateNode(db, {
                characterId,
                characterName,
                field,
                value: resolvedValue,
                operationId,
                source,
                quote: entry.evidence,
              })
            }
            applied++
            if (field === 'keyItems') keyItemsTouched = true
          } else {
            skipped++
          }
          continue
        }
        const needsKeyItemsDeltaPersist =
          outcome.kind === 'unchanged'
          && field === 'keyItems'
          && Boolean(notesRow)
          && actual.provenance.kind === 'derived'
          && sameSource(actual.provenance.source, source)
          && !isDeepStrictEqual(
            sameFinalizationKeyItemsNode?.keyItemsDelta ?? undefined,
            hasDelta ? keyItemsDelta : undefined,
          )
        if (!needsKeyItemsDeltaPersist) {
          if (outcome.kind === 'candidate' && uniqueFrozenCharacter) {
            candidates.push(buildFinalizedCharacterStateCandidate({
              source,
              characterId,
              displayName: uniqueFrozenCharacter.displayNameSnapshot,
              field,
              value: resolvedValue,
              evidence: entry.evidence,
              actual,
              rawValue: {
                characterId,
                currentState: { [field]: resolvedValue },
                ...(hasDelta ? { keyItemsDelta } : {}),
                evidence: entry.evidence,
              },
              reason: outcome.reason,
            }))
          }
          skipped++
          continue
        }
      }
      if (notesRow) {
        writeCharacterStateField(db, {
          characterId,
          characterName,
          field,
          value: resolvedValue,
          origin: {
            kind: 'derived',
            source,
            quote: entry.evidence,
            fieldRevision: actual.revision + 1,
            projectionGeneration: notesRow.projectionGeneration,
            ...(hasDelta ? { keyItemsDelta } : {}),
          },
        })
        provenance[field] = {
          kind: 'derived',
          source: structuredClone(source),
          revision: actual.revision + 1,
          sourceOrder: structuredClone(effectiveSourceOrder),
        }
      } else {
        writeCharacterStateField(db, {
          characterId,
          characterName,
          field,
          value: resolvedValue,
          origin: { kind: 'adopted', operationId, source, quote: entry.evidence, preserveChapter: true },
        })
        provenance[field] = {
          kind: 'author',
          chapterNumber: source.chapterNumber,
          revision: actual.revision + 1,
        }
      }
      applied++
      changed = true
      if (field === 'keyItems') keyItemsTouched = true
    }

    if (changed) updateCharacterStateMeta(db, characterId, provenance, source.chapterNumber)
    if (keyItemsTouched) {
      const replayResult = replayKeyItemsAfterChapter(db, {
        characterId,
        characterName,
        afterChapter: source.chapterNumber,
        tokenPrefix: `proposal:${operationId}`,
      })
      const notice = toKeyItemsRecheckNotice(characterId, characterName, replayResult)
      if (notice) keyItemsRecheckNotices.push(notice)
    }
  }

  if (candidates.length) {
    SummaryRepository.saveFinalizedCharacterStateCandidates({
      draftId: source.draftId,
      chapterNumber: source.chapterNumber,
      projectionGeneration,
      source,
      candidates,
    }, db)
  }
  return {
    applied,
    skipped,
    ...(keyItemsRecheckNotices.length ? { keyItemsRecheckNotices } : {}),
  }
}

export interface FinalizedProposalChapterReplayEntry {
  context: FinalizedCharacterContext
  proposalGeneration?: number
  items: readonly CharacterProposalItem[]
  selections: readonly CharacterProposalDecision[]
  created: readonly CreatedSelection[]
}

export interface ApplyFinalizedProposalStatesAcrossChaptersInput {
  projectId: string
  originProjectId?: string
  operationId: string
  chapters: readonly FinalizedProposalChapterReplayEntry[]
}

export function applyFinalizedProposalCharacterStatesAcrossChapters(
  db: BetterSqlite3.Database,
  input: ApplyFinalizedProposalStatesAcrossChaptersInput,
): { applied: number; skipped: number; keyItemsRecheckNotices?: KeyItemsReplayNotice[] } {
  if (!db.inTransaction) throw new Error('FINALIZED_CHARACTER_TRANSACTION_REQUIRED')
  const sorted = [...input.chapters].sort((a, b) =>
    a.context.source.chapterNumber - b.context.source.chapterNumber
    || a.context.source.finalizationId.localeCompare(b.context.source.finalizationId, 'en-US'),
  )
  let applied = 0
  let skipped = 0
  const keyItemsRecheckNotices: KeyItemsReplayNotice[] = []
  for (const entry of sorted) {
    const receipt = applyFinalizedProposalCharacterStates(db, {
      projectId: input.projectId,
      originProjectId: input.originProjectId,
      operationId: input.operationId,
      context: entry.context,
      proposalGeneration: entry.proposalGeneration,
      items: entry.items,
      selections: entry.selections,
      created: entry.created,
    })
    applied += receipt.applied
    skipped += receipt.skipped
    if (receipt.keyItemsRecheckNotices?.length) {
      keyItemsRecheckNotices.push(...receipt.keyItemsRecheckNotices)
    }
  }
  return {
    applied,
    skipped,
    ...(keyItemsRecheckNotices.length ? { keyItemsRecheckNotices } : {}),
  }
}
