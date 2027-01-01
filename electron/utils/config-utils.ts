import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { GlobalConfig } from '../../src/shared/ipc-channels'
import { GLOBAL_CONFIG_PATH, VELA_HOME, assertGlobalDataReady, assertGlobalPathAccess } from '../services/app-data-locator'
import { retryWhileWindowsFileBusy } from './windows-file-busy-retry'
export { VELA_HOME, GLOBAL_CONFIG_PATH, MODELS_CONFIG_PATH, RECENT_PROJECTS_PATH } from '../services/app-data-locator'

export function ensureVelaHome() {
  assertGlobalDataReady()
  const dirs = [
    VELA_HOME,
    path.join(VELA_HOME, 'prompts'),
    path.join(VELA_HOME, 'logs'),
  ]
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
  }
}

export type JsonFileReadResult<T> =
  | { status: 'missing' }
  | { status: 'ok'; value: T }
  | { status: 'error'; error: unknown }

function isGlobalConfigPath(filePath: string): boolean {
  return path.relative(path.resolve(GLOBAL_CONFIG_PATH), path.resolve(filePath)) === ''
}

function sanitizeGlobalConfigData(filePath: string, value: unknown): unknown {
  return isGlobalConfigPath(filePath) && isGlobalConfigRecord(value)
    ? withoutLegacyGlobalConfigKeys(value)
    : value
}

export function tryReadJsonFile<T>(filePath: string): JsonFileReadResult<T> {
  assertGlobalPathAccess(filePath)
  if (!fs.existsSync(filePath)) return { status: 'missing' }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    return { status: 'ok', value: sanitizeGlobalConfigData(filePath, parsed) as T }
  } catch (error) {
    return { status: 'error', error }
  }
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
  const result = tryReadJsonFile<T>(filePath)
  if (result.status === 'ok') return result.value
  if (result.status === 'error') {
    console.warn('[App Data] 配置不可安全读取，已保留原文件。')
  }
  return fallback
}

const INTERRUPTED_WRITE = /^\d+\.[0-9a-f-]{36}\.tmp$/

function temporaryPrefix(filePath: string): string {
  return `.${path.basename(filePath)}.`
}

export function removeInterruptedJsonWrites(filePath: string): void {
  assertGlobalPathAccess(filePath)
  const directory = path.dirname(filePath)
  const prefix = temporaryPrefix(filePath)
  if (!fs.existsSync(directory)) return
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith(prefix) || !INTERRUPTED_WRITE.test(name.slice(prefix.length))) continue
    retryWhileWindowsFileBusy(() => fs.rmSync(path.join(directory, name), { force: true }))
  }
}

export function writeJsonFile(filePath: string, data: unknown) {
  assertGlobalPathAccess(filePath)
  const payload = sanitizeGlobalConfigData(filePath, data)
  const directory = path.dirname(filePath)
  const temporaryPath = path.join(
    directory,
    `${temporaryPrefix(filePath)}${process.pid}.${randomUUID()}.tmp`,
  )
  let temporaryFile: number | undefined

  fs.mkdirSync(directory, { recursive: true })

  try {
    temporaryFile = fs.openSync(temporaryPath, 'wx', 0o600)
    fs.writeFileSync(temporaryFile, JSON.stringify(payload, null, 2), 'utf-8')
    fs.fsyncSync(temporaryFile)
    fs.closeSync(temporaryFile)
    temporaryFile = undefined

    retryWhileWindowsFileBusy(() => fs.renameSync(temporaryPath, filePath))
  } finally {
    const descriptor = temporaryFile
    if (descriptor !== undefined) {
      ignoreFailureSync(`Failed to close temporary config file ${temporaryPath}`, () => fs.closeSync(descriptor))
    }
    try {
      fs.unlinkSync(temporaryPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        console.warn(`[AI Novel] 清理配置临时文件 ${temporaryPath} 失败:`, error)
      }
    }
  }
}


export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = {
  theme: 'dark',
  defaultModelId: null,
  autoOpenNextChapterAfterFinalize: false,
  editorFontSize: 16,
  editorFontFamily: 'Noto Serif SC',
  proxy: {
    enabled: false,
    type: 'http',
    host: '',
    port: 7890,
  },
}

export function isGlobalConfigRecord(value: unknown): value is GlobalConfig {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function withoutLegacyGlobalConfigKeys(config: GlobalConfig): GlobalConfig {
  if (!isGlobalConfigRecord(config) || !Object.hasOwn(config, 'autoSaveInterval')) return config
  const next: GlobalConfig & { autoSaveInterval?: unknown } = { ...config }
  delete next.autoSaveInterval
  return next
}

export function readGlobalConfig(): GlobalConfig {
  const result = tryReadJsonFile<unknown>(GLOBAL_CONFIG_PATH)
  if (result.status === 'ok' && isGlobalConfigRecord(result.value)) {
    return result.value
  }
  if (result.status === 'error' || (result.status === 'ok' && !isGlobalConfigRecord(result.value))) {
    console.warn('[App Data] 配置不可安全读取，已保留原文件。')
  }
  return { ...DEFAULT_GLOBAL_CONFIG }
}

export function updateGlobalConfig(update: (config: GlobalConfig) => GlobalConfig): boolean {
  const current = tryReadJsonFile<unknown>(GLOBAL_CONFIG_PATH)
  if (current.status === 'missing') {
    writeJsonFile(GLOBAL_CONFIG_PATH, update({ ...DEFAULT_GLOBAL_CONFIG }))
    return true
  }
  if (current.status === 'error' || !isGlobalConfigRecord(current.value)) {
    console.error('[App Data] 全局配置无法解析，已拒绝覆盖:', current.status === 'error' ? current.error : 'root is not an object')
    return false
  }
  writeJsonFile(GLOBAL_CONFIG_PATH, update(current.value))
  return true
}
