import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ipc } from '../../services/ipc-client'
import { adoptedRelationships, createCharacterProposalChoices, type CharacterProposalChoices } from '../../services/character-proposal-choices'
import type {
  CharacterProposalBatch,
  PendingFinalizedCharacterGroup,
  PendingFinalizedCharacterProposalSummary,
  ResolveFinalizedCharacterGroupRequest,
} from '../../shared/character-proposal'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { useCharacterStore } from '../../stores/character-store'
import { currentInterfaceLocale } from '../../stores/locale-store'
import { appErrorMessage, errorCodeOf } from '../../i18n/app-errors'
import { isProjectSessionCurrent } from '../project-session-gate'

const failureText = (cause: unknown) => appErrorMessage(currentInterfaceLocale(), cause)

function currentRosterKey(): string {
  const { rosterLoads, rosterRevision } = useCharacterStore.getState()
  return `${rosterLoads}:${rosterRevision}`
}

function activeIdentitiesFromSnapshot(snapshot: {
  characters: readonly { characterId: string; retired: boolean; fields: { name: string; role?: string } }[]
}): { characterId: string; name: string; role?: string }[] {
  return snapshot.characters
    .filter(character => !character.retired)
    .map(character => ({ characterId: character.characterId, name: character.fields.name, role: character.fields.role }))
}

export interface OpenCharacterProposal {
  batch: CharacterProposalBatch
  choices: CharacterProposalChoices
  sourceChapter?: number
}

export interface OpenFinalizedCharacterGroup {
  group: PendingFinalizedCharacterGroup
  identities: { characterId: string; name: string; role?: string }[]
  revision: number
}

export type ResolveFinalizedGroupInput =
  | Omit<Extract<ResolveFinalizedCharacterGroupRequest, { action: 'create' }>, 'operationId' | 'expectedRevision'>
  | Omit<Extract<ResolveFinalizedCharacterGroupRequest, { action: 'map' }>, 'operationId' | 'expectedRevision'>
  | Omit<Extract<ResolveFinalizedCharacterGroupRequest, { action: 'reject' }>, 'operationId' | 'expectedRevision'>

