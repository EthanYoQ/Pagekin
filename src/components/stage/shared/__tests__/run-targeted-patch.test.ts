import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import type { StorySecret } from '../../../../shared/story-secrets'
import type { ChapterBlueprint } from '../../../../services/workflows/directory-workflow'
import { BlueprintRipplePatchCommand } from '../../../../services/workflows/commands/blueprint-ripple-patch.command'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import { runBlueprintRipplePatch } from '../run-targeted-patch'

vi.mock('../../../../services/workflows/commands/blueprint-ripple-patch.command', () => ({
  BlueprintRipplePatchCommand: vi.fn(),
}))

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
  knownByCharacterIds: ['c-guard'],
  revealChapter: 10,
  revealedInFinalizedChapter: null,
}

function stubBridge(handlers: Record<string, (...args: unknown[]) => unknown>) {
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    const handler = handlers[channel]
    if (!handler) throw new Error(`unexpected ${channel}`)
    return handler(...args)
  })
  vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })
  return invoke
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
  vi.mocked(BlueprintRipplePatchCommand).mockImplementation(function () {
    return {
      execute: async () => ({
        proposals: [],
        droppedChapters: 0,
        invalidFieldsDropped: 0,
        downstreamImpactWarning: null,
      }),
    }
  } as never)
})

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject, true)
  useLocaleStore.setState(originalLocale, true)
})

describe('runBlueprintRipplePatch roster fail-closed guard', () => {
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
    stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => { throw new Error('SQLITE_BUSY') },
      'db:story-secrets-get': () => [ACTIVE_SELECTED_SECRET],
    })
    await expect(runBlueprintRipplePatch(baseOptions)).rejects.toThrow('角色名册读取失败，无法核对秘密归属。')
    expect(BlueprintRipplePatchCommand).not.toHaveBeenCalled()

    stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => ({ status: 'legacy_repair_required', entries: [] }),
      'db:story-secrets-get': () => [ACTIVE_SELECTED_SECRET],
    })
    await expect(runBlueprintRipplePatch(baseOptions)).rejects.toThrow('角色名册读取失败，无法核对秘密归属。')
    expect(BlueprintRipplePatchCommand).not.toHaveBeenCalled()
  })

  it('succeeds when roster is unavailable but no active selected secret with knowers exists in window', async () => {
    stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => { throw new Error('SQLITE_BUSY') },
      'db:story-secrets-get': () => [
        { ...ACTIVE_SELECTED_SECRET, id: 'sec-nobody', visibility: 'nobody', knownByCharacterIds: [] },
        { ...ACTIVE_SELECTED_SECRET, id: 'sec-empty', knownByCharacterIds: [] },
        { ...ACTIVE_SELECTED_SECRET, id: 'sec-revealed', revealChapter: 4 },
      ],
    })

    const result = await runBlueprintRipplePatch(baseOptions)
    expect(result.proposals).toEqual([])
    expect(BlueprintRipplePatchCommand).toHaveBeenCalledTimes(1)
  })

  it('resolves character names from db:character-roster-read when roster is ready', async () => {
    stubBridge({
      ...baseHandlers,
      'db:character-roster-read': () => ({
        status: 'ready',
        entries: [{ characterId: 'c-guard', name: '老周', role: 'supporting', currentState: { location: '北塔' } }],
      }),
      'db:story-secrets-get': () => [ACTIVE_SELECTED_SECRET],
    })

    await runBlueprintRipplePatch(baseOptions)
    expect(BlueprintRipplePatchCommand).toHaveBeenCalledTimes(1)
    const params = vi.mocked(BlueprintRipplePatchCommand).mock.calls[0]![0]
    expect(params.epistemicGuard).toContain('知情范围：老周')
    expect(params.epistemicGuard).not.toContain('c-guard')
    expect(params.characterSummaries).toEqual([{ name: '老周', role: 'supporting', currentState: '北塔' }])
  })
})
