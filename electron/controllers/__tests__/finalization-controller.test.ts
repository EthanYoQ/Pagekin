import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>
const handlers = new Map<string, IpcHandler>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      handlers.set(channel, handler)
    }),
  },
}))

import { closeProjectDatabase } from '../../database'
import { openCanonicalProjectFixture } from '../../../test/helpers/canonical-project-fixture'
import { DraftRepository } from '../../repositories/draft-repository'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { deactivateProjectData } from '../../services/project-data-locator'
import { projectAccess } from '../../services/project-access'
import { removeDirectoryWithWindowsRetry } from '../../utils/remove-directory'
import { registerDatabaseController } from '../db-controller'
import { registerFinalizationController } from '../finalization-controller'
import type { FinalizationIpcResult } from '../../services/finalization-service'

let parentDirectory = ''
let projectRoot = ''
let session = { projectId: '', leaseId: '', projectPath: '' }

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

beforeAll(() => {
  registerDatabaseController()
  registerFinalizationController()
})

beforeEach(() => {
  parentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-finalization-ctrl-'))
  const lease = projectAccess.beginSession(projectAccess.createProject(parentDirectory, 'novel'))
  projectRoot = lease.rootPath
  session = { projectId: lease.projectId, leaseId: lease.leaseId, projectPath: lease.rootPath }
  openCanonicalProjectFixture(lease.rootPath)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.restoreAllMocks()
  closeProjectDatabase()
  projectAccess.invalidateCurrentSession()
  if (projectRoot) deactivateProjectData(projectRoot)
  if (parentDirectory) await removeDirectoryWithWindowsRetry(parentDirectory)
  projectRoot = ''
  parentDirectory = ''
})

const commitIpc = (snapshot: Record<string, unknown>) =>
  handlers.get('finalization:commit')!({}, snapshot, { ...session }) as Promise<FinalizationIpcResult>

