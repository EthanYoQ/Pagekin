import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ipc } from '../../services/ipc-client'
import { adoptedRelationships, createCharacterProposalChoices, type CharacterProposalChoices } from '../../services/character-proposal-choices'
import type {
  CharacterIdentitySnapshot,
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
const MAX_GROUP_SNAPSHOT_RETRIES = 2

function groupMatchesSnapshotRevision(
  group: PendingFinalizedCharacterGroup,
  revision: number,
): boolean {
  return group.occurrences.length > 0 && group.occurrences.every(occ => occ.revision === revision)
}

function currentRosterKey(): string {
  const { rosterLoads, rosterRevision } = useCharacterStore.getState()
  return `${rosterLoads}:${rosterRevision}`
}

function sessionKeyOf(session: ProjectSessionContext): string {
  return `${session.projectId}:${session.leaseId}:${session.projectPath}`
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
  const sessionKey = sessionKeyOf(session)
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
  const sessionRef = useRef(session)
  const pendingApproveOpRef = useRef<{ key: string; operationId: string } | null>(null)
  const groupsRef = useRef<PendingFinalizedCharacterGroup[]>(groups)
  const openGroupRef = useRef<OpenFinalizedCharacterGroup | null>(openGroup)
  const resolvingGroupRef = useRef(false)
  const groupRequestSeqRef = useRef(0)
  const attemptedSyncKeyRef = useRef('')
  const syncedListRosterKeyRef = useRef('')
  const openGroupKey = openGroup?.group.groupKey ?? ''
  const reloading = actionBusy || refreshingGroup
  const busy = reloading || Boolean(openGroup && syncedRosterKey !== rosterKey)

  useLayoutEffect(() => {
    sessionRef.current = session
  }, [session])

  useLayoutEffect(() => {
    groupsRef.current = groups
    openGroupRef.current = openGroup
  }, [groups, openGroup])

  const loadSummaries = useCallback(async (
    seq = ++groupRequestSeqRef.current,
    failure = '',
    listRosterKey = currentRosterKey(),
  ) => {
    const activeSession = sessionRef.current
    const activeSessionKey = sessionKeyOf(activeSession)
    if (!isProjectSessionCurrent(activeSession) || groupRequestSeqRef.current !== seq) return undefined
    const [pendingResult, groupsResult] = await Promise.allSettled([
      ipc.invokeWithProjectSession(activeSession, 'character-proposal:list-pending-finalized'),
      ipc.invokeWithProjectSession(activeSession, 'character-proposal:list-pending-finalized-groups'),
    ])
    if (!isProjectSessionCurrent(activeSession) || groupRequestSeqRef.current !== seq) return undefined
    let loadFailure = ''
    if (pendingResult.status === 'rejected') {
      loadFailure = failureText(pendingResult.reason)
    } else if (groupsResult.status === 'rejected') {
      loadFailure = failureText(groupsResult.reason)
    }
    let nextGroups: PendingFinalizedCharacterGroup[] | undefined
    if (groupsResult.status === 'fulfilled' && Array.isArray(groupsResult.value)) {
      nextGroups = groupsResult.value
      groupsRef.current = nextGroups
      syncedListRosterKeyRef.current = `${activeSessionKey}|${listRosterKey}`
      setGroups(nextGroups)
    }
    if (pendingResult.status === 'fulfilled' && Array.isArray(pendingResult.value)) {
      if (nextGroups !== undefined) {
        setSummaries(
          nextGroups.length > 0
            ? pendingResult.value.filter(item => item.finalizationId === undefined)
            : pendingResult.value,
        )
      } else {
        const coveredBatchIds = new Set(
          groupsRef.current.flatMap(group => group.occurrences.map(occ => occ.proposalBatchId)),
        )
        setSummaries(
          pendingResult.value.filter(item => item.finalizationId === undefined || !coveredBatchIds.has(item.proposalBatchId)),
        )
      }
    }
    setError(failure || loadFailure)
    return nextGroups
  }, [])

  const readConsistentGroupSnapshot = useCallback(async (
    activeSession: ProjectSessionContext,
    groupKey: string,
    seq: number,
    requestedRosterKey: string,
    initialGroups: PendingFinalizedCharacterGroup[] | undefined,
    initialSnapshot: CharacterIdentitySnapshot | undefined,
    isStillCurrent: () => boolean,
    failure = '',
  ): Promise<
    | { status: 'aborted' }
    | { status: 'closed' }
    | { status: 'load-failed' }
    | { status: 'mismatch' }
    | { status: 'ready'; group: PendingFinalizedCharacterGroup; identities: { characterId: string; name: string; role?: string }[]; revision: number }
  > => {
    let currentGroups = initialGroups
    let currentSnapshot = initialSnapshot
    for (let attempt = 0; attempt <= MAX_GROUP_SNAPSHOT_RETRIES; attempt += 1) {
      if (attempt > 0) {
        currentGroups = await loadSummaries(seq, failure, requestedRosterKey)
        if (!isStillCurrent()) return { status: 'aborted' }
        currentSnapshot = undefined
      }
      if (currentGroups === undefined) return { status: 'load-failed' }
      const matched = currentGroups.find(item => item.groupKey === groupKey)
      if (!matched) return { status: 'closed' }
      const snapshot = currentSnapshot ?? await ipc.invokeWithProjectSession(activeSession, 'character-identity:read')
      if (!isStillCurrent()) return { status: 'aborted' }
      if (groupMatchesSnapshotRevision(matched, snapshot.revision)) {
        return {
          status: 'ready',
          group: matched,
          identities: activeIdentitiesFromSnapshot(snapshot),
          revision: snapshot.revision,
        }
      }
      currentSnapshot = undefined
    }
    return { status: 'mismatch' }
  }, [loadSummaries])

  const refreshOpenGroup = useCallback(async (
    activeGroupKey: string,
    requestedRosterKey: string,
    isCancelled?: () => boolean,
    onSettled?: () => void,
  ) => {
    const activeSession = sessionRef.current
    const activeSessionKey = sessionKeyOf(activeSession)
    const seq = ++groupRequestSeqRef.current
    const isStillCurrent = () => (
      !(isCancelled?.())
      && isProjectSessionCurrent(activeSession)
      && !resolvingGroupRef.current
      && groupRequestSeqRef.current === seq
    )
    setRefreshingGroup(true)
    setError('')
    try {
      const nextGroups = await loadSummaries(seq, '', requestedRosterKey)
      if (!isStillCurrent()) return
      const outcome = await readConsistentGroupSnapshot(
        activeSession,
        activeGroupKey,
        seq,
        requestedRosterKey,
        nextGroups,
        undefined,
        isStillCurrent,
      )
      if (outcome.status === 'aborted' || !isStillCurrent()) return
      if (outcome.status === 'closed') {
        setOpenGroup(prev => (prev?.group.groupKey === activeGroupKey ? null : prev))
        attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
        setSyncedRosterKey(requestedRosterKey)
      } else if (outcome.status === 'ready') {
        setOpenGroup(prev => (
          prev && prev.group.groupKey === activeGroupKey
            ? { group: outcome.group, identities: outcome.identities, revision: outcome.revision }
            : prev
        ))
        setSyncedRosterKey(requestedRosterKey)
      } else if (outcome.status === 'mismatch') {
        setError(failureText(new Error('CHARACTER_ID_REVISION_CONFLICT')))
      }
      onSettled?.()
    } catch (cause) {
      if (isStillCurrent()) {
        setError(failureText(cause))
        onSettled?.()
      }
    } finally {
      if (isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq) {
        setRefreshingGroup(false)
      }
    }
  }, [loadSummaries, readConsistentGroupSnapshot])

  useEffect(() => {
    if (actionBusy || resolvingGroupRef.current) return
    const targetKey = openGroupKey
      ? `group:${sessionKey}|${openGroupKey}|${rosterKey}`
      : `list:${sessionKey}|${rosterKey}`
    if (openGroupKey && syncedRosterKey === rosterKey) return
    if (attemptedSyncKeyRef.current === targetKey) return
    let cancelled = false
    let settled = false
    const timer = window.setTimeout(() => {
      const activeSession = sessionRef.current
      if (cancelled || !isProjectSessionCurrent(activeSession) || resolvingGroupRef.current) return
      if (openGroupKey) {
        if (openGroupRef.current?.group.groupKey !== openGroupKey) return
        attemptedSyncKeyRef.current = targetKey
        void refreshOpenGroup(openGroupKey, rosterKey, () => cancelled, () => {
          settled = true
        })
      } else {
        attemptedSyncKeyRef.current = targetKey
        void loadSummaries(undefined, '', rosterKey).finally(() => {
          if (!cancelled) settled = true
        })
      }
    }, 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (!settled && attemptedSyncKeyRef.current === targetKey) {
        attemptedSyncKeyRef.current = ''
      }
    }
  }, [actionBusy, loadSummaries, openGroupKey, refreshOpenGroup, rosterKey, sessionKey, syncedRosterKey])

  async function read(summary: PendingFinalizedCharacterProposalSummary) {
    const activeSession = sessionRef.current
    const activeSessionKey = sessionKeyOf(activeSession)
    const seq = ++groupRequestSeqRef.current
    setRefreshingGroup(false)
    setActionBusy(true); setError(''); setOpen(null); setOpenGroup(null)
    try {
      const [next, snapshot] = await Promise.all([
        ipc.invokeWithProjectSession(activeSession, 'character-proposal:read-pending-finalized', { proposalBatchId: summary.proposalBatchId }),
        ipc.invokeWithProjectSession(activeSession, 'character-identity:read'),
      ])
      if (!isProjectSessionCurrent(activeSession) || groupRequestSeqRef.current !== seq) return
      const saved = activeIdentitiesFromSnapshot(snapshot)
      setOpen({
        batch: next,
        choices: createCharacterProposalChoices(next, saved),
        sourceChapter: summary.finalizationId !== undefined ? summary.chapterNumber : undefined,
      })
    } catch (cause) {
      if (isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq) {
        attemptedSyncKeyRef.current = `list:${activeSessionKey}|${currentRosterKey()}`
        setError(failureText(cause))
      }
    } finally {
      if (isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq) setActionBusy(false)
    }
  }

  async function readGroup(group: PendingFinalizedCharacterGroup) {
    const activeSession = sessionRef.current
    const activeSessionKey = sessionKeyOf(activeSession)
    const requestedRosterKey = currentRosterKey()
    const expectedListKey = `${activeSessionKey}|${requestedRosterKey}`
    const seq = ++groupRequestSeqRef.current
    const isStillCurrent = () => isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq
    attemptedSyncKeyRef.current = ''
    setRefreshingGroup(false)
    setActionBusy(true); setError(''); setOpen(null); setOpenGroup(null)
    try {
      let initialGroups: PendingFinalizedCharacterGroup[] | undefined
      let initialSnapshot: CharacterIdentitySnapshot | undefined
      if (syncedListRosterKeyRef.current === expectedListKey) {
        initialGroups = groupsRef.current
      } else {
        const [groupsResult, snapshotResult] = await Promise.allSettled([
          loadSummaries(seq, '', requestedRosterKey),
          ipc.invokeWithProjectSession(activeSession, 'character-identity:read'),
        ])
        if (!isStillCurrent()) return
        if (snapshotResult.status === 'rejected') throw snapshotResult.reason
        initialGroups = groupsResult.status === 'fulfilled' ? groupsResult.value : undefined
        initialSnapshot = snapshotResult.value
      }
      const outcome = await readConsistentGroupSnapshot(
        activeSession,
        group.groupKey,
        seq,
        requestedRosterKey,
        initialGroups,
        initialSnapshot,
        isStillCurrent,
      )
      if (outcome.status === 'aborted' || !isStillCurrent()) return
      if (outcome.status !== 'ready') {
        attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
        if (outcome.status === 'mismatch') setError(failureText(new Error('CHARACTER_ID_REVISION_CONFLICT')))
        return
      }
      setSyncedRosterKey(requestedRosterKey)
      setOpenGroup({ group: outcome.group, identities: outcome.identities, revision: outcome.revision })
    } catch (cause) {
      if (isStillCurrent()) {
        attemptedSyncKeyRef.current = `list:${activeSessionKey}|${currentRosterKey()}`
        setError(failureText(cause))
      }
    } finally {
      if (isStillCurrent()) setActionBusy(false)
    }
  }

  function setChoices(choices: CharacterProposalChoices) {
    setOpen(current => current ? { ...current, choices } : null)
  }

  async function decide(action: 'approve' | 'cancel') {
    if (!open || busy) return
    const activeSession = sessionRef.current
    const activeSessionKey = sessionKeyOf(activeSession)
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
        await ipc.invokeWithProjectSession(activeSession, 'character-proposal:approve', {
          proposalBatchId: batch.proposalBatchId,
          expectedRevision: batch.revision,
          operationId,
          selections: choices.selections,
          relationships,
        })
        pendingApproveOpRef.current = null
      } else {
        pendingApproveOpRef.current = null
        await ipc.invokeWithProjectSession(activeSession, 'character-proposal:cancel', {
          proposalBatchId: batch.proposalBatchId, expectedRevision: batch.revision,
        })
      }
      if (!isProjectSessionCurrent(activeSession)) return
      if (action === 'approve') await useCharacterStore.getState().load(activeSession.projectPath, activeSession)
      const requestedRosterKey = currentRosterKey()
      attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
      setOpen(null)
      await loadSummaries(seq, '', requestedRosterKey)
    } catch (cause) {
      if (!isProjectSessionCurrent(activeSession)) return
      const requestedRosterKey = currentRosterKey()
      attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
      setOpen(null)
      await loadSummaries(seq, failureText(cause), requestedRosterKey)
    } finally {
      if (isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq) setActionBusy(false)
    }
  }

  async function resolveGroup(inputOrSteps: ResolveFinalizedGroupInput | readonly ResolveFinalizedGroupInput[]) {
    if (!openGroup || busy || resolvingGroupRef.current) return
    const steps = Array.isArray(inputOrSteps) ? inputOrSteps : [inputOrSteps]
    if (steps.length === 0) return
    const activeSession = sessionRef.current
    const activeSessionKey = sessionKeyOf(activeSession)
    const currentGroup = openGroup.group
    const seq = ++groupRequestSeqRef.current
    resolvingGroupRef.current = true
    setRefreshingGroup(false)
    setActionBusy(true); setError('')
    let currentRevision = openGroup.revision
    let hadMutatingStep = false
    let resolvedItemCount = 0
    try {
      for (const step of steps) {
        const request: ResolveFinalizedCharacterGroupRequest = {
          ...step,
          expectedRevision: currentRevision,
          operationId: `finalized-group:${currentGroup.groupKey}:${crypto.randomUUID()}`,
        }
        const result = await ipc.invokeWithProjectSession(activeSession, 'character-proposal:resolve-finalized-group', request)
        if (!isProjectSessionCurrent(activeSession)) return
        if (step.action !== 'reject') hadMutatingStep = true
        resolvedItemCount += step.items.length
        if (typeof result?.revision === 'number') {
          currentRevision = result.revision
        }
      }
      if (hadMutatingStep) {
        await useCharacterStore.getState().load(activeSession.projectPath, activeSession)
      }
      const requestedRosterKey = currentRosterKey()
      const nextGroups = await loadSummaries(seq, '', requestedRosterKey)
      const isStillCurrent = () => isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq
      if (!isStillCurrent()) return
      const remaining = nextGroups?.find(item => item.groupKey === currentGroup.groupKey)
      if (remaining && resolvedItemCount < currentGroup.occurrences.length) {
        const outcome = await readConsistentGroupSnapshot(
          activeSession,
          currentGroup.groupKey,
          seq,
          requestedRosterKey,
          nextGroups,
          undefined,
          isStillCurrent,
        )
        if (outcome.status === 'aborted' || !isStillCurrent()) return
        if (outcome.status === 'ready') {
          attemptedSyncKeyRef.current = ''
          setSyncedRosterKey(requestedRosterKey)
          setOpenGroup({ group: outcome.group, identities: outcome.identities, revision: outcome.revision })
        } else if (outcome.status === 'closed') {
          attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
          setOpenGroup(null)
        } else {
          attemptedSyncKeyRef.current = `group:${activeSessionKey}|${currentGroup.groupKey}|${requestedRosterKey}`
          setSyncedRosterKey('')
          if (outcome.status === 'mismatch') {
            setError(failureText(new Error('CHARACTER_ID_REVISION_CONFLICT')))
          }
        }
      } else {
        attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
        setOpenGroup(null)
      }
    } catch (cause) {
      if (!isProjectSessionCurrent(activeSession)) return
      if (hadMutatingStep) {
        await useCharacterStore.getState().load(activeSession.projectPath, activeSession)
        if (!isProjectSessionCurrent(activeSession)) return
      }
      const failure = failureText(cause)
      if (errorCodeOf(cause) === 'CHARACTER_ID_REVISION_CONFLICT' || resolvedItemCount > 0) {
        const requestedRosterKey = currentRosterKey()
        attemptedSyncKeyRef.current = ''
        setSyncedRosterKey('')
        const nextGroups = await loadSummaries(seq, failure, requestedRosterKey)
        const isStillCurrent = () => isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq
        if (!isStillCurrent()) return
        try {
          const outcome = await readConsistentGroupSnapshot(
            activeSession,
            currentGroup.groupKey,
            seq,
            requestedRosterKey,
            nextGroups,
            undefined,
            isStillCurrent,
            failure,
          )
          if (outcome.status === 'aborted' || !isStillCurrent()) return
          if (outcome.status === 'closed') {
            setOpenGroup(prev => (prev?.group.groupKey === currentGroup.groupKey ? null : prev))
            attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
            setSyncedRosterKey(requestedRosterKey)
          } else if (outcome.status === 'ready') {
            setOpenGroup(prev => (
              prev && prev.group.groupKey === currentGroup.groupKey
                ? { group: outcome.group, identities: outcome.identities, revision: outcome.revision }
                : prev
            ))
            setSyncedRosterKey(requestedRosterKey)
          } else {
            attemptedSyncKeyRef.current = `group:${activeSessionKey}|${currentGroup.groupKey}|${requestedRosterKey}`
          }
        } catch (refreshCause) {
          if (isStillCurrent()) {
            attemptedSyncKeyRef.current = `group:${activeSessionKey}|${currentGroup.groupKey}|${requestedRosterKey}`
            setError(failureText(refreshCause))
          }
        }
      } else {
        const requestedRosterKey = currentRosterKey()
        attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
        setOpenGroup(null)
        await loadSummaries(seq, failure, requestedRosterKey)
      }
    } finally {
      resolvingGroupRef.current = false
      if (isProjectSessionCurrent(activeSession) && groupRequestSeqRef.current === seq) {
        setActionBusy(false)
      }
    }
  }

  const reload = useCallback(async () => {
    const activeSession = sessionRef.current
    if (!isProjectSessionCurrent(activeSession) || resolvingGroupRef.current) return
    const activeSessionKey = sessionKeyOf(activeSession)
    const current = openGroupRef.current
    const requestedRosterKey = currentRosterKey()
    if (!current) {
      attemptedSyncKeyRef.current = `list:${activeSessionKey}|${requestedRosterKey}`
      await loadSummaries(undefined, '', requestedRosterKey)
      return
    }
    attemptedSyncKeyRef.current = `group:${activeSessionKey}|${current.group.groupKey}|${requestedRosterKey}`
    await refreshOpenGroup(current.group.groupKey, requestedRosterKey)
  }, [loadSummaries, refreshOpenGroup])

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
