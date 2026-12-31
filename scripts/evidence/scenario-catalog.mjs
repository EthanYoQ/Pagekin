import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sha256Text } from './build-manifest.mjs'

export const TIMED_SESSIONS = Object.freeze(['startup-timing', 'library-timing'])
export const IDLE_SESSIONS = Object.freeze(['idle-memory'])
export const PREPARED_SESSIONS = Object.freeze([...TIMED_SESSIONS, ...IDLE_SESSIONS])
export const BUILTIN_PROFILES = Object.freeze(['baseline', 'baseline-all', 'prepared', 'real-model', 'full-mock', 'full'])
export const DEFAULT_CATALOG_DEFAULTS = Object.freeze({ platform: 'win32', architecture: 'x64', locale: 'zh-CN', theme: 'light', variant: 'default' })
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

export const isScenarioTable = exportName => /(^|_)SCENARIOS$/u.test(exportName)
export const scenarioRunKey = ({ scenarioId, platform, architecture, locale, theme, mode, variant }) =>
  [scenarioId, platform, architecture, locale, theme, mode, variant].join('|')

export function classifyScenarioMode(scenarioId, definition) {
  if (TIMED_SESSIONS.includes(scenarioId)) return 'timed'
  if (IDLE_SESSIONS.includes(scenarioId)) return 'idle'
  if (definition?.real) return 'real-model'
  if (definition?.model) return 'mock'
  return 'static'
}

export async function loadRedesignDefinitions(redesignDir) {
  const resolvedDir = path.resolve(redesignDir)
  const files = fs.readdirSync(resolvedDir).filter(name => /(^|-)scenarios\.mjs$/u.test(name)).sort(cmp)
  const modules = await Promise.all(files.map(name => import(pathToFileURL(path.join(resolvedDir, name)).href)))
  const scenarios = {}
  const definedIn = new Map()
  let baselineSessions = {}
  files.forEach((file, index) => {
    const mod = modules[index]
    if (file === 'scenarios.mjs' && mod.BASELINE_SESSIONS && typeof mod.BASELINE_SESSIONS === 'object') baselineSessions = mod.BASELINE_SESSIONS
    for (const [exportName, table] of Object.entries(mod)) {
      if (!isScenarioTable(exportName)) continue
      for (const [name, scenario] of Object.entries(table)) {
        const where = `${file}:${exportName}`
        if (definedIn.has(name)) throw new Error(`DUPLICATE_SCENARIO:${name}:${definedIn.get(name)}:${where}`)
        definedIn.set(name, where)
        scenarios[name] = scenario
      }
    }
  })
  return { scenarios, baselineSessions, preparedSessions: [...PREPARED_SESSIONS] }
}

export function expandScenarioNames(requestedNames, { scenarios, baselineSessions }) {
  const expanded = []
  const seen = new Set()
  const add = name => { if (!seen.has(name)) { seen.add(name); expanded.push(name) } }
  for (const name of requestedNames) {
    if (name === 'baseline-all') {
      for (const leaf of Object.values(baselineSessions).flat()) {
        if (!Object.hasOwn(scenarios, leaf)) throw new Error(`UNKNOWN_BASELINE_SCENARIO:${leaf}`)
        add(leaf)
      }
      continue
    }
    if (!Object.hasOwn(scenarios, name) && !PREPARED_SESSIONS.includes(name)) throw new Error(`UNKNOWN_SCENARIO:${name}`)
    add(name)
  }
  return expanded
}

function selectProfileScenarios(profile, loaded) {
  const allDefined = Object.keys(loaded.scenarios).sort(cmp)
  if (profile === 'baseline' || profile === 'baseline-all') return expandScenarioNames(['baseline-all'], loaded)
  if (profile === 'prepared') return [...PREPARED_SESSIONS]
  if (profile === 'real-model') return allDefined.filter(name => Boolean(loaded.scenarios[name]?.real))
  if (profile === 'full-mock') return [...allDefined.filter(name => !loaded.scenarios[name]?.real), ...PREPARED_SESSIONS]
  if (profile === 'full') return [...allDefined, ...PREPARED_SESSIONS]
  throw new Error(`UNKNOWN_PROFILE:${profile}`)
}

function finalizeCatalog(profile, rawEntries) {
  const byKey = new Map()
  for (const entry of rawEntries) {
    const key = scenarioRunKey(entry)
    if (!byKey.has(key)) byKey.set(key, { ...entry, key })
  }
  const entries = [...byKey.values()].sort((a, b) => cmp(a.key, b.key))
  return { schemaVersion: 1, profile, totalExpected: entries.length, entries, digest: sha256Text(JSON.stringify(entries.map(e => e.key))) }
}

export function normalizeCatalogObject(raw, defaults = DEFAULT_CATALOG_DEFAULTS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('CATALOG_FILE_INVALID')
  const profile = typeof raw.profile === 'string' && raw.profile.length > 0 ? raw.profile : 'custom'
  const list = Array.isArray(raw.entries) ? raw.entries : Array.isArray(raw.scenarios) ? raw.scenarios : null
  if (!list) throw new Error('CATALOG_ENTRIES_MISSING')
  const normalized = list.map(item => {
    if (typeof item === 'string') return { scenarioId: item, ...defaults, mode: 'static' }
    if (!item || typeof item !== 'object' || typeof item.scenarioId !== 'string' || item.scenarioId.length === 0) throw new Error('CATALOG_ENTRY_INVALID')
    return {
      scenarioId: item.scenarioId,
      platform: item.platform ?? defaults.platform, architecture: item.architecture ?? defaults.architecture,
      locale: item.locale ?? defaults.locale, theme: item.theme ?? defaults.theme,
      mode: item.mode ?? 'static', variant: item.variant ?? defaults.variant,
    }
  })
  return finalizeCatalog(profile, normalized)
}

export async function buildExpectedCatalog({
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  redesignDir = path.join(repoRoot, 'scripts', 'redesign'),
  profile = 'baseline',
  platform = DEFAULT_CATALOG_DEFAULTS.platform, architecture = DEFAULT_CATALOG_DEFAULTS.architecture,
  locale = DEFAULT_CATALOG_DEFAULTS.locale, themes = ['light'], variant = DEFAULT_CATALOG_DEFAULTS.variant,
  explicitScenarios = null, definitions = null,
} = {}) {
  if (!Array.isArray(themes) || themes.length === 0) throw new Error('INVALID_THEMES')
  const loaded = definitions ?? await loadRedesignDefinitions(redesignDir)
  const names = Array.isArray(explicitScenarios) ? expandScenarioNames(explicitScenarios, loaded) : selectProfileScenarios(profile, loaded)
  const rawEntries = []
  for (const scenarioId of names) {
    const definition = loaded.scenarios[scenarioId]
    if (definition?.requires?.platform && definition.requires.platform !== platform) continue
    const mode = classifyScenarioMode(scenarioId, definition)
    const applicableThemes = definition?.requires?.theme ? themes.filter(theme => theme === definition.requires.theme) : themes
    for (const theme of applicableThemes) rawEntries.push({ scenarioId, platform, architecture, locale, theme, mode, variant })
  }
  return finalizeCatalog(profile, rawEntries)
}

export function loadCatalogFile(filePath, defaults = DEFAULT_CATALOG_DEFAULTS) {
  return normalizeCatalogObject(JSON.parse(fs.readFileSync(filePath, 'utf8')), defaults)
}
