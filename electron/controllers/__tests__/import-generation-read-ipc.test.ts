import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GenerationOwnerChannels } from '../../../src/shared/generation-owner-contract'
import type { ImportGenerationChannels, ImportGenerationSlot } from '../../../src/shared/import-generation'
import { createImportRunChapterBatchCheckpointId } from '../../../src/shared/import-run'
import type { ModelProfile, ProjectSessionContext } from '../../../src/shared/ipc-channels'

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>
const mocks = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), globalRoot: '' }))
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) } }))
vi.mock('../../services/app-data-locator', async importOriginal => ({ ...await importOriginal<typeof import('../../services/app-data-locator')>(), getGlobalDataRoot: () => mocks.globalRoot }))
vi.mock('../kb-controller', () => ({ getEmbeddingConfig: () => null, getRerankConfig: () => ({ kind: 'none', reason: 'not-configured' }) }))

import { registerGenerationController } from '../generation-controller'
import { createProjectDatabase, initProjectDatabase, closeProjectDatabase, getProjectDb } from '../../database'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import { ModelExecutionLeaseRegistry } from '../../services/model-execution-lease'
import { projectAccess } from '../../services/project-access'

const smallModel: ModelProfile = {
  id: 'small-model',
  name: '小上限模型',
  provider: 'openai',
  protocol: 'openai',
  modelName: 'gpt-4.1',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'synthetic-only',
  maxTokens: 2048,
  temperature: 0.7,
  purposes: ['generation'],
  capabilities: { contextWindowTokens: 32768, maxOutputTokens: 2048, reasoning: false, structuredOutput: true, usage: true },
}
const largeModel: ModelProfile = {
  ...smallModel,
  id: 'large-model',
  name: '大上限模型',
  maxTokens: 8192,
  capabilities: { contextWindowTokens: 131072, maxOutputTokens: 8192, reasoning: false, structuredOutput: true, usage: true },
}

const sender = { isDestroyed: () => false, send: vi.fn() }
let root = ''
let session: ProjectSessionContext
let models: ModelProfile[] = [smallModel, largeModel]

type Channels = GenerationOwnerChannels & ImportGenerationChannels
function invoke<C extends keyof Channels>(channel: C, ...args: Channels[C]['args']) {
  return mocks.handlers.get(channel)!({ sender }, ...args, { ...session }) as Promise<Channels[C]['return']>
}

beforeEach(() => {
  models = [structuredClone(smallModel), structuredClone(largeModel)]
  const loadModel = (id: string) => models.find(item => item.id === id) ?? null
  mocks.handlers.clear()
  registerGenerationController({
    modelExecutionLeases: new ModelExecutionLeaseRegistry({ loadModel }),
    loadModel,
    rememberContextWindow: () => {},
  })
  const cache = path.resolve('.runtime/.cache/import-read-ipc')
  fs.mkdirSync(cache, { recursive: true })
  root = fs.mkdtempSync(path.join(cache, 'ipc-'))
  mocks.globalRoot = path.join(root, 'global')
  fs.mkdirSync(mocks.globalRoot)
  const project = projectAccess.createProject(root, '控制器导入测试')
  createProjectDatabase(project.rootPath)
  initProjectDatabase(project.rootPath)
  getProjectDb()!.exec("INSERT INTO project_core(id,project_name,global_guidance) VALUES('main','控制器导入测试','保持原文')")
  const lease = projectAccess.beginSession(project)
  session = { projectId: project.projectId, projectPath: project.rootPath, leaseId: lease.leaseId }
})

afterEach(() => {
  closeProjectDatabase()
  projectAccess.invalidateCurrentSession()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

it('import-generation:read IPC 透传 preferredModelId 解除未发请求空槽锁定，不传时向后兼容', async () => {
  const body = '第一章 海港\r\n林岚推开灯塔石门。'
  const chapter = {
    number: 1,
    title: '海港',
    content: body,
    contentSize: Buffer.byteLength(body),
    contentFingerprint: createHash('sha256').update(body).digest('hex'),
  }
  ImportRunRepository.prepare({
    runId: 'ipc-import-run',
    purpose: 'reference',
    sourceFingerprint: 'a'.repeat(64),
    locale: 'zh-CN',
    sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: chapter.contentSize }],
    chapters: [chapter],
  }, { allowLegacy: true })
  getProjectDb()!.prepare("UPDATE import_runs SET stage='blueprints' WHERE id='ipc-import-run'").run()
  const execution = ImportRunRepository.startOrResume('ipc-import-run', 'ipc-owner').execution
  const batchId = createImportRunChapterBatchCheckpointId([chapter])
  const slot: ImportGenerationSlot = { runId: 'ipc-import-run', stage: 'blueprints', batchId }

  const opened = await invoke('generation:begin', {
    operation: 'import-blueprints',
    uiActionNonce: 'ipc-begin-small',
    modelId: smallModel.id,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    promptKeys: ['infer_single_chapter_blueprint'],
    skillStages: ['planning'],
    output: 'structured-data',
    importSlot: slot,
    importExecution: { owner: execution.owner, epoch: execution.epoch },
  })

  const legacyRead = await invoke('import-generation:read', { slot })
  expect(legacyRead?.view.handle.runId).toBe(opened.handle.runId)
  expect(legacyRead?.modelId).toBe(smallModel.id)

  const switchedRead = await (mocks.handlers.get('import-generation:read')!(
    { sender },
    { slot, preferredModelId: largeModel.id },
    { ...session },
  ))
  expect(switchedRead).toBeNull()
})
