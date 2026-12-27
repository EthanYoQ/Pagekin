import { ignoreFailure } from '../../../shared/ignore-failure'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { displayedErrorMessage, errorCodeOf } from '../../../i18n/app-errors'
import {
  releaseShownContinuityCheck, pendingContinuityCheck, readContinuityReport, readLatestContinuityReport, runContinuityCheck,
  type ContinuityCheckOutcome, type ContinuityReport,
} from '../../../services/blueprint-continuity-check'
import { exemptionChapter, saveFindingExemption, type ExemptionScope } from '../../../services/consistency-preflight'
import { ipc } from '../../../services/ipc-client'
import type { ChapterBlueprint } from '../../../services/workflows/directory-workflow'
import {
  buildEpistemicCheckNodes, continuityFindingKey, isChapterAsChecked, isEpistemicCheckNode, selectContinuityCheckScope,
  type ContinuityCheckNode, type ContinuityCheckPoint,
} from '../../../shared/blueprint-continuity-check'
import { isAiFindingCoveredByStateFindings } from '../../../shared/blueprint-state-check'
import type { BlueprintStateCoverage } from './use-blueprint-continuity-notice'
import type { ContinuityNode } from '../../../shared/character-continuity'
import { exemptedFactKeys, type ConsistencyExemption } from '../../../shared/consistency-preflight'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { globalEventBus } from '../../../shared/event-bus'
import { routeStageModel } from '../../../shared/model-stage-routing'
import type { NarrativeThreadView } from '../../../shared/narrative-thread'
import { validateStorySecrets, type EpistemicCharacterRef, type StorySecret } from '../../../shared/story-secrets'
import { resolveWritingLanguage } from '../../../shared/writing-language'
import { useLLMStore } from '../../../stores/llm-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { toast } from '../../ui/Toast'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'
import { afterBlueprintFirstFrame } from '../../editor/use-chapter-blueprints'

type CheckStatus =
  | { kind: 'idle' | 'running' | 'done' | 'changed' | 'unreadable' | 'no-timeline' }
  | { kind: 'failed'; message: string }

export interface AiFinding {
  stableFactKey: string
  chapterNumber: number
  points: ContinuityCheckPoint[]
  basis: ContinuityCheckNode[]
}

interface Exempted { session: ProjectSessionContext; finding: AiFinding; scope: ExemptionScope }

function sessionFor(projectKey: string) {
  const session = captureProjectSession(useProjectStore.getState().currentProject)
  return session && isProjectSessionPath(session, projectKey) ? session : null
}

function sameCheckNode(left: ContinuityCheckNode | undefined, right: ContinuityCheckNode | undefined): boolean {
  if (!left || !right) return false
  return left.eventId === right.eventId
    && left.subjectName === right.subjectName
    && left.aspect === right.aspect
    && left.targetName === right.targetName
    && left.value === right.value
    && left.fromChapter === right.fromChapter
    && left.untilChapter === right.untilChapter
}

function sameCheckNodeList(
  current: ReadonlyMap<string, ContinuityCheckNode> | null,
  expected: readonly ContinuityCheckNode[],
): boolean | null {
  if (current === null) return null
  if (current.size !== expected.length) return false
  return expected.every(node => sameCheckNode(current.get(node.eventId), node))
}

