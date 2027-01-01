import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const temporaryDirectories: string[] = []

function createTemporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-config-utils-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetModules()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('config-utils', () => {
  it('imports without creating or reading global configuration and rejects early writes', async () => {
    const root = createTemporaryDirectory()
    vi.stubEnv('AI_NOVEL_VELA_HOME', path.join(root, 'legacy'))
    vi.stubEnv('AI_NOVEL_APP_DATA_HOME', path.join(root, 'canonical'))
    const mkdir = vi.spyOn(fs, 'mkdirSync')
    const write = vi.spyOn(fs, 'writeFileSync')
    const configUtils = await import('../config-utils')
    expect(() => configUtils.writeJsonFile(configUtils.GLOBAL_CONFIG_PATH, {})).toThrow('GLOBAL_DATA_NOT_READY')
    expect(mkdir).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })
  it('treats AI_NOVEL_VELA_HOME as legacy source only and blocks pre-coordinator writes', async () => {
    vi.stubEnv('AI_NOVEL_VELA_HOME', 'C:/temp/isolated-vela-home')
    const configUtils = await import('../config-utils')

    expect(configUtils.VELA_HOME).not.toBe('C:/temp/isolated-vela-home')
    expect(() => configUtils.ensureVelaHome()).toThrow('GLOBAL_DATA_NOT_READY')
  })

  it('atomically replaces a JSON file with a complete parseable document', async () => {
    const directory = createTemporaryDirectory()
    const configPath = path.join(directory, 'config.json')
    fs.writeFileSync(configPath, JSON.stringify({ version: 'old' }), 'utf-8')
    const configUtils = await import('../config-utils')

    configUtils.writeJsonFile(configPath, {
      version: 'new',
      nested: { enabled: true },
    })

    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8'))).toEqual({
      version: 'new',
      nested: { enabled: true },
    })
    expect(fs.readdirSync(directory)).toEqual(['config.json'])
  })

  it('keeps the old JSON intact and removes the temporary file when writing fails', async () => {
    const directory = createTemporaryDirectory()
    const configPath = path.join(directory, 'config.json')
    const oldConfig = { version: 'old', locale: 'zh-CN' }
    fs.writeFileSync(configPath, JSON.stringify(oldConfig), 'utf-8')
    const configUtils = await import('../config-utils')
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('simulated write failure')
    })

    expect(() => configUtils.writeJsonFile(configPath, { version: 'new' })).toThrow(
      'simulated write failure',
    )

    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8'))).toEqual(oldConfig)
    expect(fs.readdirSync(directory)).toEqual(['config.json'])
  })

  it('keeps the old JSON intact and removes the temporary file when replace fails', async () => {
    const directory = createTemporaryDirectory()
    const configPath = path.join(directory, 'config.json')
    const oldConfig = { version: 'old', locale: 'zh-CN' }
    fs.writeFileSync(configPath, JSON.stringify(oldConfig), 'utf-8')
    const configUtils = await import('../config-utils')
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('simulated replace failure')
    })

    expect(() => configUtils.writeJsonFile(configPath, { version: 'new' })).toThrow(
      'simulated replace failure',
    )

    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8'))).toEqual(oldConfig)
    expect(fs.readdirSync(directory)).toEqual(['config.json'])
  })

  it('retries a transient Windows file lock while replacing JSON', async () => {
    if (process.platform !== 'win32') return
    const directory = createTemporaryDirectory()
    const configPath = path.join(directory, 'config.json')
    fs.writeFileSync(configPath, JSON.stringify({ version: 'old' }), 'utf-8')
    const configUtils = await import('../config-utils')
    const actualRenameSync = fs.renameSync
    const transientError = Object.assign(new Error('simulated transient lock'), {
      code: 'EPERM',
    })
    const rename = vi.spyOn(fs, 'renameSync')
      .mockImplementationOnce(() => {
        throw transientError
      })
      .mockImplementation(actualRenameSync)

    configUtils.writeJsonFile(configPath, { version: 'new' })

    expect(rename).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8'))).toEqual({ version: 'new' })
    expect(fs.readdirSync(directory)).toEqual(['config.json'])
  })

  it('preserves the full global config when the update preferences store writes through it', async () => {
    const velaHome = createTemporaryDirectory()
    vi.stubEnv('AI_NOVEL_VELA_HOME', velaHome)
    const target = createTemporaryDirectory()
    vi.stubEnv('AI_NOVEL_APP_DATA_HOME', target)
    const configUtils = await import('../config-utils')
    const { GlobalConfigUpdatePreferencesStore } = await import(
      '../../services/update-preferences-store'
    )
    const existingConfig = {
      ...configUtils.DEFAULT_GLOBAL_CONFIG,
      locale: 'zh-CN' as const,
      customSetting: 'preserve-me',
    }
    fs.writeFileSync(path.join(velaHome, 'config.json'), JSON.stringify(existingConfig), 'utf-8')
    const migration = await import('../../services/global-data-migration')
    const result = migration.runGlobalDataMigration({ legacySource: velaHome, canonicalTarget: target, userData: createTemporaryDirectory(), exclusiveAccess: true })
    migration.activateGlobalData(result)

    const store = new GlobalConfigUpdatePreferencesStore()
    const preferences = { lastAutomaticCheckDate: '2026-07-25' }

    expect(store.write(preferences)).toBe(true)
    expect(JSON.parse(fs.readFileSync(configUtils.GLOBAL_CONFIG_PATH, 'utf-8'))).toEqual({
      ...existingConfig,
      updatePreferences: preferences,
    })
    expect(fs.readdirSync(velaHome)).toEqual(['config.json'])
  })

  it('omits dead autoSaveInterval from defaults and strips legacy autoSaveInterval while preserving other settings', async () => {
    const velaHome = createTemporaryDirectory()
    vi.stubEnv('AI_NOVEL_VELA_HOME', velaHome)
    const target = createTemporaryDirectory()
    vi.stubEnv('AI_NOVEL_APP_DATA_HOME', target)
    const configUtils = await import('../config-utils')
    expect(Object.hasOwn(configUtils.DEFAULT_GLOBAL_CONFIG, 'autoSaveInterval')).toBe(false)

    const migration = await import('../../services/global-data-migration')
    const result = migration.runGlobalDataMigration({
      legacySource: velaHome,
      canonicalTarget: target,
      userData: createTemporaryDirectory(),
      exclusiveAccess: true,
    })
    migration.activateGlobalData(result)

    expect(configUtils.updateGlobalConfig(config => ({ ...config, theme: 'light' }))).toBe(true)
    const freshWritten = JSON.parse(fs.readFileSync(configUtils.GLOBAL_CONFIG_PATH, 'utf-8')) as Record<string, unknown>
    expect(freshWritten.theme).toBe('light')
    expect(Object.hasOwn(freshWritten, 'autoSaveInterval')).toBe(false)

    fs.writeFileSync(
      configUtils.GLOBAL_CONFIG_PATH,
      JSON.stringify({
        theme: 'dark',
        defaultModelId: null,
        editorFontSize: 18,
        editorFontFamily: 'Noto Serif SC',
        autoSaveInterval: 30,
        locale: 'en-US',
        customSetting: 'preserve-me',
      }),
      'utf-8',
    )

    expect(configUtils.updateGlobalConfig(config => ({ ...config, theme: 'light' }))).toBe(true)
    const migratedWritten = JSON.parse(fs.readFileSync(configUtils.GLOBAL_CONFIG_PATH, 'utf-8')) as Record<string, unknown>
    expect(migratedWritten).toEqual({
      theme: 'light',
      defaultModelId: null,
      editorFontSize: 18,
      editorFontFamily: 'Noto Serif SC',
      locale: 'en-US',
      customSetting: 'preserve-me',
    })
    expect(Object.hasOwn(migratedWritten, 'autoSaveInterval')).toBe(false)

    fs.writeFileSync(
      configUtils.GLOBAL_CONFIG_PATH,
      JSON.stringify({ theme: 'dark', locale: 'en-US', autoSaveInterval: 30 }),
      'utf-8',
    )
    const readLegacy = configUtils.readGlobalConfig() as unknown as Record<string, unknown>
    expect(readLegacy).toEqual({ theme: 'dark', locale: 'en-US' })
    expect(Object.hasOwn(readLegacy, 'autoSaveInterval')).toBe(false)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    fs.writeFileSync(configUtils.GLOBAL_CONFIG_PATH, 'null', 'utf-8')
    const readMalformed = configUtils.readGlobalConfig() as unknown as Record<string, unknown>
    expect(readMalformed).toEqual(configUtils.DEFAULT_GLOBAL_CONFIG)
    expect(Object.hasOwn(readMalformed, 'autoSaveInterval')).toBe(false)
    expect(fs.readFileSync(configUtils.GLOBAL_CONFIG_PATH, 'utf-8')).toBe('null')
    expect(warn).toHaveBeenCalledOnce()
  })

  it('strips legacy autoSaveInterval on direct GLOBAL_CONFIG_PATH tryReadJsonFile, readJsonFile, and writeJsonFile without altering other JSON files', async () => {
    const velaHome = createTemporaryDirectory()
    vi.stubEnv('AI_NOVEL_VELA_HOME', velaHome)
    const target = createTemporaryDirectory()
    vi.stubEnv('AI_NOVEL_APP_DATA_HOME', target)
    const configUtils = await import('../config-utils')
    const migration = await import('../../services/global-data-migration')
    const result = migration.runGlobalDataMigration({
      legacySource: velaHome,
      canonicalTarget: target,
      userData: createTemporaryDirectory(),
      exclusiveAccess: true,
    })
    migration.activateGlobalData(result)

    fs.writeFileSync(
      configUtils.GLOBAL_CONFIG_PATH,
      JSON.stringify({
        theme: 'dark',
        defaultModelId: 'model-1',
        stageModelIds: { review: 'model-1' },
        autoSaveInterval: 30,
        customSetting: 'preserve-me',
      }),
      'utf-8',
    )

    const loaded = configUtils.tryReadJsonFile<Record<string, unknown>>(configUtils.GLOBAL_CONFIG_PATH)
    expect(loaded).toEqual({
      status: 'ok',
      value: {
        theme: 'dark',
        defaultModelId: 'model-1',
        stageModelIds: { review: 'model-1' },
        customSetting: 'preserve-me',
      },
    })
    expect(loaded.status === 'ok' && Object.hasOwn(loaded.value, 'autoSaveInterval')).toBe(false)

    const fallbackLoaded = configUtils.readJsonFile<Record<string, unknown>>(
      configUtils.GLOBAL_CONFIG_PATH,
      {},
    )
    expect(Object.hasOwn(fallbackLoaded, 'autoSaveInterval')).toBe(false)
    expect(fallbackLoaded.defaultModelId).toBe('model-1')

    configUtils.writeJsonFile(configUtils.GLOBAL_CONFIG_PATH, {
      ...(loaded.status === 'ok' ? loaded.value : {}),
      defaultModelId: 'model-2',
      autoSaveInterval: 60,
    })
    const diskConfig = JSON.parse(fs.readFileSync(configUtils.GLOBAL_CONFIG_PATH, 'utf-8')) as Record<string, unknown>
    expect(diskConfig).toEqual({
      theme: 'dark',
      defaultModelId: 'model-2',
      stageModelIds: { review: 'model-1' },
      customSetting: 'preserve-me',
    })
    expect(Object.hasOwn(diskConfig, 'autoSaveInterval')).toBe(false)

    const otherJsonPath = path.join(target, 'other.json')
    configUtils.writeJsonFile(otherJsonPath, { autoSaveInterval: 45, label: 'keep' })
    expect(JSON.parse(fs.readFileSync(otherJsonPath, 'utf-8'))).toEqual({ autoSaveInterval: 45, label: 'keep' })
    expect(configUtils.tryReadJsonFile(otherJsonPath)).toEqual({
      status: 'ok',
      value: { autoSaveInterval: 45, label: 'keep' },
    })
  })
})
