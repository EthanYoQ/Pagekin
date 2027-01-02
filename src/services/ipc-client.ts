import type {
  AllInvokeChannels,
  AllEventChannels,
  InstalledWritingSkillEntry,
  InstallWritingSkillOptions,
  InvokeChannel,
  EventChannel,
  PickLocalWritingSkillResult,
  ProjectSessionContext,
  SaveCustomWritingSkillRequest,
  UninstallProjectWritingSkillRequest,
} from '../shared/ipc-channels'
import { ignoreFailureSync } from '../shared/ignore-failure'
import { getActiveProjectSessionContext } from '../shared/project-session-context'
import type { AiNovelAPI } from '../shared/desktop-api'
import { receivedIpcResult } from '../i18n/app-errors'

function getAPI(): AiNovelAPI {
  const api = typeof window === 'undefined' ? undefined : window.aiNovelAPI
  if (!api) {
    // i18n-exempt: 只在 Electron 以外（单元测试、纯浏览器调试）出现，作者用的桌面应用总有 aiNovelAPI
    throw new Error('桌面接口 aiNovelAPI 未就绪，请重新启动应用')
  }
  return api
}

const CAPABILITY_OR_APP_DATA_PREFIXES = [
  'fs:grant-',
  'dialog:select-',
  'prompt:',
  'skills:',
] as const

const PROJECT_SCOPED_PREFIXES = [
  'generation:',
  'character-proposal:',
  'character-identity:',
  'character-avatar:',
  'finalized-character:',
  'finalization-generation:',
  'graph-generation:',
  'legacy-roster:',
  'review-revision:',
  'import-generation:',
  'editor-inline:',
  'db:',
  'kb:',
  'chapter:',
  'fs:',
] as const

const PROJECT_SCOPED_EXACT_CHANNELS = [
  'project:save',
  'project:update-config',
  'project:delete',
  'project:overview-current',
  'book-cover:read-current',
  'book-cover:pick-image',
  'book-cover:save',
  'book-cover:reset',
  'book-cover:generate-ai',
  'finalization:character-repairs-list',
  'finalization:character-repairs-record',
  'finalization:character-repairs-mark-handled',
] as const

export type ProjectScopedInvokeChannel = Exclude<
  Extract<
    InvokeChannel,
    `${typeof PROJECT_SCOPED_PREFIXES[number]}${string}` | typeof PROJECT_SCOPED_EXACT_CHANNELS[number]
  >,
  `${typeof CAPABILITY_OR_APP_DATA_PREFIXES[number]}${string}`
>

function isCapabilityOrAppDataChannel(channel: string): boolean {
  return CAPABILITY_OR_APP_DATA_PREFIXES.some(prefix => channel.startsWith(prefix))
}

function isProjectScopedChannel(channel: string): boolean {
  if (isCapabilityOrAppDataChannel(channel)) return false
  return PROJECT_SCOPED_PREFIXES.some(prefix => channel.startsWith(prefix))
    || (PROJECT_SCOPED_EXACT_CHANNELS as readonly string[]).includes(channel)
}

export interface RecoveryAbandonmentChange {
  readonly projectSession: ProjectSessionContext
  readonly handle: AllInvokeChannels['generation:set-recovery-abandoned']['args'][0]['handle']
  readonly abandoned: boolean
}

const recoveryAbandonmentListeners = new Set<(change: RecoveryAbandonmentChange) => void>()

export function onRecoveryAbandonmentChanged(listener: (change: RecoveryAbandonmentChange) => void): () => void {
  recoveryAbandonmentListeners.add(listener)
  return () => { recoveryAbandonmentListeners.delete(listener) }
}

