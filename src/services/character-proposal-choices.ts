import type { ApproveCharacterProposalRequest, CharacterProposalBatch } from '../shared/character-proposal'
import { adoptableRelationships, defaultCharacterProposalSelections, proposalRelations, sameRelationship } from '../shared/character-proposal-preview'
import { materialApprovalView, materialCharacterGroups, type MaterialCharacterGroup } from '../shared/material-character-groups'
import type { MaterialGroupDecision } from '../shared/character-proposal'

interface MaterialGroupDraft {
  selections: ApproveCharacterProposalRequest['selections']
  edits: NonNullable<ApproveCharacterProposalRequest['edits']>
}

export interface CharacterProposalChoices {
  proposalBatchId: string
  revision: number
  identities: { characterId: string; name: string; role?: string }[]
  selections: ApproveCharacterProposalRequest['selections']
  relationships: NonNullable<ApproveCharacterProposalRequest['relationships']>
  edits?: NonNullable<ApproveCharacterProposalRequest['edits']>
  materialGroups?: MaterialGroupDecision[]
  excludedRelationshipKeys?: string[]
  groupDrafts?: Record<string, MaterialGroupDraft>
}
export function adoptedRelationships(batch: CharacterProposalBatch, choices: CharacterProposalChoices) {
  const view = materialApprovalView(batch, choices.materialGroups)
  const allowed = proposalRelations(view, choices.identities, choices.selections).flatMap(relation => relation.adoptable && relation.edge ? [relation.edge] : [])
  return adoptableRelationships(choices.selections, choices.relationships.filter(relation => allowed.some(edge => sameRelationship(edge, relation))))
}
export function createCharacterProposalChoices(batch: CharacterProposalBatch, identities: CharacterProposalChoices['identities']): CharacterProposalChoices {
  const groups = materialCharacterGroups(batch)
  const materialGroups = groups.filter(group => group.identical && !group.hasMatch)
    .map(group => ({ selectionKey: group.selectionKey, mode: 'merge' as const }))
  const view = materialApprovalView(batch, materialGroups, groups)
  const selections = defaultCharacterProposalSelections(view)
  const choices = { proposalBatchId: batch.proposalBatchId, revision: batch.revision, identities, selections,
    ...(groups.length ? { materialGroups } : {}),
    relationships: proposalRelations(view, identities, selections).flatMap(relation => relation.edge ? [relation.edge] : []) }
  return { ...choices, relationships: adoptedRelationships(batch, choices) }
}

type Relation = ReturnType<typeof proposalRelations>[number]
type AdoptedRelationship = NonNullable<ApproveCharacterProposalRequest['relationships']>[number]
type MaterialGroupUpdate = { group: MaterialCharacterGroup; mode: MaterialGroupDecision['mode'] }

function relationshipKey(edge: AdoptedRelationship): string {
  return JSON.stringify([edge.sourceSelectionKey, edge.targetSelectionKey ?? null, edge.targetCharacterId ?? null, edge.relation])
}

function originalRelationKeys(
  groupByKey: ReadonlyMap<string, MaterialCharacterGroup>,
  mergedGroupKeys: ReadonlySet<string>,
  { sourceSelectionKey, targetName, relation }: Relation,
): string[] {
  const trimmedTarget = targetName?.trim()
  const key = (source: string) => JSON.stringify([source, trimmedTarget, relation])
  const group = groupByKey.get(sourceSelectionKey)
  if (!group || !mergedGroupKeys.has(sourceSelectionKey)) return [key(sourceSelectionKey)]
  return group.items.filter(item => item.relationships.some(edge => edge.targetName?.trim() === trimmedTarget && edge.relation === relation))
    .map(item => key(item.selectionKey))
}

export function chooseRelationship(batch: CharacterProposalBatch, choices: CharacterProposalChoices, relation: Relation, checked: boolean): CharacterProposalChoices {
  const edge = relation.edge
  if (!edge) return choices
  const relationships = checked ? adoptedRelationships(batch, { ...choices, relationships: [...choices.relationships, edge] })
    : choices.relationships.filter(value => !sameRelationship(value, edge))
  if (!choices.materialGroups) return { ...choices, relationships }
  const excluded = new Set(choices.excludedRelationshipKeys)
  const groupByKey = new Map(materialCharacterGroups(batch).map(group => [group.selectionKey, group]))
  const mergedGroupKeys = new Set(choices.materialGroups.filter(item => item.mode === 'merge').map(item => item.selectionKey))
  for (const key of originalRelationKeys(groupByKey, mergedGroupKeys, relation)) {
    if (checked) excluded.delete(key)
    else excluded.add(key)
  }
  return { ...choices, relationships, excludedRelationshipKeys: [...excluded] }
}