export function usePendingCharacterProposals(session: ProjectSessionContext) {
  const rosterLoads = useCharacterStore(state => state.rosterLoads)
  const rosterRevision = useCharacterStore(state => state.rosterRevision)
  const rosterKey = `${rosterLoads}:${rosterRevision}`
  const [summaries, setSummaries] = useState<PendingFinalizedCharacterProposalSummary[]>([])
  const [groups, setGroups] = useState<PendingFinalizedCharacterGroup[]>([])
  const [open, setOpen] = useState<OpenCharacterProposal | null>(null)
  const [openGroup, setOpenGroup] = useState<OpenFinalizedCharacterGroup | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [refreshingGroup, setRefreshingGroup] = useState(false)
  const [syncedRosterKey, setSyncedRosterKey] = useState(rosterKey)
  const [error, setError] = useState('')
  const pendingApproveOpRef = useRef<{ key: string; operationId: string } | null>(null)
  const openGroupRef = useRef<OpenFinalizedCharacterGroup | null>(openGroup)
  const resolvingGroupRef = useRef(false)
  const groupRequestSeqRef = useRef(0)
  const attemptedSyncKeyRef = useRef('')
  const openGroupKey = openGroup?.group.groupKey ?? ''
  const reloading = actionBusy || refreshingGroup
  const busy = reloading || Boolean(openGroup && syncedRosterKey !== rosterKey)

  useLayoutEffect(() => {
    openGroupRef.current = openGroup
  }, [openGroup])

  const loadSummaries = useCallback(async (failure = '') => {
    if (!isProjectSessionCurrent(session)) return
    const [pendingResult, groupsResult] = await Promise.allSettled([
      ipc.invokeWithProjectSession(session, 'character-proposal:list-pending-finalized'),
      ipc.invokeWithProjectSession(session, 'character-proposal:list-pending-finalized-groups'),
    ])
    if (!isProjectSessionCurrent(session)) return
    const loadFailure = pendingResult.status === 'rejected'
      ? failureText(pendingResult.reason)
      : groupsResult.status === 'rejected'
        ? failureText(groupsResult.reason)
        : ''
    const nextGroups = groupsResult.status === 'fulfilled' && Array.isArray(groupsResult.value)
      ? groupsResult.value
      : []
    const nextPending = pendingResult.status === 'fulfilled' && Array.isArray(pendingResult.value)
      ? pendingResult.value
      : []
    setGroups(nextGroups)
    setSummaries(nextGroups.length > 0 ? nextPending.filter(item => item.finalizationId === undefined) : nextPending)
    setError(failure || loadFailure)
    return groupsResult.status === 'fulfilled' ? nextGroups : undefined
  }, [session])

  const syncOpenGroupInPlace = useCallback(async (
    activeGroupKey: string,
    nextGroups: PendingFinalizedCharacterGroup[] | undefined,
    isStillCurrent: () => boolean,
  ) => {
    const matched = nextGroups?.find(item => item.groupKey === activeGroupKey)
    if (nextGroups !== undefined && !matched) {
      setOpenGroup(prev => (prev?.group.groupKey === activeGroupKey ? null : prev))
      return true
    }
    const snapshot = await ipc.invokeWithProjectSession(session, 'character-identity:read')
    if (!isStillCurrent()) return false
    const saved = activeIdentitiesFromSnapshot(snapshot)
    setOpenGroup(prev => {
      if (!prev || prev.group.groupKey !== activeGroupKey) return prev
      return {
        group: matched ?? prev.group,
        identities: saved,
        revision: snapshot.revision,
      }
    })
    return true
  }, [session])

  const refreshOpenGroup = useCallback(async (
    activeGroupKey: string,
    requestedRosterKey: string,
    isCancelled?: () => boolean,
  ) => {
    const seq = ++groupRequestSeqRef.current
    const isStillCurrent = () => (
      !(isCancelled?.())
      && isProjectSessionCurrent(session)
      && !resolvingGroupRef.current
      && groupRequestSeqRef.current === seq
    )
    setRefreshingGroup(true)
    try {
      const nextGroups = await loadSummaries()
      if (!isStillCurrent() || nextGroups === undefined) return
      const synced = await syncOpenGroupInPlace(activeGroupKey, nextGroups, isStillCurrent)
      if (synced && isStillCurrent()) {
        setSyncedRosterKey(requestedRosterKey)
      }
    } catch (cause) {
      if (isStillCurrent()) setError(failureText(cause))
    } finally {
      if (isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq) {
        setRefreshingGroup(false)
      }
    }
  }, [loadSummaries, session, syncOpenGroupInPlace])

  useEffect(() => {
    let cancelled = false
    let started = false
    const requestedRosterKey = rosterKey
    const activeGroup = openGroupRef.current
    const attemptKey = activeGroup ? `${activeGroup.group.groupKey}|${requestedRosterKey}` : ''
    if (attemptKey) attemptedSyncKeyRef.current = attemptKey
    const timer = window.setTimeout(() => {
      started = true
      void (async () => {
        if (cancelled || !isProjectSessionCurrent(session) || resolvingGroupRef.current) return
        const current = openGroupRef.current
        if (!current) {
          await loadSummaries()
          return
        }
        attemptedSyncKeyRef.current = `${current.group.groupKey}|${requestedRosterKey}`
        await refreshOpenGroup(current.group.groupKey, requestedRosterKey, () => cancelled)
      })()
    }, 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (!started && attemptKey && attemptedSyncKeyRef.current === attemptKey) {
        attemptedSyncKeyRef.current = ''
      }
    }
  }, [loadSummaries, refreshOpenGroup, rosterKey, session])

  useEffect(() => {
    if (!openGroupKey || syncedRosterKey === rosterKey) return
    const attemptKey = `${openGroupKey}|${rosterKey}`
    if (attemptedSyncKeyRef.current === attemptKey) return
    let cancelled = false
    let started = false
    const requestedRosterKey = rosterKey
    attemptedSyncKeyRef.current = attemptKey
    const timer = window.setTimeout(() => {
      started = true
      if (cancelled || !isProjectSessionCurrent(session) || resolvingGroupRef.current) return
      if (openGroupRef.current?.group.groupKey !== openGroupKey) return
      void refreshOpenGroup(openGroupKey, requestedRosterKey, () => cancelled)
    }, 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (!started && attemptedSyncKeyRef.current === attemptKey) {
        attemptedSyncKeyRef.current = ''
      }
    }
  }, [openGroupKey, refreshOpenGroup, rosterKey, session, syncedRosterKey])

  async function read(summary: PendingFinalizedCharacterProposalSummary) {
    const seq = ++groupRequestSeqRef.current
    setRefreshingGroup(false)
    setActionBusy(true); setError(''); setOpen(null); setOpenGroup(null)
    try {
      const [next, snapshot] = await Promise.all([
        ipc.invokeWithProjectSession(session, 'character-proposal:read-pending-finalized', { proposalBatchId: summary.proposalBatchId }),
        ipc.invokeWithProjectSession(session, 'character-identity:read'),
      ])
      if (!isProjectSessionCurrent(session) || groupRequestSeqRef.current !== seq) return
      const saved = activeIdentitiesFromSnapshot(snapshot)
      setOpen({
        batch: next,
        choices: createCharacterProposalChoices(next, saved),
        sourceChapter: summary.finalizationId !== undefined ? summary.chapterNumber : undefined,
      })
    } catch (cause) {
      if (isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq) setError(failureText(cause))
    } finally {
      if (isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq) setActionBusy(false)
    }
  }

  async function readGroup(group: PendingFinalizedCharacterGroup) {
    const requestedRosterKey = currentRosterKey()
    const seq = ++groupRequestSeqRef.current
    attemptedSyncKeyRef.current = ''
    setRefreshingGroup(false)
    setActionBusy(true); setError(''); setOpen(null); setOpenGroup(null)
    try {
      const snapshot = await ipc.invokeWithProjectSession(session, 'character-identity:read')
      if (!isProjectSessionCurrent(session) || groupRequestSeqRef.current !== seq) return
      const saved = activeIdentitiesFromSnapshot(snapshot)
      setSyncedRosterKey(requestedRosterKey)
      setOpenGroup({ group, identities: saved, revision: snapshot.revision })
    } catch (cause) {
      if (isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq) setError(failureText(cause))
    } finally {
      if (isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq) setActionBusy(false)
    }
  }

  function setChoices(choices: CharacterProposalChoices) {
    setOpen(current => current ? { ...current, choices } : null)
  }

  async function decide(action: 'approve' | 'cancel') {
    if (!open || busy) return
    const { batch, choices } = open
    const seq = ++groupRequestSeqRef.current
    setRefreshingGroup(false)
    setActionBusy(true); setError('')
    try {
      if (action === 'approve') {
        const relationships = adoptedRelationships(batch, choices)
        const decisionKey = JSON.stringify({
          proposalBatchId: batch.proposalBatchId,
          expectedRevision: batch.revision,
          selections: choices.selections,
          relationships,
        })
        const operationId = pendingApproveOpRef.current?.key === decisionKey
          ? pendingApproveOpRef.current.operationId
          : `finalized-character-adoption:${batch.proposalBatchId}:${crypto.randomUUID()}`
        pendingApproveOpRef.current = { key: decisionKey, operationId }
        await ipc.invokeWithProjectSession(session, 'character-proposal:approve', {
          proposalBatchId: batch.proposalBatchId,
          expectedRevision: batch.revision,
          operationId,
          selections: choices.selections,
          relationships,
        })
        pendingApproveOpRef.current = null
      } else {
        pendingApproveOpRef.current = null
        await ipc.invokeWithProjectSession(session, 'character-proposal:cancel', {
          proposalBatchId: batch.proposalBatchId, expectedRevision: batch.revision,
        })
      }
      if (!isProjectSessionCurrent(session)) return
      if (action === 'approve') await useCharacterStore.getState().load(session.projectPath, session)
      setOpen(null)
      await loadSummaries()
    } catch (cause) {
      if (!isProjectSessionCurrent(session)) return
      setOpen(null)
      await loadSummaries(failureText(cause))
    } finally {
      if (isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq) setActionBusy(false)
    }
  }

  async function resolveGroup(input: ResolveFinalizedGroupInput) {
    if (!openGroup || busy || resolvingGroupRef.current) return
    const currentGroup = openGroup.group
    const seq = ++groupRequestSeqRef.current
    resolvingGroupRef.current = true
    setRefreshingGroup(false)
    setActionBusy(true); setError('')
    try {
      const request: ResolveFinalizedCharacterGroupRequest = {
        ...input,
        expectedRevision: openGroup.revision,
        operationId: `finalized-group:${currentGroup.groupKey}:${crypto.randomUUID()}`,
      }
      await ipc.invokeWithProjectSession(session, 'character-proposal:resolve-finalized-group', request)
      if (!isProjectSessionCurrent(session)) return
      if (input.action !== 'reject') {
        await useCharacterStore.getState().load(session.projectPath, session)
      }
      const nextGroups = await loadSummaries()
      if (!isProjectSessionCurrent(session) || groupRequestSeqRef.current !== seq) return
      const remaining = nextGroups?.find(item => item.groupKey === currentGroup.groupKey)
      if (remaining && input.items.length < currentGroup.occurrences.length) {
        const requestedRosterKey = currentRosterKey()
        const snapshot = await ipc.invokeWithProjectSession(session, 'character-identity:read')
        if (!isProjectSessionCurrent(session) || groupRequestSeqRef.current !== seq) return
        const saved = activeIdentitiesFromSnapshot(snapshot)
        attemptedSyncKeyRef.current = ''
        setSyncedRosterKey(requestedRosterKey)
        setOpenGroup({ group: remaining, identities: saved, revision: snapshot.revision })
      } else {
        attemptedSyncKeyRef.current = ''
        setOpenGroup(null)
      }
    } catch (cause) {
      if (!isProjectSessionCurrent(session)) return
      const failure = failureText(cause)
      if (errorCodeOf(cause) === 'CHARACTER_ID_REVISION_CONFLICT') {
        const requestedRosterKey = currentRosterKey()
        attemptedSyncKeyRef.current = `${currentGroup.groupKey}|${requestedRosterKey}`
        setSyncedRosterKey('')
        const nextGroups = await loadSummaries(failure)
        const isStillCurrent = () => isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq
        if (!isStillCurrent()) return
        try {
          if (nextGroups !== undefined) {
            const synced = await syncOpenGroupInPlace(currentGroup.groupKey, nextGroups, isStillCurrent)
            if (synced && isStillCurrent()) {
              setSyncedRosterKey(requestedRosterKey)
            }
          }
        } catch (refreshCause) {
          if (isStillCurrent()) setError(failureText(refreshCause))
        }
      } else {
        attemptedSyncKeyRef.current = ''
        setOpenGroup(null)
        await loadSummaries(failure)
      }
    } finally {
      resolvingGroupRef.current = false
      if (isProjectSessionCurrent(session) && groupRequestSeqRef.current === seq) {
        setActionBusy(false)
      }
    }
  }

  const reload = useCallback(async () => {
    if (!isProjectSessionCurrent(session) || resolvingGroupRef.current) return
    const current = openGroupRef.current
    if (!current) {
      await loadSummaries()
      return
    }
    const requestedRosterKey = currentRosterKey()
    attemptedSyncKeyRef.current = `${current.group.groupKey}|${requestedRosterKey}`
    await refreshOpenGroup(current.group.groupKey, requestedRosterKey)
  }, [loadSummaries, refreshOpenGroup, session])

  function later() {
    groupRequestSeqRef.current += 1
    attemptedSyncKeyRef.current = ''
    setRefreshingGroup(false)
    setActionBusy(false)
    setOpen(null)
    setOpenGroup(null)
  }

  return {
    summaries,
    groups,
    open,
    openGroup,
    setChoices,
    busy,
    reloading,
    error,
    read,
    readGroup,
    decide,
    resolveGroup,
    later,
    reload,
  }
}
