import type { CharacterProposalBatch, CharacterProposalItem, CharacterStaticFields, MaterialGroupDecision } from './character-proposal'

export interface MaterialCharacterGroup {
  selectionKey: string
  items: CharacterProposalItem[]
  identical: boolean
  hasMatch: boolean
}

function profile(item: CharacterProposalItem) {
  return JSON.stringify([
    Object.entries(item.fields).filter(([, value]) => value?.trim()).map(([key, value]) => [key, value.trim()]).sort(),
    item.relationships.map(edge => [edge.targetName?.trim(), edge.relation]).sort(),
  ])
}

export function materialCharacterGroups(batch: CharacterProposalBatch): MaterialCharacterGroup[] {
  if (batch.status !== 'pending-approval' || batch.source.kind !== 'generation' || batch.source.inputKind !== 'planning-material') return []
  const byMaterial = new Map<string, CharacterProposalItem[]>()
  for (const item of batch.items) {
    const [material] = item.sourceId.split(':')
    const key = JSON.stringify([material, item.fields.name.trim()])
    const items = byMaterial.get(key) ?? []
    items.push(item)
    byMaterial.set(key, items)
  }
  return [...byMaterial.values()].flatMap(items => {
    if (items.length < 2) return []
    const first = profile(items[0])
    return [{
      selectionKey: items[0].selectionKey, items,
      identical: items.every(item => profile(item) === first),
      hasMatch: items.some(item => item.resolution.status !== 'unresolved' || item.resolution.candidateIds.length > 0),
    }]
  })
}

export function materialGroupsComplete(groups: MaterialCharacterGroup[], decisions: MaterialGroupDecision[] = []) {
  if (!Array.isArray(decisions) || groups.length !== decisions.length) return false
  const expected = new Set(groups.map(group => group.selectionKey))
  return decisions.every(choice => Boolean(choice) && typeof choice === 'object' && !Array.isArray(choice)
    && Object.keys(choice).every(key => key === 'selectionKey' || key === 'mode')
    && (choice.mode === 'merge' || choice.mode === 'separate')
    && typeof choice.selectionKey === 'string' && expected.delete(choice.selectionKey))
}

function mergedResolution(items: CharacterProposalItem[]): CharacterProposalItem['resolution'] {
  const ids = new Set(items.flatMap(({ resolution }) =>
    resolution.status === 'resolved' ? [resolution.characterId] : resolution.candidateIds))
  const candidateIds = [...ids].sort()
  if (candidateIds.length > 1) return { status: 'ambiguous', candidateIds }
  return items.find(item => item.resolution.status === 'resolved')?.resolution ?? { status: 'unresolved', candidateIds }
}

function mergedCandidate({ items }: MaterialCharacterGroup): CharacterProposalItem {
  const fields: CharacterStaticFields = { ...items[0].fields, name: items[0].fields.name.trim() }
  const values = new Map<string, Set<string>>()
  const relationships = new Map<string, CharacterProposalItem['relationships'][number]>()
  for (const item of items) {
    for (const [key, value] of Object.entries(item.fields)) {
      if (key === 'name' || key === 'role' || !value?.trim()) continue
      const variants = values.get(key) ?? new Set<string>()
      variants.add(value.trim())
      values.set(key, variants)
    }
    for (const edge of item.relationships) {
      const edgeKey = JSON.stringify([edge.targetName?.trim(), edge.relation])
      if (!relationships.has(edgeKey)) relationships.set(edgeKey, edge)
    }
  }
  for (const [key, variants] of values) Object.assign(fields, { [key]: [...variants].join('；') })
  return { ...items[0], fields, resolution: mergedResolution(items), relationships: [...relationships.values()] }
}

export function materialApprovalView(batch: CharacterProposalBatch, decisions?: MaterialGroupDecision[], groups = materialCharacterGroups(batch)): CharacterProposalBatch {
  if (!groups.length) return batch
  const members = new Set(groups.flatMap(group => group.items.map(item => item.selectionKey)))
  const byFirst = new Map(groups.map(group => [group.selectionKey, group]))
  const modes = new Map(decisions?.map(choice => [choice.selectionKey, choice.mode]))
  return {
    ...batch,
    items: batch.items.flatMap(item => {
      const group = byFirst.get(item.selectionKey)
      if (!group) return members.has(item.selectionKey) ? [] : [item]
      return modes.get(item.selectionKey) === 'merge' ? [mergedCandidate(group)] : group.items
    }),
  }
}
