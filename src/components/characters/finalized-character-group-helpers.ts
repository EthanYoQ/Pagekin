import type { CharacterStaticFields, FinalizedProposalItemRef } from '../../shared/character-proposal'
import { characterRosterIdentityKey } from '../../shared/character-roster'
import type { ResolveFinalizedGroupInput } from './use-pending-character-proposals'

export interface IdentityOption {
  characterId: string
  name: string
  role?: string
}

export function canAddGroupAlias(displayName: string, target: IdentityOption | undefined): boolean {
  return Boolean(
    target && characterRosterIdentityKey(displayName) !== characterRosterIdentityKey(target.name),
  )
}

export function formatIdentityOptionLabel(
  identity: IdentityOption,
  roleLabel: (role: string | undefined) => string | undefined,
  options?: { includeSuffix?: boolean },
): string {
  const role = roleLabel(identity.role)
  const parts = [identity.name]
  if (role) parts.push(role)
  if (options?.includeSuffix) parts.push(identity.characterId.slice(-8))
  return parts.join(' · ')
}

export function extractMutableProfileFields(
  fields: Partial<CharacterStaticFields>,
): Partial<Omit<CharacterStaticFields, 'name'>> {
  const result: Partial<Omit<CharacterStaticFields, 'name'>> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'name' || typeof value !== 'string' || !value.trim()) continue
    ;(result as Record<string, string>)[key] = value.trim()
  }
  return result
}

export function buildMapGroupInput(input: {
  items: FinalizedProposalItemRef[]
  target: IdentityOption
  displayName: string
  addAlias: boolean
  fields: Partial<Omit<CharacterStaticFields, 'name'>>
}): Extract<ResolveFinalizedGroupInput, { action: 'map' }> {
  const aliasEligible = canAddGroupAlias(input.displayName, input.target)
  return {
    action: 'map',
    items: input.items,
    characterId: input.target.characterId,
    addAlias: aliasEligible && input.addAlias,
    aliasName: input.displayName,
    fields: input.fields,
  }
}
