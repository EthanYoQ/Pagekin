import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiNovelAPI } from '../../src/shared/desktop-api'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), once: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
  webFrame: { setZoomLevel: vi.fn(), setZoomFactor: vi.fn(), getZoomLevel: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}))
vi.mock('electron', () => electron)
await import('../preload')

describe('桌面预加载接口', () => {
  const [name, bridge] = electron.contextBridge.exposeInMainWorld.mock.calls[0] as [string, AiNovelAPI]

  beforeEach(() => {
    electron.ipcRenderer.invoke.mockReset()
    electron.ipcRenderer.on.mockReset()
    electron.ipcRenderer.removeListener.mockReset()
    electron.webUtils.getPathForFile.mockReset()
  })

  it('仅提供规范接口，事件回调不暴露 Electron 事件对象且不向主世界泄漏宿主路径解析器', async () => {
    expect(name).toBe('aiNovelAPI')
    expect('resolveDroppedFilePath' in (bridge as unknown as Record<string, unknown>)).toBe(false)
    const listener = vi.fn()
    const unsubscribe = bridge.on('project:opened', listener)
    const [, handler] = electron.ipcRenderer.on.mock.calls[0] as [string, (...args: unknown[]) => void]
    const privateEvent = { sender: '不应进入渲染进程' }
    handler(privateEvent, { projectId: '项目甲' })
    expect(listener).toHaveBeenCalledWith({ projectId: '项目甲' })
    unsubscribe()
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith('project:opened', handler)
    electron.ipcRenderer.invoke.mockResolvedValue({ success: true })
    await expect(bridge.invoke('project:open', '合成项目')).resolves.toEqual({ success: true })
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('project:open', '合成项目')
  })

  it('拖拽检查桥接仅在隔离世界内读取真实 File 句柄，非 File 或无句柄对象安全退化为空路径，且拒绝通用 invoke 直调内部通道', async () => {
    const bridgeRecord = bridge as unknown as {
      inspectDroppedWritingSkill?: (file: File) => Promise<unknown>
    }
    expect(typeof bridgeRecord.inspectDroppedWritingSkill).toBe('function')

    const droppedFile = new File(['zip'], '金庸武侠润色.zip')
    electron.webUtils.getPathForFile.mockReturnValue('C:\\drops\\金庸武侠润色.zip')
    electron.ipcRenderer.invoke.mockResolvedValue({ success: true })
    await expect(bridgeRecord.inspectDroppedWritingSkill!(droppedFile)).resolves.toEqual({ success: true })
    expect(electron.webUtils.getPathForFile).toHaveBeenCalledWith(droppedFile)
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'skills:inspect-dropped-path',
      'C:\\drops\\金庸武侠润色.zip',
    )

    const crossRealmDroppedFile = Object.assign(Object.create(null), { name: '跨世界拖拽.zip' }) as unknown as File
    expect(crossRealmDroppedFile instanceof File).toBe(false)
    electron.webUtils.getPathForFile.mockReset()
    electron.webUtils.getPathForFile.mockReturnValue('C:\\drops\\跨世界拖拽.zip')
    electron.ipcRenderer.invoke.mockResolvedValue({ success: true })
    await expect(bridgeRecord.inspectDroppedWritingSkill!(crossRealmDroppedFile)).resolves.toEqual({ success: true })
    expect(electron.webUtils.getPathForFile).toHaveBeenCalledWith(crossRealmDroppedFile)
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'skills:inspect-dropped-path',
      'C:\\drops\\跨世界拖拽.zip',
    )

    electron.webUtils.getPathForFile.mockReset()
    electron.ipcRenderer.invoke.mockResolvedValue({ success: false })
    await expect(bridgeRecord.inspectDroppedWritingSkill!(null as unknown as File)).resolves.toEqual({ success: false })
    expect(electron.webUtils.getPathForFile).not.toHaveBeenCalled()
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('skills:inspect-dropped-path', '')

    electron.webUtils.getPathForFile.mockImplementation(() => {
      throw new TypeError('Failed to execute getPathForFile')
    })
    await expect(bridgeRecord.inspectDroppedWritingSkill!(new File(['blob'], 'synthetic.md'))).resolves.toEqual({ success: false })
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('skills:inspect-dropped-path', '')

    electron.ipcRenderer.invoke.mockReset()
    await expect(bridge.invoke('skills:inspect-dropped-path', 'C:\\secret.txt')).rejects.toThrow(
      'Channel skills:inspect-dropped-path cannot be invoked directly',
    )
    expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
  })
})
