import type { ApproveCharacterProposalRequest, CharacterProposalBatch } from '../shared/character-proposal'
import { adoptableRelationships, defaultCharacterProposalSelections, proposalRelations, sameRelationship } from '../shared/character-proposal-preview'
import { materialApprovalView, materialCharacterGroups, type MaterialCharacterGroup } from '../shared/material-character-groups'
import type { MaterialGroupDecision } from '../shared/character-proposal'

export interface CharacterProposalChoices {
  proposalBatchId: string
  revision: number
  identities: { characterId: string; name: string; role?: string }[]
  selections: ApproveCharacterProposalRequest['selections']
  relationships: NonNullable<ApproveCharacterProposalRequest['relationships']>
  edits?: NonNullable<ApproveCharacterProposalRequest['edits']>
  materialGroups?: MaterialGroupDecision[]
  excludedRelationshipKeys?: string[]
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

export function chooseMaterialGroup(batch: CharacterProposalBatch, choices: CharacterProposalChoices,
  group: MaterialCharacterGroup, mode: MaterialGroupDecision['mode']): CharacterProposalChoices {
  const materialGroups = [...(choices.materialGroups ?? []).filter(item => item.selectionKey !== group.selectionKey),
    { selectionKey: group.selectionKey, mode }]
  const groups = materialCharacterGroups(batch)
  const view = materialApprovalView(batch, materialGroups, groups)
  const excluded = new Set(choices.excludedRelationshipKeys)
  const members = new Set(group.items.map(item => item.selectionKey))
  const selections = defaultCharacterProposalSelections(view).map(item => members.has(item.selectionKey)
    ? item : choices.selections.find(selection => selection.selectionKey === item.selectionKey) ?? item)
  const relationships = proposalRelations(view, choices.identities, selections).flatMap(relation => {
    const { edge, adoptable } = relation
    if (!edge || !adoptable) return []
    if (excluded.size && originalRelationKeys(groups, materialGroups, relation).some(key => excluded.has(key))) return []
    return members.has(edge.sourceSelectionKey) || edge.targetSelectionKey && members.has(edge.targetSelectionKey)
      || choices.relationships.some(value => sameRelationship(edge, value)) ? [edge] : []
  })
  return { ...choices, selections, materialGroups, relationships: adoptableRelationships(selections, relationships),
    edits: choices.edits?.filter(edit => !members.has(edit.selectionKey)) }
}
