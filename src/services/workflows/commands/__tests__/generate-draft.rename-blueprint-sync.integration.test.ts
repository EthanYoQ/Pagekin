import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { preparedWithoutKnowledge } from '../../../../../test/helpers/prepared-draft'
import { openCanonicalProjectFixture } from '../../../../../test/helpers/canonical-project-fixture'
import { closeProjectDatabase, getProjectDb } from '../../../../../electron/database'
import { BlueprintRepository } from '../../../../../electron/repositories/blueprint-repository'
import {
  CharacterRosterRepository,
  commitCharacterIdentities,
  refreshCharacterIdentityProjection,
} from '../../../../../electron/repositories/character-roster-repository'
import { ProjectCoreRepository } from '../../../../../electron/repositories/project-core-repository'
import { SummaryRepository } from '../../../../../electron/repositories/summary-repository'
import { commitAuthorCharacterRoster } from '../../../../../electron/services/character-roster-author'
import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import type { WorkflowContext } from '../../../../stores/workflow-store'
import { GenerateDraftCommand } from '../generate-draft.command'

const db = () => getProjectDb()!

let projectPath = ''
let luId = ''

function seedCharacter(name: string, role: 'protagonist' | 'supporting', notes: string): string {
  const rev = db().prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
  return commitCharacterIdentities(db(), {
    approval: {
      operationId: `seed-${name}`,
      expectedRevision: rev,
      action: 'author-edit',
      source: { kind: 'author', source: { projectId: 'rename-draft', epoch: 'lease', sourceId: 'seed', revision: rev, contentHash: 'a'.repeat(64) } },
    },
    creations: [{ selectionKey: name, fields: { name, role, notes } }],
    changes: [],
    retireIds: [],
    relationships: [],
    resolutions: [],
  }, () => true).created[0]!.characterId
}

beforeEach(() => {
  const cache = path.resolve('.runtime/.cache/b22-1570-draft-tests')
  fs.mkdirSync(cache, { recursive: true })
  projectPath = fs.mkdtempSync(path.join(cache, 'case-'))
  openCanonicalProjectFixture(projectPath)
  db().prepare("INSERT OR IGNORE INTO project_core (id, project_name, writing_language) VALUES ('main', '盐港旧事', 'zh-CN')").run()
  luId = seedCharacter('陆九', 'protagonist', '巡夜人档案标记')
  seedCharacter('沈青', 'supporting', '南堤医者档案标记')
  db().transaction(() => refreshCharacterIdentityProjection(db()))()

  BlueprintRepository.upsert({
    chapterNumber: 1,
    title: '夜访码头',
    role: 'opening',
    purpose: '两人雨夜接头',
    keyEvents: '码头对峙',
    characters: ['沈青', '陆九'],
    suspenseHook: '半张船票',
    userGuidance: '',
    startState: '',
    endState: '',
    mustAvoid: '',
    povCharacter: '陆九',
    notes: '',
    notesUpdatedAt: '',
  }, db())

  vi.stubGlobal('window', {
    aiNovelAPI: {
      on: vi.fn(() => () => {}),
      invoke: async (channel: string, ...args: unknown[]) => {
        switch (channel) {
          case 'prompt:load-global': return { templates: [], diagnostics: [] }
          case 'fs:check-exists': return false
          case 'fs:list-dir': return []
          case 'db:draft-get-latest': return null
          case 'db:blueprint-get-all': return BlueprintRepository.getAll(db())
          case 'db:blueprint-get': return BlueprintRepository.getByChapter(Number(args[0]))
          case 'db:narrative-thread-list-relevant': return []
          case 'db:story-secrets-get': return []
          case 'db:project-core-get': return ProjectCoreRepository.get(db())
          case 'db:continuity-list-before': return SummaryRepository.listFinalizedContinuityBefore(Number(args[0]))
          case 'db:continuity-read-source': return SummaryRepository.readFinalizedSource(Number(args[0]))
          case 'db:draft-get-finalized': return null
          case 'generation:prepare-draft-context': return preparedWithoutKnowledge()
          case 'db:character-roster-read': return CharacterRosterRepository.read(db())
          case 'db:character-continuity-nodes': return SummaryRepository.readContinuityNodesForWriting(args[0] as string[], db())
          default: throw new Error(`unexpected IPC: ${channel}`)
        }
      },
    },
  })
  useLLMStore.setState({ defaultModelId: 'test-model' })
})

afterEach(() => {
  closeProjectDatabase()
  fs.rmSync(projectPath, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ models: [], stageModelIds: {}, defaultModelId: null })
})

describe('角色改名后新建草稿提示词直接带入同步后的蓝图新名', () => {
  it('改名提交后读取第 1 章蓝图并进入写稿提示词，出场人物、视角人物与角色档案均使用新名', async () => {
    const current = CharacterRosterRepository.read(db())
    const entries = structuredClone(current.entries)
    entries.find(entry => entry.characterId === luId)!.name = '陆沉'
    commitAuthorCharacterRoster(db(), {
      operationId: 'rename-lujiu-to-luchen',
      schemaVersion: 1,
      intent: 'manual_edit',
      expectedRevision: current.revision,
      expectedIdentityRevision: current.identityRevision,
      entries,
    }, { projectId: 'rename-draft', epoch: 'lease' }, () => {})

    const blueprint = BlueprintRepository.getByChapter(1)!
    expect(blueprint.characters).toEqual(['沈青', '陆沉'])
    expect(blueprint.povCharacter).toBe('陆沉')

    let capturedPrompt = ''
    const dependencies = {
      createRuntime: async () => ({
        execute: async (operation: (scope: { session: unknown }) => Promise<unknown>) => operation({
          session: {
            budget: {},
            complete: async (task: { messages: Array<{ role: string; content: string }> }) => {
              capturedPrompt = task.messages.map(message => message.content).join('\n')
              throw new Error('PROMPT_CAPTURED')
            },
          },
        }),
        close: async () => {},
      }),
    }

    useProjectStore.setState({
      currentProject: {
        id: 'rename-draft',
        sessionLease: 'lease',
        name: '盐港旧事',
        path: projectPath,
        novelConfig: { writingLanguage: 'zh-CN', wordsPerChapter: 3000 },
      } as never,
    })
    const context = {
      runId: 'draft-run-1',
      projectPath,
      projectSession: { projectId: 'rename-draft', leaseId: 'lease', projectPath },
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      writingSkills: {},
      data: {},
      cancelled: false,
    } as WorkflowContext

    await expect(new GenerateDraftCommand({
      projectPath,
      chapterNumber: blueprint.chapterNumber,
      title: blueprint.title,
      role: blueprint.role,
      purpose: blueprint.purpose,
      keyEvents: blueprint.keyEvents,
      characters: blueprint.characters,
      suspenseHook: blueprint.suspenseHook,
      userGuidance: blueprint.userGuidance,
      povCharacter: blueprint.povCharacter,
      wordsTarget: 1000,
    }, { dependencies: dependencies as never }).execute({
      step: {},
      context,
      callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn(), replaceText: vi.fn() },
    })).rejects.toThrow('PROMPT_CAPTURED')

    expect(capturedPrompt).toContain('"陆沉"')
    expect(capturedPrompt).toContain('陆沉')
    expect(capturedPrompt).toContain('巡夜人档案标记')
    expect(capturedPrompt).not.toContain('陆九')
  })
})