export function useBlueprintAiCheck(
  projectKey: string,
  blueprints: readonly ChapterBlueprint[],
  stateCoverage?: BlueprintStateCoverage,
) {
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const writingLanguage = useProjectStore(s => resolveWritingLanguage(s.currentProject?.novelConfig.writingLanguage))
  const [status, setStatus] = useState<CheckStatus>(() => {
    const session = sessionFor(projectKey)
    return session && pendingContinuityCheck(session) ? { kind: 'running' } : { kind: 'idle' }
  })
  const [report, setReport] = useState<ContinuityReport | null>(null)
  const [exemptions, setExemptions] = useState<ConsistencyExemption[]>([])
  const [timeline, setTimeline] = useState<ContinuityNode[] | null>(null)
  const [storySecrets, setStorySecrets] = useState<StorySecret[] | null>(null)
  const [threads, setThreads] = useState<NarrativeThreadView[] | null>(null)
  const [characters, setCharacters] = useState<EpistemicCharacterRef[] | null>(null)
  const [exempted, setExempted] = useState<Exempted | null>(null)
  const [busy, setBusy] = useState(false)
  const checked = useRef(false)
  const reportReads = useRef(new LatestRequestGate())
  const epistemicReads = useRef(new LatestRequestGate())
  const shownRun = useRef<ContinuityReport['handle'] | null>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => { shownRun.current = report?.handle ?? null }, [report])

  const currentSession = useCallback(() => sessionFor(projectKey), [projectKey])

  const readTimeline = useCallback(async (session: ProjectSessionContext) => {
    const nodes = await ipc.invokeWithProjectSession(session, 'db:character-continuity-preflight-nodes', session.projectPath)
    if (isProjectSessionCurrent(session)) setTimeline(nodes)
  }, [])

  const readEpistemicSources = useCallback(async (session: ProjectSessionContext, applies: () => boolean) => {
    const request = epistemicReads.current.begin()
    const [rawSecrets, loadedThreads, loadedRoster] = await Promise.all([
      ignoreFailure('story secrets unavailable for continuity staleness check', async () =>
        validateStorySecrets(await ipc.invokeWithProjectSession(session, 'db:story-secrets-get', session.projectPath))),
      ignoreFailure('narrative threads unavailable for continuity staleness check', () =>
        ipc.invokeWithProjectSession(session, 'db:narrative-thread-list', session.projectPath)),
      ignoreFailure('character roster unavailable for continuity staleness check', () =>
        ipc.invokeWithProjectSession(session, 'db:character-roster-read', session.projectPath)),
    ])
    if (!applies() || !epistemicReads.current.isLatest(request)) return
    setStorySecrets(rawSecrets ?? null)
    setThreads(Array.isArray(loadedThreads) ? loadedThreads : null)
    if (!loadedRoster) {
      setCharacters(null)
    } else if (loadedRoster.status === 'ready' || loadedRoster.status === 'empty') {
      setCharacters(loadedRoster.entries)
    } else {
      setCharacters([])
    }
  }, [])

  const recoverLatest = useCallback((session: ProjectSessionContext, applies: () => boolean, keepShown: boolean) => {
    const request = reportReads.current.begin()
    void ignoreFailure('latest continuity report unavailable', () =>
      readLatestContinuityReport(session)
        .then(async latest => {
          const shown = keepShown ? shownRun.current : null
          const next = shown && shown.runId !== latest?.handle.runId ? await readContinuityReport(session, shown) : latest
          if (applies() && reportReads.current.isLatest(request) && !checked.current) setReport(next)
        }))
  }, [])

  useEffect(() => globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
    const session = currentSession()
    if (!session || !isProjectSessionCurrent(projectSession)) return
    const isActive = () => mounted.current && isProjectSessionCurrent(session)
    if (resources.some(kind => kind === 'drafts' || kind === 'characterCards' || kind === 'all'))
      void ignoreFailure('continuity timeline refresh failed', () => readTimeline(session))
    if (resources.some(kind => kind === 'storySecrets' || kind === 'characterCards' || kind === 'drafts' || kind === 'all'))
      void readEpistemicSources(session, isActive)
    if (!checked.current && resources.some(kind => kind === 'blueprints' || kind === 'all'))
      recoverLatest(session, isActive, true)
  }), [currentSession, readEpistemicSources, readTimeline, recoverLatest])

  const readExemptions = useCallback(async (session: ProjectSessionContext) => {
    const list = await ipc.invokeWithProjectSession(session, 'db:consistency-exemption-list', session.projectPath)
    if (isProjectSessionCurrent(session)) setExemptions(list)
  }, [])

  const follow = useCallback((session: ProjectSessionContext, pending: Promise<ContinuityCheckOutcome>) => {
    const { text } = useLocaleStore.getState()
    const shown = () => {
      if (!mounted.current || !isProjectSessionCurrent(session)) return false
      releaseShownContinuityCheck(session, pending)
      return true
    }
    return pending.then(async outcome => {
      if (outcome.status === 'checked' && mounted.current)
        await Promise.allSettled([
          ignoreFailure('post-check exemptions refresh failed', () => readExemptions(session)),
          ignoreFailure('post-check timeline refresh failed', () => readTimeline(session)),
          readEpistemicSources(session, () => mounted.current && isProjectSessionCurrent(session)),
        ])
      if (!shown()) return
      if (outcome.status === 'checked') {
        checked.current = true
        setReport(outcome.report)
        setStatus({ kind: 'done' })
      } else {
        setStatus({ kind: outcome.status })
      }
    }, (error: unknown) => {
      if (!shown()) return
      const code = errorCodeOf(error)
      const fallback = text('蓝图没有改动。这次没查成，再点一次“AI 检查”。', 'Your blueprints are unchanged. The check did not finish. Choose AI check again.', 'ブループリントは元のままです。チェックできなかったため、もう一度「AIチェック」を選んでください。')
      setStatus({ kind: 'failed', message: code === 'GENERATION_GRAPH_BLUEPRINT_REQUIRED'
        ? text('没有还没定稿的章节要检查。', 'Every chapter is finalized, so there is nothing to check.', 'チェック対象の未定稿の章はありません。')
        : displayedErrorMessage(currentInterfaceLocale(), error, fallback) })
    })
  }, [readEpistemicSources, readExemptions, readTimeline])

  useEffect(() => {
    const session = currentSession()
    if (!session) return
    let active = true
    const applies = () => active && isProjectSessionCurrent(session)
    const pending = pendingContinuityCheck(session)
    if (pending) void follow(session, pending)
    const cancelDeferred = afterBlueprintFirstFrame(session, () => {
      if (!applies()) return
      void ignoreFailure('continuity timeline nodes unavailable', () =>
        ipc.invokeWithProjectSession(session, 'db:character-continuity-preflight-nodes', session.projectPath)
          .then(nodes => { if (applies()) setTimeline(nodes) }))
      void ignoreFailure('continuity exemptions unavailable', () =>
        ipc.invokeWithProjectSession(session, 'db:consistency-exemption-list', session.projectPath)
          .then(list => { if (applies()) setExemptions(list) }))
      void readEpistemicSources(session, applies)
      recoverLatest(session, applies, false)
    })
    return () => { active = false; cancelDeferred() }
  }, [currentSession, sessionLease, follow, readEpistemicSources, recoverLatest])

  const run = async () => {
    const session = currentSession()
    const { text } = useLocaleStore.getState()
    if (!session) return
    const modelId = routeStageModel('planning', useLLMStore.getState()).modelId
    if (!modelId) {
      setStatus({ kind: 'failed', message: text('蓝图没有改动。还没有能用的模型，到“分工模型”选一个，再点“AI 检查”。', 'Your blueprints are unchanged. No model is available. Pick one in Model roles, then choose AI check again.', 'ブループリントは元のままです。使えるモデルがないため、「工程別モデル」でモデルを選んでから「AIチェック」を選んでください。') })
      return
    }
    setStatus({ kind: 'running' })
    await follow(session, runContinuityCheck(session, modelId))
  }

  const unchanged = useMemo(() => {
    const current = new Map(blueprints.map(blueprint => [blueprint.chapterNumber, blueprint]))
    return (chapter: number) => {
      const checkedChapter = report?.chapters.get(chapter)
      return checkedChapter !== undefined && isChapterAsChecked(checkedChapter, current.get(chapter))
    }
  }, [report, blueprints])

  const currentSecretNodes = useMemo(() => {
    if (!report || storySecrets === null) return null
    const needsRosterLookup = storySecrets.some(
      secret => secret.visibility === 'selected' && secret.knownByCharacterIds.length > 0,
    )
    if (needsRosterLookup && characters === null) return null
    const checkedChapters = [...report.chapters.values()]
    const nodes = buildEpistemicCheckNodes(
      checkedChapters,
      { secrets: storySecrets, characters: characters ?? [] },
      report.writingLanguage ?? writingLanguage,
    )
    return new Map(nodes.map(node => [node.eventId, node]))
  }, [report, storySecrets, characters, writingLanguage])

  const currentThreadNodes = useMemo(() => {
    if (!report || threads === null) return null
    const nodes = buildEpistemicCheckNodes(
      [],
      { threads },
      report.writingLanguage ?? writingLanguage,
    )
    return new Map(nodes.map(node => [node.eventId, node]))
  }, [report, threads, writingLanguage])

  const stale = useMemo(() => {
    if (!report) return true
    const checkedChapters = [...report.chapters.values()].map(chapter => ({ ...chapter, notesUpdatedAt: '' }))
    const reportTimelineNodes = [...report.nodes.values()].filter(node => !isEpistemicCheckNode(node))
    const timelineUnchanged = timeline === null ? null
      : JSON.stringify(selectContinuityCheckScope(checkedChapters, timeline, Infinity).nodes) === JSON.stringify(reportTimelineNodes)
    if (timelineUnchanged === false) return true
    const reportSecretNodes = [...report.nodes.values()].filter(node => node.aspect === 'story_secret')
    const secretsUnchanged = sameCheckNodeList(currentSecretNodes, reportSecretNodes)
    if (secretsUnchanged === false) return true
    const reportThreadNodes = [...report.nodes.values()].filter(node => node.aspect === 'narrative_thread')
    const threadsUnchanged = sameCheckNodeList(currentThreadNodes, reportThreadNodes)
    if (threadsUnchanged === false) return true
    const sourcesUnknown = timelineUnchanged === null || secretsUnchanged === null || threadsUnchanged === null
    return report.sourceStatus === 'conflict' && (sourcesUnknown || [...report.chapters.keys()].every(unchanged))
  }, [report, timeline, currentSecretNodes, currentThreadNodes, unchanged])

  const { findings, coveredChapters, hadStaleCitedNode } = useMemo(() => {
    if (!report || stale) {
      return { findings: [] as AiFinding[], coveredChapters: [] as number[], hadStaleCitedNode: false }
    }
    const shown: AiFinding[] = []
    const covered = new Set<number>()
    let citedStale = false
    const isCitedNodeCurrent = (eventId: string): boolean => {
      if (eventId.startsWith('bp:')) {
        const bpChapter = Number(eventId.slice(3))
        return Number.isSafeInteger(bpChapter) && unchanged(bpChapter)
      }
      if (eventId.startsWith('secret:')) {
        if (currentSecretNodes === null) return false
        return sameCheckNode(currentSecretNodes.get(eventId), report.nodes.get(eventId))
      }
      if (eventId.startsWith('thread:')) {
        if (currentThreadNodes === null) return false
        return sameCheckNode(currentThreadNodes.get(eventId), report.nodes.get(eventId))
      }
      return true
    }
    for (const finding of report.result.findings) {
      const stableFactKey = continuityFindingKey(finding.eventIds)
      if (!unchanged(finding.chapterNumber)) continue
      if (finding.eventIds.some(eventId => !isCitedNodeCurrent(eventId))) {
        citedStale = true
        continue
      }
      if (exemptedFactKeys(exemptions, finding.chapterNumber).has(stableFactKey)) continue
      const chapterCovered = stateCoverage?.coveredByChapter.get(finding.chapterNumber) ?? []
      if (isAiFindingCoveredByStateFindings(finding.eventIds, chapterCovered)) {
        const chapterVisible = stateCoverage?.visibleByChapter.get(finding.chapterNumber) ?? []
        if (isAiFindingCoveredByStateFindings(finding.eventIds, chapterVisible)) covered.add(finding.chapterNumber)
        continue
      }
      shown.push({
        stableFactKey,
        chapterNumber: finding.chapterNumber,
        points: finding.points,
        basis: finding.eventIds.map(id => report.nodes.get(id)!),
      })
    }
    return {
      findings: shown,
      coveredChapters: [...covered].sort((left, right) => left - right),
      hadStaleCitedNode: citedStale,
    }
  }, [report, stale, unchanged, currentSecretNodes, currentThreadNodes, exemptions, stateCoverage])

  const exempt = async (finding: AiFinding, scope: ExemptionScope) => {
    const session = currentSession()
    if (!session || busy) return
    const { text } = useLocaleStore.getState()
    setBusy(true)
    try {
      const saved = await saveFindingExemption(session, finding, scope, text).catch(() => null)
      if (!saved?.success) { toast.error(text('没记下，提示还在。再点一次试试。', 'Not saved. The reminder stays. Try again.', '記録できず、引き続き表示されます。もう一度お試しください。')); return }
      setExempted({ session, finding, scope })
      await ignoreFailure('exemptions unavailable after save', () => readExemptions(session))
    } finally { setBusy(false) }
  }

  const undo = async () => {
    if (!exempted || busy) return
    const { session, finding, scope } = exempted
    setBusy(true)
    try {
      const revoked = await ipc.invokeWithProjectSession(session, 'db:consistency-exemption-revoke', finding.stableFactKey,
        exemptionChapter(finding, scope), session.projectPath).catch(() => null)
      if (!revoked?.success) {
        toast.error(useLocaleStore.getState().text('没撤销，这条还是不提示。再点一次试试。', 'Not undone. This stays dismissed. Try again.', '取り消せなかったため、引き続き表示されません。もう一度お試しください。'))
        return
      }
      setExempted(null)
      await ignoreFailure('exemptions unavailable after revocation', () => readExemptions(session))
    } finally { setBusy(false) }
  }

  const chapterFindings = (chapterNumber: number) => findings.filter(finding => finding.chapterNumber === chapterNumber)
  const epistemicUnverified = report !== null && (currentSecretNodes === null || currentThreadNodes === null)
  const hiddenBecauseStale = report !== null && (stale || hadStaleCitedNode || ![...report.chapters.keys()].every(unchanged))
  const quiet = status.kind === 'done'
    && report !== null
    && !stale
    && !hadStaleCitedNode
    && currentSecretNodes !== null
    && currentThreadNodes !== null
    && [...report.chapters.keys()].every(unchanged)
    && findings.length === 0
    && coveredChapters.length === 0

  return {
    status, busy, findings, coveredChapters, chapterFindings, exempt, undo,
    checkedThroughChapter: report?.result.checkedThroughChapter ?? null,
    quiet,
    stale: hiddenBecauseStale,
    epistemicUnverified,
    droppedFindings: report && !stale ? report.result.droppedFindings : 0,
    exempted: (chapterNumber: number | undefined) => exempted && exempted.finding.chapterNumber === chapterNumber && isProjectSessionCurrent(exempted.session) ? exempted : null,
    clearExempted: useCallback(() => setExempted(null), []),
    run,
  }
}

export type BlueprintAiCheck = ReturnType<typeof useBlueprintAiCheck>
