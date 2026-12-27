import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import type { StorySecret } from '../../../../shared/story-secrets'
import type { ChapterBlueprint } from '../../../../services/workflows/directory-workflow'
import type { GenerationTask } from '../../../../services/generation/generation-harness'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import { runBlueprintRipplePatch, runBlueprintSingleFieldPatch } from '../run-targeted-patch'

const PROJECT_PATH = 'C:\\novels\\ripple-roster-guard'
const SESSION = { projectId: 'ripple-roster-guard', leaseId: 'lease-ripple', projectPath: PROJECT_PATH }
const originalProject = useProjectStore.getState()
const originalLocale = useLocaleStore.getState()

const BLUEPRINTS: ChapterBlueprint[] = [
  {
    chapterNumber: 5,
    title: '雾港暗涌',
    role: '发展',
    purpose: '调查灯塔',
    keyEvents: '林岚夜探北塔',
    characters: ['林岚'],
    suspenseHook: '密室空无一人',
    startState: '',
    endState: '',
    mustAvoid: '',
    povCharacter: '林岚',
    userGuidance: '',
    notes: '',
    notesUpdatedAt: '',
  },
]

const ACTIVE_SELECTED_SECRET: StorySecret = {
  id: 'sec-selected',
  title: '守塔人密约',
  truth: '守塔人与黑潮会签有密约。',
  visibility: 'selected',
  knownByCharacterIds: ['c-guard', 'c-lin'],
  knownByFromChapter: { 'c-lin': 80 },
  revealChapter: 10,
  readerRevealedChapter: 10,
  revealedInFinalizedChapter: null,
}

function stubBridge(handlers: Record<string, (...args: unknown[]) => unknown>) {
  const sentTasks: GenerationTask[] = []
  const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'ripple-root', runId: 'ripple-run' }
  const runView = { handle, status: 'running', nonReplayable: false, artifacts: [] }
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'generation:begin' || channel === 'generation:read') return runView
    if (channel === 'generation:execute') {
      const task = (args[0] as { task: GenerationTask }).task
      sentTasks.push(task)
      return {
        outcome: {
          status: 'completed',
          content: JSON.stringify({ chapters: [], downstreamImpactWarning: null }),
          finishReason: 'stop',
          receipt: {
            attemptId: 'att-1',
            durationMs: 10,
            finishReason: 'stop',
            visibleArtifact: { artifactId: 'art-1', attemptId: 'att-1', revision: 1, textHash: 'hash' },
          },
        },
        run: runView,
      }
    }
    if (channel === 'generation:finish' || channel === 'generation:cancel') return runView
    const handler = handlers[channel]
    if (!handler) throw new Error(`unexpected ${channel}`)
    return handler(...args)
  })
  vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })
  return { invoke, sentTasks }
}

beforeEach(() => {
  vi.clearAllMocks()
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  setActiveProjectSessionContext(SESSION)
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      sessionLease: SESSION.leaseId,
      name: '雾港',
      path: PROJECT_PATH,
      novelConfig: {
        genre: '悬疑',
        coreOutline: '灯塔秘密',
        worldSetting: '雾港',
        globalGuidance: '',
        writingLanguage: 'zh-CN',
      },
    } as unknown as ProjectData,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject, true)
  useLocaleStore.setState(originalLocale, true)
})