export interface MaterialGroupBatchSummary {
  total: number
  decidedCount: number
  pendingCount: number
  pendingWithMatchCount: number
  pendingWithConfirmedMatchCount: number
  pendingWithPossibleMatchCount: number
  pendingWithDiffCount: number
}

export function pendingMaterialGroups(
  batch: CharacterProposalBatch,
  choices: Pick<CharacterProposalChoices, 'materialGroups'>,
  groups = materialCharacterGroups(batch),
): MaterialCharacterGroup[] {
  const decided = new Set(choices.materialGroups?.map(item => item.selectionKey))
  return groups.filter(group => !decided.has(group.selectionKey))
}

export function summarizeMaterialGroups(
  groups: readonly MaterialCharacterGroup[],
  decisions: readonly MaterialGroupDecision[] | undefined,
): MaterialGroupBatchSummary {
  const decided = new Set(decisions?.map(item => item.selectionKey))
  let pendingCount = 0
  let pendingWithMatchCount = 0
  let pendingWithConfirmedMatchCount = 0
  let pendingWithPossibleMatchCount = 0
  let pendingWithDiffCount = 0
  for (const group of groups) {
    if (decided.has(group.selectionKey)) continue
    pendingCount += 1
    if (group.hasMatch) {
      pendingWithMatchCount += 1
      if (group.items.some(item => item.resolution.status === 'resolved')) pendingWithConfirmedMatchCount += 1
      else pendingWithPossibleMatchCount += 1
    }
    if (!group.identical) pendingWithDiffCount += 1
  }
  return {
    total: groups.length,
    decidedCount: groups.length - pendingCount,
    pendingCount,
    pendingWithMatchCount,
    pendingWithConfirmedMatchCount,
    pendingWithPossibleMatchCount,
    pendingWithDiffCount,
  }
}

function indexByGroup<T extends { selectionKey: string }>(
  items: readonly T[],
  memberToGroupKey: ReadonlyMap<string, string>,
  allowedGroupKeys: ReadonlySet<string>,
): Map<string, T[]> {
  const byGroup = new Map<string, T[]>()
  for (const item of items) {
    const groupKey = memberToGroupKey.get(item.selectionKey)
    if (!groupKey || !allowedGroupKeys.has(groupKey)) continue
    const list = byGroup.get(groupKey)
    if (list) list.push(item)
    else byGroup.set(groupKey, [item])
  }
  return byGroup
}

