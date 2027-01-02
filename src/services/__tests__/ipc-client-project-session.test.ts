import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  setActiveProjectSessionContext,
} from '../../shared/project-session-context'
import { ipc, onRecoveryAbandonmentChanged, type RecoveryAbandonmentChange } from '../ipc-client'

const invoke = vi.fn()

beforeEach(() => {
  invoke.mockReset()
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      aiNovelAPI: {
        invoke,
        on: () => () => {},
        once: () => {},
        send: () => {},
        setZoomLevel: () => {},
        setZoomFactor: () => {},
        getZoomLevel: () => 0,
      },
    },
  })
  setActiveProjectSessionContext({
    projectId: 'project-A',
    leaseId: 'lease-A',
    projectPath: 'C:/projects/A',
  })
})

afterEach(() => {
  setActiveProjectSessionContext(null)
  Reflect.deleteProperty(globalThis, 'window')
})

it('定稿检索检查成功时直接返回列表，失败时保留失败结果', async () => {
  const session = { projectId: 'project-A', leaseId: 'lease-A', projectPath: 'C:/projects/A' }
  const read = () => ipc.invokeWithProjectSession(session, 'kb:missing-final-chapters', session.projectPath)
  const missing = [{ draftId: 17, chapterNumber: 3, status: 'recoverable' }]
  const failure = { success: false, errorCode: 'KNOWLEDGE_BASE_OPERATION_FAILED' }
  invoke.mockResolvedValueOnce([]).mockResolvedValueOnce(missing).mockResolvedValueOnce(failure)
  await expect(read()).resolves.toEqual([])
  await expect(read()).resolves.toEqual(missing)
  await expect(read()).resolves.toEqual(failure)
})

describe('project-scoped IPC session transport', () => {
  it('rejects a missing canonical bridge without invoking the legacy write API', async () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { velaAPI: { invoke } },
    })

    expect(ipc.isElectron).toBe(false)
    await expect(ipc.invoke('fs:grant-write-file', 'grant-1', '正文.txt', '中文正文')).rejects.toThrow('aiNovelAPI 未就绪')
    expect(() => ipc.send('window:close')).toThrow('aiNovelAPI 未就绪')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('appends the frozen active session to a project database request', async () => {
    invoke.mockResolvedValue([])

    await ipc.invoke('db:blueprint-get-all', 'C:/projects/A')

    expect(invoke).toHaveBeenCalledWith(
      'db:blueprint-get-all',
      'C:/projects/A',
      {
        projectId: 'project-A',
        leaseId: 'lease-A',
        projectPath: 'C:/projects/A',
      },
    )
  })

  it('allows a capability-grant filesystem request without an active project session', async () => {
    invoke.mockResolvedValue({ success: true })
    setActiveProjectSessionContext(null)

    await ipc.invoke('fs:grant-write-file', 'grant-export-1', 'chapter.txt', 'content')

    expect(invoke).toHaveBeenCalledWith(
      'fs:grant-write-file',
      'grant-export-1',
      'chapter.txt',
      'content',
    )
  })

  it('routes all three finalization character-repair channels through project session context', async () => {
    const activeSession = {
      projectId: 'project-A',
      leaseId: 'lease-A',
      projectPath: 'C:/projects/A',
    }
    const explicitSession = {
      projectId: 'project-B',
      leaseId: 'lease-B',
      projectPath: 'C:/projects/B',
    }
    const repairInput = {
      finalizationId: 'fin-1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第一章',
      kind: 'partial' as const,
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '沈砚缺少原文依据',
      failedItems: [
        {
          characterId: 'character-shen',
          characterName: '沈砚',
          code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
          field: 'evidence',
          reason: '缺少原文依据',
        },
      ],
    }

    invoke.mockResolvedValue([])
    await ipc.invoke('finalization:character-repairs-list')
    expect(invoke).toHaveBeenLastCalledWith('finalization:character-repairs-list', activeSession)

    await ipc.invokeWithProjectSession(explicitSession, 'finalization:character-repairs-list')
    expect(invoke).toHaveBeenLastCalledWith('finalization:character-repairs-list', explicitSession)

    invoke.mockResolvedValue({ ...repairInput, version: 1, status: 'open', appliedCharacterNames: [], createdAt: '', updatedAt: '' })
    await ipc.invoke('finalization:character-repairs-record', repairInput)
    expect(invoke).toHaveBeenLastCalledWith('finalization:character-repairs-record', repairInput, activeSession)

    await ipc.invokeWithProjectSession(explicitSession, 'finalization:character-repairs-record', repairInput)
    expect(invoke).toHaveBeenLastCalledWith('finalization:character-repairs-record', repairInput, explicitSession)

    invoke.mockResolvedValue({ handled: true, record: null })
    await ipc.invoke('finalization:character-repairs-mark-handled', 'fin-1')
    expect(invoke).toHaveBeenLastCalledWith('finalization:character-repairs-mark-handled', 'fin-1', activeSession)

    await ipc.invokeWithProjectSession(explicitSession, 'finalization:character-repairs-mark-handled', 'fin-1')
    expect(invoke).toHaveBeenLastCalledWith('finalization:character-repairs-mark-handled', 'fin-1', explicitSession)

    invoke.mockClear()
    setActiveProjectSessionContext(null)
    await expect(ipc.invoke('finalization:character-repairs-list')).rejects.toThrow('GENERATION_PROJECT_SESSION_REQUIRED')
    await expect(ipc.invoke('finalization:character-repairs-record', repairInput)).rejects.toThrow('GENERATION_PROJECT_SESSION_REQUIRED')
    await expect(ipc.invoke('finalization:character-repairs-mark-handled', 'fin-1')).rejects.toThrow('GENERATION_PROJECT_SESSION_REQUIRED')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('isolates throwing recovery abandonment listeners so successful IPC still resolves and other listeners still run', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const session = { projectId: 'project-A', leaseId: 'lease-A', projectPath: 'C:/projects/A' }
    const handle = { projectId: 'project-A', epoch: 'lease-A', rootActionId: 'root-1', runId: 'run-1' }
    const received: RecoveryAbandonmentChange[] = []
    const offThrowing = onRecoveryAbandonmentChanged(() => {
      throw new Error('LISTENER_BOOM')
    })
    const offHealthy = onRecoveryAbandonmentChanged(change => {
      received.push(change)
    })
    invoke.mockResolvedValueOnce({ success: true })
    try {
      await expect(
        ipc.invokeWithProjectSession(session, 'generation:set-recovery-abandoned', { handle, abandoned: true }),
      ).resolves.toEqual({ success: true })
      expect(received).toEqual([{ projectSession: session, handle, abandoned: true }])
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      offThrowing()
      offHealthy()
      warnSpy.mockRestore()
    }
  })
})