describe('runBlueprintRipplePatch roster fail-closed guard and final sent messages', () => {
  const baseOptions = {
    projectKey: PROJECT_PATH,
    startChapter: 5,
    endChapter: 5,
    instruction: '微调冲突',
    allBlueprints: BLUEPRINTS,
    finalizedChapters: new Set<number>(),
    lockedChapters: new Set<number>(),
    lockedFields: new Set<never>(),
    modelId: 'model-plan',
  }

  const baseHandlers = {
    'skills:list-user': () => [],
    'skills:list-project': () => [],
    'fs:check-exists': () => false,
    'writing-skill:list-active': () => [],
    'db:character-continuity-preflight-nodes': () => [],
    'db:narrative-thread-list': () => [],
  }

  it('fails closed when roster IPC rejects or is not readable and an active selected secret with knowers exists in window', async () => {
    const rejected = stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => { throw new Error('SQLITE_BUSY') },
      'db:story-secrets-get': () => [ACTIVE_SELECTED_SECRET],
    })
    await expect(runBlueprintRipplePatch(baseOptions)).rejects.toThrow('角色名册读取失败，无法核对秘密归属。')
    expect(rejected.sentTasks).toHaveLength(0)

    const unreadable = stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => ({ status: 'legacy_repair_required', entries: [] }),
      'db:story-secrets-get': () => [ACTIVE_SELECTED_SECRET],
    })
    await expect(runBlueprintRipplePatch(baseOptions)).rejects.toThrow('角色名册读取失败，无法核对秘密归属。')
    expect(unreadable.sentTasks).toHaveLength(0)
  })

  it('succeeds when roster is unavailable but no active selected secret with knowers exists in window', async () => {
    const { sentTasks } = stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => { throw new Error('SQLITE_BUSY') },
      'db:story-secrets-get': () => [
        { ...ACTIVE_SELECTED_SECRET, id: 'sec-nobody', visibility: 'nobody', knownByCharacterIds: [], knownByFromChapter: undefined },
        { ...ACTIVE_SELECTED_SECRET, id: 'sec-empty', knownByCharacterIds: [], knownByFromChapter: undefined },
        {
          ...ACTIVE_SELECTED_SECRET,
          id: 'sec-revealed',
          title: '旧灯塔公开传闻',
          truth: '全港居民在第4章就已知晓旧灯塔失火真相。',
          revealChapter: 4,
          publiclyKnownFromChapter: 4,
        },
      ],
    })

    const result = await runBlueprintRipplePatch(baseOptions)
    expect(result.proposals).toEqual([])
    expect(sentTasks).toHaveLength(1)
    const userPayload = JSON.parse(sentTasks[0]!.messages[1]!.content) as { epistemicGuard?: string }
    expect(userPayload.epistemicGuard).toContain('守塔人密约')
    expect(userPayload.epistemicGuard).not.toContain('旧灯塔公开传闻')
    expect(userPayload.epistemicGuard).not.toContain('全港居民在第4章就已知晓旧灯塔失火真相')
  })

  it('sends resolved secret epistemicGuard and director-only future thread constraints in the actual LLM messages', async () => {
    const { sentTasks } = stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => ({
        status: 'ready',
        entries: [
          { characterId: 'c-guard', name: '老周', role: 'supporting', currentState: { location: '北塔' } },
          { characterId: 'c-lin', name: '林岚', role: 'protagonist', currentState: { location: '码头' } },
        ],
      }),
      'db:story-secrets-get': () => [ACTIVE_SELECTED_SECRET],
      'db:narrative-thread-list': () => [{
        id: 42,
        title: '师父正是灭门真凶',
        type: '暗线',
        status: 'planted',
        targetStartChapter: 80,
        targetEndChapter: 80,
        authorIntent: '第80章揭晓师父正是灭门惨案的幕后真凶。',
        dormantChapters: 25,
        overdue: false,
        events: [],
        createdAt: '',
        updatedAt: '',
      }],
    })

    await runBlueprintRipplePatch(baseOptions)
    expect(sentTasks).toHaveLength(1)
    const [systemMessage, userMessage] = sentTasks[0]!.messages
    expect(systemMessage?.role).toBe('system')
    expect(systemMessage?.content).toContain('epistemicGuard')
    expect(userMessage?.role).toBe('user')
    const payload = JSON.parse(userMessage!.content) as {
      epistemicGuard?: string
      characterSummaries: Array<{ name: string; role?: string; stateBeforeStartChapter?: string }>
    }
    expect(payload.epistemicGuard).toContain('<epistemic_forbidden_knowledge>')
    expect(payload.epistemicGuard).toContain('知情范围：老周、林岚（第 80 章起）')
    expect(payload.epistemicGuard).toContain('第 10 章仅向读者揭晓')
    expect(payload.epistemicGuard).not.toContain('c-guard')
    expect(payload.epistemicGuard).not.toContain('c-lin')
    expect(payload.epistemicGuard).toContain('<director_foreshadowing_only>')
    expect(payload.epistemicGuard).toContain('第80章揭晓师父正是灭门惨案的幕后真凶')
    expect(payload.characterSummaries).toEqual([
      { name: '林岚', role: 'protagonist', stateBeforeStartChapter: '位置：码头' },
      { name: '老周', role: 'supporting', stateBeforeStartChapter: '位置：北塔' },
    ])
  })

  it('prevents future chapter-30 character states and items from leaking into early chapter 10-14 patches', async () => {
    const earlyBlueprints: ChapterBlueprint[] = [10, 11, 12, 13, 14].map(chapterNumber => ({
      ...BLUEPRINTS[0]!,
      chapterNumber,
      title: `第${chapterNumber}章`,
      characters: ['林岚'],
    }))
    const { sentTasks } = stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => ({
        status: 'ready',
        entries: [
          {
            characterId: 'c-lin',
            name: '林岚',
            role: 'protagonist',
            currentState: {
              location: '第30章王城',
              keyItems: '第30章镇海印',
              recentEvents: '第30章大结局决战',
              updatedAtChapter: 30,
            },
          },
        ],
      }),
      'db:character-continuity-preflight-nodes': () => [
        {
          eventId: 'ev-8',
          subjectId: 'c-lin',
          subjectName: '林岚',
          aspect: 'keyItems',
          value: '铜钥匙',
          effectiveChapter: 8,
          provenance: { kind: 'derived', source: { draftId: 8, finalizationId: 'f-8', chapterNumber: 8, contentHash: 'h8' } },
          draftId: 8,
          seq: 1,
          quote: { text: '林岚收起铜钥匙。' },
          keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        },
        {
          eventId: 'ev-30',
          subjectId: 'c-lin',
          subjectName: '林岚',
          aspect: 'keyItems',
          value: '铜钥匙、第30章镇海印',
          effectiveChapter: 30,
          provenance: { kind: 'derived', source: { draftId: 30, finalizationId: 'f-30', chapterNumber: 30, contentHash: 'h30' } },
          draftId: 30,
          seq: 2,
          quote: { text: '林岚在第30章拿到镇海印。' },
          keyItemsDelta: [{ op: 'acquire', item: '第30章镇海印' }],
        },
      ],
      'db:story-secrets-get': () => [],
      'db:narrative-thread-list': () => [],
    })

    await runBlueprintRipplePatch({
      ...baseOptions,
      startChapter: 10,
      endChapter: 14,
      allBlueprints: earlyBlueprints,
    })

    expect(sentTasks).toHaveLength(1)
    const serialized = sentTasks[0]!.messages[1]!.content
    expect(serialized).toContain('铜钥匙')
    expect(serialized).not.toContain('第30章王城')
    expect(serialized).not.toContain('第30章镇海印')
    expect(serialized).not.toContain('第30章大结局决战')
  })

  it('runBlueprintSingleFieldPatch scopes prompt and parser strictly to one field and strips unaffected edits', async () => {
    const sentTasks: GenerationTask[] = []
    const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'single-root', runId: 'single-run' }
    const runView = { handle, status: 'running', nonReplayable: false, artifacts: [] }
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'generation:begin' || channel === 'generation:read') return runView
      if (channel === 'generation:execute') {
        const task = (args[0] as { task: GenerationTask }).task
        sentTasks.push(task)
        return {
          outcome: {
            status: 'completed',
            content: JSON.stringify({
              chapters: [{
                chapterNumber: 5,
                reason: '收紧冲突张力',
                patch: {
                  title: '不该被采纳的新标题',
                  keyEvents: '林岚夜探北塔时听见暗门合拢',
                },
              }],
              downstreamImpactWarning: null,
            }),
            finishReason: 'stop',
            receipt: {
              attemptId: 'att-single',
              durationMs: 10,
              finishReason: 'stop',
              visibleArtifact: { artifactId: 'art-single', attemptId: 'att-single', revision: 1, textHash: 'hash' },
            },
          },
          run: runView,
        }
      }
      if (channel === 'generation:finish' || channel === 'generation:cancel') return runView
      if (channel === 'db:character-roster-read') return { status: 'empty', entries: [] }
      if (channel === 'db:story-secrets-get') return []
      const handler = baseHandlers[channel as keyof typeof baseHandlers]
      if (!handler) throw new Error(`unexpected ${channel}`)
      return handler()
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })

    const patched = await runBlueprintSingleFieldPatch({
      projectKey: PROJECT_PATH,
      chapterNumber: 5,
      field: 'keyEvents',
      instruction: '增加暗门伏笔',
      allBlueprints: BLUEPRINTS,
      finalizedChapters: new Set(),
      modelId: 'model-plan',
    })

    expect(patched).toEqual({
      patchedText: '林岚夜探北塔时听见暗门合拢',
      summary: '收紧冲突张力',
    })
    const payload = JSON.parse(sentTasks[0]!.messages[1]!.content) as { targetField?: string; lockedFields: string[] }
    expect(payload.targetField).toBe('keyEvents')
    expect(payload.lockedFields).toContain('title')
    expect(payload.lockedFields).not.toContain('keyEvents')
  })

  it('preserves downstreamImpactWarning in single-field summaries for text and characters fields', async () => {
    const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'warn-root', runId: 'warn-run' }
    const runView = { handle, status: 'running', nonReplayable: false, artifacts: [] }
    let replyContent = ''
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'generation:begin' || channel === 'generation:read') return runView
      if (channel === 'generation:execute') {
        return {
          outcome: {
            status: 'completed',
            content: replyContent,
            finishReason: 'stop',
            receipt: {
              attemptId: 'att-warn',
              durationMs: 10,
              finishReason: 'stop',
              visibleArtifact: { artifactId: 'art-warn', attemptId: 'att-warn', revision: 1, textHash: 'hash' },
            },
          },
          run: runView,
        }
      }
      if (channel === 'generation:finish' || channel === 'generation:cancel') return runView
      if (channel === 'db:character-roster-read') return { status: 'empty', entries: [] }
      if (channel === 'db:story-secrets-get') return []
      const handler = baseHandlers[channel as keyof typeof baseHandlers]
      if (!handler) throw new Error(`unexpected ${channel}`)
      return handler()
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })

    replyContent = JSON.stringify({
      chapters: [{
        chapterNumber: 5,
        reason: '收束章节尾声',
        patch: { endState: '林岚暂离灯塔' },
      }],
      downstreamImpactWarning: '第6章开场衔接需同步核对',
    })
    const textPatch = await runBlueprintSingleFieldPatch({
      projectKey: PROJECT_PATH,
      chapterNumber: 5,
      field: 'endState',
      instruction: '改写收束状态',
      allBlueprints: BLUEPRINTS,
      finalizedChapters: new Set(),
      modelId: 'model-plan',
    })
    expect(textPatch.summary).toContain('收束章节尾声')
    expect(textPatch.summary).toContain('第6章开场衔接需同步核对')

    replyContent = JSON.stringify({
      chapters: [{
        chapterNumber: 5,
        reason: '补入目击配角',
        patch: { characters: ['林岚', '老周'] },
      }],
      downstreamImpactWarning: '后续章节出场人物需复核',
    })
    const castPatch = await runBlueprintSingleFieldPatch({
      projectKey: PROJECT_PATH,
      chapterNumber: 5,
      field: 'characters',
      instruction: '加入老周',
      allBlueprints: BLUEPRINTS,
      finalizedChapters: new Set(),
      modelId: 'model-plan',
    })
    expect(castPatch.patchedCharacters).toEqual(['林岚', '老周'])
    expect(castPatch.summary).toContain('补入目击配角')
    expect(castPatch.summary).toContain('后续章节出场人物需复核')
  })
})