function applyMaterialGroupDecisions(
  batch: CharacterProposalBatch,
  choices: CharacterProposalChoices,
  updates: readonly MaterialGroupUpdate[],
  precomputedGroups?: MaterialCharacterGroup[],
): CharacterProposalChoices {
  const previousModeByKey = new Map(choices.materialGroups?.map(item => [item.selectionKey, item.mode]))
  const effectiveUpdates: { group: MaterialCharacterGroup; mode: MaterialGroupDecision['mode']; previousMode: MaterialGroupDecision['mode'] | undefined }[] = []
  const updatedGroupKeys = new Set<string>()
  for (const { group, mode } of updates) {
    if (updatedGroupKeys.has(group.selectionKey)) continue
    const previousMode = previousModeByKey.get(group.selectionKey)
    if (previousMode === mode) continue
    updatedGroupKeys.add(group.selectionKey)
    effectiveUpdates.push({ group, mode, previousMode })
  }
  if (!effectiveUpdates.length) return choices

  const memberToGroupKey = new Map<string, string>()
  const draftableGroupKeys = new Set<string>()
  for (const { group, previousMode } of effectiveUpdates) {
    if (previousMode) draftableGroupKeys.add(group.selectionKey)
    for (const item of group.items) memberToGroupKey.set(item.selectionKey, group.selectionKey)
  }

  let groupDrafts = choices.groupDrafts
  if (draftableGroupKeys.size > 0) {
    const selectionsByGroup = indexByGroup(choices.selections, memberToGroupKey, draftableGroupKeys)
    const editsByGroup = indexByGroup(choices.edits ?? [], memberToGroupKey, draftableGroupKeys)
    const nextDrafts: Record<string, MaterialGroupDraft> = { ...choices.groupDrafts }
    for (const { group, previousMode } of effectiveUpdates) {
      if (!previousMode) continue
      nextDrafts[`${group.selectionKey}:${previousMode}`] = {
        selections: selectionsByGroup.get(group.selectionKey) ?? [],
        edits: editsByGroup.get(group.selectionKey) ?? [],
      }
    }
    groupDrafts = nextDrafts
  }

  const validIds = new Set(choices.identities.map(item => item.characterId))
  const materialGroups: MaterialGroupDecision[] = [
    ...(choices.materialGroups ?? []).filter(item => !updatedGroupKeys.has(item.selectionKey)),
    ...effectiveUpdates.map(({ group, mode }) => ({ selectionKey: group.selectionKey, mode })),
  ]
  const groups = precomputedGroups ?? materialCharacterGroups(batch)
  const view = materialApprovalView(batch, materialGroups, groups)
  const excluded = new Set(choices.excludedRelationshipKeys)
  const defaults = new Map(defaultCharacterProposalSelections(view).map(item => [item.selectionKey, item]))

  const groupSelectionsByKey = new Map<string, ApproveCharacterProposalRequest['selections']>()
  for (const { group, mode } of effectiveUpdates) {
    const saved = groupDrafts?.[`${group.selectionKey}:${mode}`]
    const restoredGroup = (saved?.selections ?? []).flatMap(selection => {
      const fallback = defaults.get(selection.selectionKey)
      if (!fallback) return []
      return [selection.action !== 'map' || validIds.has(selection.characterId) ? selection : fallback]
    })
    const restoredKeys = new Set(restoredGroup.map(item => item.selectionKey))
    const defaultGroupSelections = group.items.flatMap(item => {
      if (restoredKeys.has(item.selectionKey)) return []
      const fallback = defaults.get(item.selectionKey)
      return fallback ? [fallback] : []
    })
    groupSelectionsByKey.set(group.selectionKey, [...restoredGroup, ...defaultGroupSelections])
  }

  const insertedGroups = new Set<string>()
  const selections: ApproveCharacterProposalRequest['selections'] = []
  for (const item of choices.selections) {
    const groupKey = memberToGroupKey.get(item.selectionKey)
    if (!groupKey) {
      if (defaults.has(item.selectionKey)) selections.push(item)
      continue
    }
    if (insertedGroups.has(groupKey)) continue
    insertedGroups.add(groupKey)
    selections.push(...(groupSelectionsByKey.get(groupKey) ?? []))
  }
  for (const { group } of effectiveUpdates) {
    if (insertedGroups.has(group.selectionKey)) continue
    insertedGroups.add(group.selectionKey)
    selections.push(...(groupSelectionsByKey.get(group.selectionKey) ?? []))
  }
  const presentSelectionKeys = new Set(selections.map(item => item.selectionKey))
  for (const item of defaults.values()) {
    if (!memberToGroupKey.has(item.selectionKey) && !presentSelectionKeys.has(item.selectionKey)) {
      selections.push(item)
      presentSelectionKeys.add(item.selectionKey)
    }
  }

  const activeSelectionKeys = new Set(
    selections.filter(item => item.action !== 'keep-unresolved').map(item => item.selectionKey),
  )
  const restoredEdits = effectiveUpdates.flatMap(({ group, mode }) =>
    (groupDrafts?.[`${group.selectionKey}:${mode}`]?.edits ?? []).filter(
      edit => memberToGroupKey.get(edit.selectionKey) === group.selectionKey && activeSelectionKeys.has(edit.selectionKey),
    ),
  )
  const edits = [
    ...(choices.edits ?? []).filter(edit => !memberToGroupKey.has(edit.selectionKey)),
    ...restoredEdits,
  ]

  const groupByKey = new Map(groups.map(group => [group.selectionKey, group]))
  const mergedGroupKeys = new Set(materialGroups.filter(item => item.mode === 'merge').map(item => item.selectionKey))
  const existingRelationKeys = new Set(choices.relationships.map(relationshipKey))
  const relationships = proposalRelations(view, choices.identities, selections).flatMap(relation => {
    const { edge, adoptable } = relation
    if (!edge || !adoptable) return []
    if (excluded.size && originalRelationKeys(groupByKey, mergedGroupKeys, relation).some(key => excluded.has(key))) return []
    return memberToGroupKey.has(edge.sourceSelectionKey)
      || (edge.targetSelectionKey && memberToGroupKey.has(edge.targetSelectionKey))
      || existingRelationKeys.has(relationshipKey(edge))
      ? [edge]
      : []
  })

  return {
    ...choices,
    selections,
    materialGroups,
    relationships: adoptableRelationships(selections, relationships),
    edits: edits.length ? edits : choices.edits ? [] : undefined,
    ...(groupDrafts ? { groupDrafts } : {}),
  }
}

export function choosePendingMaterialGroups(
  batch: CharacterProposalBatch,
  choices: CharacterProposalChoices,
  mode: MaterialGroupDecision['mode'],
): CharacterProposalChoices {
  const groups = materialCharacterGroups(batch)
  const pending = pendingMaterialGroups(batch, choices, groups)
  if (!pending.length) return choices
  return applyMaterialGroupDecisions(
    batch,
    choices,
    pending.map(group => ({ group, mode })),
    groups,
  )
}

export function chooseMaterialGroup(batch: CharacterProposalBatch, choices: CharacterProposalChoices,
  group: MaterialCharacterGroup, mode: MaterialGroupDecision['mode']): CharacterProposalChoices {
  return applyMaterialGroupDecisions(batch, choices, [{ group, mode }])
}
