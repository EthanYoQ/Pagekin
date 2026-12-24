import { ipcRenderer, contextBridge, webFrame, webUtils } from 'electron'
import type { AiNovelAPI } from '../src/shared/desktop-api'

const INTERNAL_ONLY_INVOKE_CHANNELS = new Set(['skills:inspect-dropped-path'])

contextBridge.exposeInMainWorld('aiNovelAPI', {
  invoke: (channel: string, ...args: unknown[]) => {
    if (INTERNAL_ONLY_INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`Channel ${channel} cannot be invoked directly`))
    }
    return ipcRenderer.invoke(channel, ...args)
  },

  on: (channel: string, callback: (...args: unknown[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => callback(...args)
    ipcRenderer.on(channel, listener)
    return () => {
      ipcRenderer.removeListener(channel, listener)
    }
  },

  once: (channel: string, callback: (...args: unknown[]) => void) => {
    ipcRenderer.once(channel, (_event, ...args) => callback(...args))
  },

  send: (channel: string, ...args: unknown[]) => {
    ipcRenderer.send(channel, ...args)
  },

  setZoomLevel: (level: number) => {
    webFrame.setZoomLevel(level)
  },
  setZoomFactor: (factor: number) => {
    webFrame.setZoomFactor(factor)
  },
  getZoomLevel: () => {
    return webFrame.getZoomLevel()
  },
  inspectDroppedWritingSkill: (file: File) => {
    let targetPath = ''
    if (typeof File !== 'undefined' && file instanceof File) {
      try {
        targetPath = webUtils.getPathForFile(file)
      } catch {
        targetPath = ''
      }
    }
    return ipcRenderer.invoke('skills:inspect-dropped-path', targetPath)
  },
} satisfies AiNovelAPI)
