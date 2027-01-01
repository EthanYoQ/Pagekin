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

function originalRelationKeys(groups: MaterialCharacterGroup[], decisions: MaterialGroupDecision[] | undefined,
  { sourceSelectionKey, targetName, relation }: Relation) {
  const trimmedTarget = targetName?.trim()
  const key = (source: string) => JSON.stringify([source, trimmedTarget, relation])
  const group = groups.find(item => item.selectionKey === sourceSelectionKey)
  if (!group || !decisions?.some(item => item.selectionKey === sourceSelectionKey && item.mode === 'merge')) return [key(sourceSelectionKey)]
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
  for (const key of originalRelationKeys(materialCharacterGroups(batch), choices.materialGroups, relation)) {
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
  let pendingWithDiffCount = 0
  for (const group of groups) {
    if (decided.has(group.selectionKey)) continue
    pendingCount += 1
    if (group.hasMatch) pendingWithMatchCount += 1
    if (!group.identical) pendingWithDiffCount += 1
  }
  return {
    total: groups.length,
    decidedCount: groups.length - pendingCount,
    pendingCount,
    pendingWithMatchCount,
    pendingWithDiffCount,
  }
}

export function choosePendingMaterialGroups(
  batch: CharacterProposalBatch,
  choices: CharacterProposalChoices,
  mode: MaterialGroupDecision['mode'],
): CharacterProposalChoices {
  const pending = pendingMaterialGroups(batch, choices)
  if (!pending.length) return choices
  return pending.reduce(
    (current, group) => chooseMaterialGroup(batch, current, group, mode),
    choices,
  )
}

export function chooseMaterialGroup(batch: CharacterProposalBatch, choices: CharacterProposalChoices,
  group: MaterialCharacterGroup, mode: MaterialGroupDecision['mode']): CharacterProposalChoices {
  const previousMode = choices.materialGroups?.find(item => item.selectionKey === group.selectionKey)?.mode
  if (previousMode === mode) return choices
  const members = new Set(group.items.map(item => item.selectionKey))
  const draftKey = (value: MaterialGroupDecision['mode']) => `${group.selectionKey}:${value}`
  const groupDrafts = previousMode ? { ...choices.groupDrafts, [draftKey(previousMode)]: {
    selections: choices.selections.filter(item => members.has(item.selectionKey)),
    edits: (choices.edits ?? []).filter(edit => members.has(edit.selectionKey)),
  } } : choices.groupDrafts
  const saved = groupDrafts?.[draftKey(mode)]
  const validIds = new Set(choices.identities.map(item => item.characterId))
  const materialGroups = [...(choices.materialGroups ?? []).filter(item => item.selectionKey !== group.selectionKey),
    { selectionKey: group.selectionKey, mode }]
  const groups = materialCharacterGroups(batch)
  const view = materialApprovalView(batch, materialGroups, groups)
  const excluded = new Set(choices.excludedRelationshipKeys)
  const defaults = new Map(defaultCharacterProposalSelections(view).map(item => [item.selectionKey, item]))
  const restoredGroup = (saved?.selections ?? []).flatMap(selection => {
    const fallback = defaults.get(selection.selectionKey)
    if (!fallback) return []
    return [selection.action !== 'map' || validIds.has(selection.characterId) ? selection : fallback]
  })
  const restoredKeys = new Set(restoredGroup.map(item => item.selectionKey))
  const groupSelections = [...restoredGroup, ...[...defaults.values()].filter(item => members.has(item.selectionKey) && !restoredKeys.has(item.selectionKey))]
  let inserted = false
  const selections = choices.selections.flatMap(item => {
    if (!members.has(item.selectionKey)) return defaults.has(item.selectionKey) ? [item] : []
    if (inserted) return []
    inserted = true
    return groupSelections
  })
  if (!inserted) selections.push(...groupSelections)
  for (const item of defaults.values()) {
    if (!members.has(item.selectionKey) && !selections.some(selection => selection.selectionKey === item.selectionKey)) selections.push(item)
  }
  const activeMembers = new Set(selections.filter(item => members.has(item.selectionKey) && item.action !== 'keep-unresolved').map(item => item.selectionKey))
  const edits = [...(choices.edits ?? []).filter(edit => !members.has(edit.selectionKey)),
    ...(saved?.edits ?? []).filter(edit => activeMembers.has(edit.selectionKey))]
  const relationships = proposalRelations(view, choices.identities, selections).flatMap(relation => {
    const { edge, adoptable } = relation
    if (!edge || !adoptable) return []
    if (excluded.size && originalRelationKeys(groups, materialGroups, relation).some(key => excluded.has(key))) return []
    return members.has(edge.sourceSelectionKey) || edge.targetSelectionKey && members.has(edge.targetSelectionKey)
      || choices.relationships.some(value => sameRelationship(edge, value)) ? [edge] : []
  })
  return { ...choices, selections, materialGroups, relationships: adoptableRelationships(selections, relationships),
    edits: edits.length ? edits : choices.edits ? [] : undefined,
    ...(groupDrafts ? { groupDrafts } : {}) }
}