async function invokeWithSession<C extends InvokeChannel>(
  channel: C,
  args: AllInvokeChannels[C]['args'],
  context?: ProjectSessionContext,
): Promise<AllInvokeChannels[C]['return']> {
  if (!isProjectScopedChannel(channel)) {
    return receivedIpcResult(await getAPI().invoke(channel, ...args)) as AllInvokeChannels[C]['return']
  }
  const projectSession = context ?? getActiveProjectSessionContext()
  if (!projectSession) {
    throw new Error('GENERATION_PROJECT_SESSION_REQUIRED')
  }
  const result = receivedIpcResult(await getAPI().invoke(channel, ...args, projectSession)) as AllInvokeChannels[C]['return']
  if (channel === 'generation:set-recovery-abandoned') {
    const request = args[0] as AllInvokeChannels['generation:set-recovery-abandoned']['args'][0] | undefined
    if (request) {
      const change: RecoveryAbandonmentChange = { projectSession, handle: request.handle, abandoned: request.abandoned }
      for (const listener of [...recoveryAbandonmentListeners]) {
        ignoreFailureSync('recovery abandonment listener failed', () => listener(change))
      }
    }
  }
  return result
}

export const ipc = {
  invoke: async <C extends InvokeChannel>(
    channel: C,
    ...args: AllInvokeChannels[C]['args']
  ): Promise<AllInvokeChannels[C]['return']> => {
    console.log('[ipc-client.invoke] 调用通道:', channel, '参数数量:', args.length)
    const result = await invokeWithSession(channel, args)
    console.log('[ipc-client.invoke] 调用完成:', channel)
    return result
  },

  invokeWithProjectSession: async <C extends ProjectScopedInvokeChannel>(
    context: ProjectSessionContext,
    channel: C,
    ...args: AllInvokeChannels[C]['args']
  ): Promise<AllInvokeChannels[C]['return']> => {
    if (!isProjectScopedChannel(channel)) {
      // i18n-exempt: 通道类型已限定为 ProjectScopedInvokeChannel
      throw new Error(`通道不属于项目会话范围：${channel}`)
    }
    return invokeWithSession(channel, args, context)
  },

  on: <C extends EventChannel>(
    channel: C,
    callback: (data: AllEventChannels[C]) => void,
  ): (() => void) => {
    return getAPI().on(channel, callback as (...args: unknown[]) => void)
  },

  once: <C extends EventChannel>(
    channel: C,
    callback: (data: AllEventChannels[C]) => void,
  ) => {
    getAPI().once(channel, callback as (...args: unknown[]) => void)
  },

  send: (channel: string, ...args: unknown[]) => {
    getAPI().send(channel, ...args)
  },

  get isElectron(): boolean {
    return typeof window !== 'undefined'
      && !!window.aiNovelAPI
  },

  setZoomLevel: (level: number) => {
    getAPI().setZoomLevel(level)
  },

  setZoomFactor: (factor: number) => {
    getAPI().setZoomFactor(factor)
  },

  getZoomLevel: () => {
    return getAPI().getZoomLevel()
  },

  inspectDroppedWritingSkill: async (file: File): Promise<PickLocalWritingSkillResult> => {
    return receivedIpcResult(await getAPI().inspectDroppedWritingSkill(file)) as PickLocalWritingSkillResult
  },

  listProjectWritingSkills: async (
    projectPath: string,
    projectSession: ProjectSessionContext,
  ): Promise<InstalledWritingSkillEntry[]> => {
    const entries = await invokeWithSession('skills:list-project', [projectPath, projectSession])
    return Array.isArray(entries) ? entries : []
  },

  installLocalWritingSkill: (candidateId: string, options?: InstallWritingSkillOptions) => {
    return invokeWithSession('skills:install-local', options === undefined ? [candidateId] : [candidateId, options])
  },

  installGitHubWritingSkill: (sourceUrl: string, options?: InstallWritingSkillOptions) => {
    return invokeWithSession('skills:install-github', options === undefined ? [sourceUrl] : [sourceUrl, options])
  },

  saveCustomWritingSkill: (request: SaveCustomWritingSkillRequest) => {
    return invokeWithSession('skills:save-custom', [request])
  },

  uninstallProjectWritingSkill: (request: UninstallProjectWritingSkillRequest) => {
    return invokeWithSession('skills:uninstall-project', [request])
  },
}
