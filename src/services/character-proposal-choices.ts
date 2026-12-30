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

export function chooseMaterialGroup(batch: CharacterProposalBatch, choices: CharacterProposalChoices,
  group: MaterialCharacterGroup, mode: MaterialGroupDecision['mode']): CharacterProposalChoices {
  const materialGroups = [...(choices.materialGroups ?? []).filter(item => item.selectionKey !== group.selectionKey),
    { selectionKey: group.selectionKey, mode }]
  const view = materialApprovalView(batch, materialGroups)
  const members = new Set(group.items.map(item => item.selectionKey))
  const selections = defaultCharacterProposalSelections(view).map(item => members.has(item.selectionKey)
    ? item : choices.selections.find(selection => selection.selectionKey === item.selectionKey) ?? item)
  const relationships = proposalRelations(view, choices.identities, selections).flatMap(({ edge, adoptable }) =>
    edge && adoptable && (members.has(edge.sourceSelectionKey) || edge.targetSelectionKey && members.has(edge.targetSelectionKey)
      || choices.relationships.some(value => sameRelationship(edge, value))) ? [edge] : [])
  return { ...choices, selections, materialGroups, relationships: adoptableRelationships(selections, relationships),
    edits: choices.edits?.filter(edit => !members.has(edit.selectionKey)) }
}
