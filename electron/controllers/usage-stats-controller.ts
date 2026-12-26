import path from 'node:path'
import { app, ipcMain } from 'electron'
import { ignoreFailure, ignoreFailureSync } from '../../src/shared/ignore-failure'
import type { AppVersion } from '../../src/shared/usage-report'
import type { ScreenMarkedFeature } from '../../src/shared/usage-stats'
import { getCurrentProjectPath, getProjectDb, onProjectDatabaseBeforeClose } from '../database'
import { getMainInterfaceLocale } from '../i18n'
import { handle } from '../ipc/handle'
import { getGlobalDataRoot } from '../services/app-data-locator'
import { observeUsage, type UsageEvent } from '../services/usage-stats/events'
import { currentSettings, sampleWork, sampleWorkCustomization, startsFromScratch, storedChoice } from '../services/usage-stats/samples'
import { UsageStatsService } from '../services/usage-stats/service'
import { usageStatsSetup } from '../services/usage-stats/setup'
import { updateGlobalConfig } from '../utils/config-utils'

const COLLECTING_DAYS = 365

const SCREEN_MARKED: readonly ScreenMarkedFeature[] = ['usedKnowledgeSearch', 'usedExport', 'inlineAiAccepted', 'inlineAiDismissed']
const USAGE_STATS_CHANNELS = ['usage-stats:read', 'usage-stats:choose', 'usage-stats:mark-used'] as const
const ORIGINAL_TRIGGER_STEPS = new Set(['architecture_generated', 'blueprint_generated', 'first_draft'])

let disposeActiveController: (() => void) | null = null

const removeUsageStatsHandlers = () => {
  for (const channel of USAGE_STATS_CHANNELS) ipcMain.removeHandler?.(channel)
}

export function registerUsageStatsController(): () => void {
  disposeActiveController?.()
  disposeActiveController = null

  const setup = usageStatsSetup({
    packaged: app.isPackaged, userDataOverridden: app.commandLine.hasSwitch('user-data-dir'), env: process.env, platform: process.platform,
  })
  if (!setup) {
    handle('usage-stats:read', async () => ({ state: 'unavailable' }))
    handle('usage-stats:choose', async () => ({ success: false, failure: { code: 'CONFIG_WRITE_FAILED' } }))
    handle('usage-stats:mark-used', async () => undefined)
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      if (disposeActiveController === dispose) disposeActiveController = null
      removeUsageStatsHandlers()
    }
    disposeActiveController = dispose
    return dispose
  }

  const service = new UsageStatsService({
    statePath: path.join(getGlobalDataRoot(), 'usage-stats.json'),
    endpoint: setup.endpoint,
    startDelayMs: setup.startDelayMs,
    stopsAt: Date.parse(__BUILD_DATE__) + COLLECTING_DAYS * 86_400_000,
    choice: () => getMainInterfaceLocale(app.getLocale()) === 'zh-CN' ? storedChoice() : 'unavailable',
    saveChoice: choice => updateGlobalConfig(config => ({ ...config, usageStats: choice })),
    profile: () => ({ appVersion: app.getVersion() as AppVersion, platform: setup.platform, ...currentSettings() }),
    isNewcomer: startsFromScratch,
  })
  const quietly = (run: () => void) => ignoreFailureSync('使用统计没有记下', run)

  const sampleOpenWork = () => {
    const database = service.collecting() ? getProjectDb() : null
    if (!database) return null
    const sample = sampleWork(database)
    service.sawWork(sample.has, sample.finalizedChapters, {
      finalizedChars: sample.finalizedChars,
      workModes: sample.workModes,
    })
    return sample
  }
  const sampleCustomization = () => {
    const projectRoot = service.collecting() ? getCurrentProjectPath() : null
    if (projectRoot) {
      void ignoreFailure('作品的提示词和 Skill 设置没有读到', async () => {
        const custom = await sampleWorkCustomization(projectRoot)
        service.sawWork(custom.has, 0, { writingSkillTier: custom.writingSkillTier })
      })
    }
  }
  const onEvent = (event: UsageEvent) => {
    switch (event.kind) {
      case 'used': service.used(event.feature); break
      case 'reached': service.reached(event.step); break
      case 'connection-failed': service.connectionFailed(event.failure); break
      case 'finalized-chapter': service.finalizedChapter(); break
      case 'stage': service.reachedStage(event.stage); break
      case 'revision-outcome': service.recordedRevisionOutcome(event.outcome); break
      case 'inline-action': service.recordedInlineAction(event.action); break
      case 'generation-failed': service.recordedGenerationFailure(event.failure); break
      case 'import-outcome': service.recordedImportOutcome(event.outcome); break
      case 'work-changed': break
    }
    const sample = sampleOpenWork()
    if (sample && event.kind === 'reached' && ORIGINAL_TRIGGER_STEPS.has(event.step)) {
      if (sample.workModes.length === 1 && sample.workModes[0] === 'original') {
        service.reached('first_project_original')
      }
    }
    sampleCustomization()
  }

  const unobserveUsage = observeUsage(ipcMain, onEvent)
  const onBeforeClose = () => { quietly(() => { sampleOpenWork() }) }
  const onBeforeQuit = () => { quietly(() => { sampleOpenWork() }) }
  const onWindowFocus = () => { quietly(() => { service.opened(); sampleOpenWork() }) }
  const unwatchDatabaseClose = onProjectDatabaseBeforeClose(onBeforeClose)
  app.on('before-quit', onBeforeQuit)
  app.on('browser-window-focus', onWindowFocus)

  handle('usage-stats:read', async () => service.view())
  handle('usage-stats:choose', async (_event, enabled: unknown) => {
    try {
      const failure = service.choose(enabled === true)
      if (failure) return { success: false, failure }
      if (enabled === true) quietly(() => { sampleOpenWork(); sampleCustomization() })
      return { success: true }
    } catch (error) {
      console.error('[Usage Stats] 统计选择没有写进配置:', error)
      return { success: false, failure: { code: 'CONFIG_WRITE_FAILED' } }
    }
  })
  handle('usage-stats:mark-used', async (_event, feature: ScreenMarkedFeature) => {
    if (!SCREEN_MARKED.includes(feature)) return
    quietly(() => {
      if (feature === 'inlineAiAccepted') service.recordedInlineOutcome('accepted')
      else if (feature === 'inlineAiDismissed') service.recordedInlineOutcome('dismissed')
      else onEvent({ kind: 'used', feature })
    })
  })

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (disposeActiveController === dispose) disposeActiveController = null
    removeUsageStatsHandlers()
    unobserveUsage()
    unwatchDatabaseClose()
    app.off('before-quit', onBeforeQuit)
    app.off('browser-window-focus', onWindowFocus)
    service.dispose()
  }
  disposeActiveController = dispose
  quietly(() => service.start())
  return dispose
}