describe('finalization:commit 乐观正文哈希校验边界与竞态防护 (#1611)', () => {
  it('校验合法 64 位小写哈希并放行匹配的批量定稿提交', async () => {
    const initialBody = '预检读取的草稿正文。'
    const draftId = DraftRepository.create({ chapterNumber: 1, source: 'write', content: initialBody, wordCount: initialBody.length })

    const result = await commitIpc({
      tabId: `batch:run-1:${draftId}`,
      projectPath: session.projectPath,
      projectSession: { ...session },
      draftId,
      chapterNumber: 1,
      chapterTitle: '雨夜来客',
      content: initialBody,
      contentRevision: 1,
      expectedDraftContentHash: sha256(initialBody),
    })

    expect(result).toMatchObject({
      success: true,
      committed: true,
      draftId,
      contentHash: sha256(initialBody),
      publicationStatus: 'published',
    })
    expect(DraftRepository.getMeta(draftId)?.status).toBe('finalized')
  })

  it('在渲染端预检后发生新保存时拒绝提交并返回 SOURCE_DRAFT_CHANGED，不污染草稿与定稿表', async () => {
    const preflightBody = '批量预检时的原稿。'
    const newerSavedBody = '作者刚按下保存的新正文。'
    const draftId = DraftRepository.create({ chapterNumber: 1, source: 'write', content: preflightBody, wordCount: preflightBody.length })
    await handlers.get('db:draft-update-content')!({}, draftId, newerSavedBody, newerSavedBody.length, session.projectPath, { ...session })

    const result = await commitIpc({
      tabId: `batch:run-1:${draftId}`,
      projectPath: session.projectPath,
      projectSession: { ...session },
      draftId,
      chapterNumber: 1,
      chapterTitle: '雨夜来客',
      content: preflightBody,
      contentRevision: 1,
      expectedDraftContentHash: sha256(preflightBody),
    })

    expect(result).toMatchObject({
      success: false,
      committed: false,
      failure: { code: 'SOURCE_DRAFT_CHANGED' },
    })
    expect(DraftRepository.getFull(draftId)).toMatchObject({ status: 'draft', content: newerSavedBody })
    expect(FinalizationRepository.getByDraftId(draftId)).toBeNull()
    expect(console.error).not.toHaveBeenCalled()
  })

  it('当 expectedDraftContentHash 与库内正文一致但待提交正文不同步时拒绝并返回 SOURCE_DRAFT_CHANGED', async () => {
    const storedBody = '库内已保存正文。'
    const differentBody = '调用方错误提交的不同正文。'
    const draftId = DraftRepository.create({ chapterNumber: 1, source: 'write', content: storedBody, wordCount: storedBody.length })

    const result = await commitIpc({
      tabId: `batch:run-1:${draftId}`,
      projectPath: session.projectPath,
      projectSession: { ...session },
      draftId,
      chapterNumber: 1,
      chapterTitle: '雨夜来客',
      content: differentBody,
      contentRevision: 1,
      expectedDraftContentHash: sha256(storedBody),
    })

    expect(result).toMatchObject({
      success: false,
      committed: false,
      failure: { code: 'SOURCE_DRAFT_CHANGED' },
    })
    expect(DraftRepository.getFull(draftId)).toMatchObject({ status: 'draft', content: storedBody })
    expect(FinalizationRepository.getByDraftId(draftId)).toBeNull()
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each([
    ['空串', ''],
    ['非十六进制', 'not-a-valid-sha256-hash'],
    ['大写十六进制', 'A'.repeat(64)],
    ['长度不足', 'a'.repeat(63)],
    ['null', null],
    ['数值', 12345],
  ])('入参携带非法 expectedDraftContentHash（%s）时在 IPC 边界直接拒绝且不落库', async (_label, invalidHash) => {
    const body = '合法正文。'
    const draftId = DraftRepository.create({ chapterNumber: 1, source: 'write', content: body, wordCount: body.length })

    const result = await commitIpc({
      tabId: `batch:run-1:${draftId}`,
      projectPath: session.projectPath,
      projectSession: { ...session },
      draftId,
      chapterNumber: 1,
      chapterTitle: '雨夜来客',
      content: body,
      contentRevision: 1,
      expectedDraftContentHash: invalidHash,
    })

    expect(result).toMatchObject({
      success: false,
      committed: false,
      failure: { code: 'IPC_HANDLER_FAILED' },
    })
    expect(DraftRepository.getFull(draftId)).toMatchObject({ status: 'draft', content: body })
    expect(FinalizationRepository.getByDraftId(draftId)).toBeNull()
  })

  it('未传 expectedDraftContentHash 时保持手动定稿直提未保存编辑的既有路径不变', async () => {
    const oldSavedBody = '旧的已保存正文。'
    const unsavedEditorBody = '作者直接在编辑器里刚改完尚未保存的新正文。'
    const draftId = DraftRepository.create({ chapterNumber: 1, source: 'write', content: oldSavedBody, wordCount: oldSavedBody.length })

    const result = await commitIpc({
      tabId: `ai-novel://draft/${draftId}`,
      projectPath: session.projectPath,
      projectSession: { ...session },
      draftId,
      chapterNumber: 1,
      chapterTitle: '雨夜来客',
      content: unsavedEditorBody,
      contentRevision: 3,
    })

    expect(result).toMatchObject({
      success: true,
      committed: true,
      draftId,
      contentHash: sha256(unsavedEditorBody),
      publicationStatus: 'published',
    })
    expect(DraftRepository.getFull(draftId)).toMatchObject({ status: 'finalized', content: unsavedEditorBody })
  })
})

describe('finalization:character-repairs-* 持久待修清单 IPC (#1642)', () => {
  it('校验会话上下文并完成待修项登记、列表读取与幂等标记已处理', async () => {
    const body = '林岚推开北塔铁门。'
    const draftId = DraftRepository.create({ chapterNumber: 1, source: 'write', content: body, wordCount: body.length })
    const committed = await commitIpc({
      tabId: `ai-novel://draft/${draftId}`,
      projectPath: session.projectPath,
      projectSession: { ...session },
      draftId,
      chapterNumber: 1,
      chapterTitle: '北塔铁门',
      content: body,
      contentRevision: 1,
    })
    const finalizationId = committed.finalizationId!

    await expect(handlers.get('finalization:character-repairs-list')!({}, null))
      .rejects.toThrow('PROJECT_SESSION_REQUIRED')
    await expect(handlers.get('finalization:character-repairs-record')!({}, { invalid: true }, { ...session }))
      .rejects.toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')
    expect(console.error).not.toHaveBeenCalled()

    await expect(handlers.get('finalization:character-repairs-record')!({}, {
      finalizationId,
      draftId,
      chapterNumber: 1,
      chapterTitle: '北塔铁门',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '部分失败但无失败明细',
      failedItems: [],
      appliedCharacterNames: [],
    }, { ...session })).rejects.toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')

    await expect(handlers.get('finalization:character-repairs-record')!({}, {
      finalizationId: `${finalizationId}-mismatch`,
      draftId,
      chapterNumber: 1,
      chapterTitle: '北塔铁门',
      kind: 'circuit-broken',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '错配定稿ID',
      failedItems: [],
      appliedCharacterNames: [],
    }, { ...session })).rejects.toThrow('GENERATION_FINALIZATION_SOURCE_CHANGED')
    expect(console.error).not.toHaveBeenCalled()

    const recorded = await handlers.get('finalization:character-repairs-record')!({}, {
      finalizationId,
      draftId,
      chapterNumber: 1,
      chapterTitle: '北塔铁门',
      kind: 'circuit-broken',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '已自动暂停后续章节角色提取',
      failedItems: [],
      appliedCharacterNames: [],
    }, { ...session })
    expect(recorded).toMatchObject({
      version: 1,
      finalizationId,
      draftId,
      chapterNumber: 1,
      kind: 'circuit-broken',
      status: 'open',
    })

    await expect(handlers.get('finalization:character-repairs-record')!({}, {
      finalizationId,
      draftId,
      chapterNumber: 2,
      chapterTitle: '北塔铁门',
      kind: 'circuit-broken',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '错配章号不得覆盖合法待修记录',
      failedItems: [],
      appliedCharacterNames: [],
    }, { ...session })).rejects.toThrow('GENERATION_FINALIZATION_SOURCE_CHANGED')

    const listed = await handlers.get('finalization:character-repairs-list')!({}, { ...session })
    expect(listed).toEqual([recorded])

    for (const invalidId of ['', '   ', null, 123]) {
      await expect(handlers.get('finalization:character-repairs-mark-handled')!({}, invalidId, { ...session }))
        .rejects.toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')
    }
    expect(console.error).not.toHaveBeenCalled()

    const handled = await handlers.get('finalization:character-repairs-mark-handled')!({}, finalizationId, { ...session })
    expect(handled).toMatchObject({ handled: true, record: { finalizationId, status: 'handled' } })
    expect(await handlers.get('finalization:character-repairs-list')!({}, { ...session })).toEqual([])
  })
})
