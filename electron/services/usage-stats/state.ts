import { localDay } from '../../../src/shared/writing-stats'
import {
  acceptUsageReport,
  CURRENT_USAGE_REPORT_FORMAT,
  isoWeekOf,
  USAGE_REPORT_FORMAT_VERSION,
  type AppVersion,
  type UsageReport,
  type UsageReportFields,
  type UsageReportV2,
} from '../../../src/shared/usage-report'
import type { BooleanUsedFeature, SentUsageReport, UsedFeature, YesNoUsedFeature } from '../../../src/shared/usage-stats'

type WeeklyFields = UsageReportFields<'weekly'>
export type Possession = Extract<keyof WeeklyFields, `has${string}`>
export type NewcomerStep = UsageReportFields<'newcomer_step'>['step']
export type ConnectionFailure = UsageReportFields<'first_connection_failure'>['failure']
export type WorkMode = Exclude<WeeklyFields['primary_work_mode'], 'none' | 'mixed'>
export type WritingSkillTier = WeeklyFields['writing_skill_tier']
export type WeeklyFurthestStage = WeeklyFields['weekly_furthest_stage']
export type InlineActionBucket = Exclude<WeeklyFields['dominant_inline_action'], 'none'>
export type GenerationFailureBucket = Exclude<WeeklyFields['dominant_generation_failure'], 'none'>
export type ImportOutcomeKind = Exclude<WeeklyFields['import_outcome'], 'none' | 'mixed'>
export type RevisionOutcomeEvent = 'applied' | 'discarded'
export type InlineOutcomeEvent = 'accepted' | 'dismissed'
type FirstProjectStep = Extract<NewcomerStep, `first_project_${string}`>
type Milestone = NewcomerStep | 'first_connection_failure'

export type UsageEvent =
  | { readonly kind: 'used'; readonly feature: UsedFeature }
  | { readonly kind: 'reached'; readonly step: NewcomerStep }
  | { readonly kind: 'connection-failed'; readonly failure: ConnectionFailure }
  | { readonly kind: 'finalized-chapter' }
  | { readonly kind: 'stage'; readonly stage: WeeklyFurthestStage }
  | { readonly kind: 'revision-outcome'; readonly outcome: RevisionOutcomeEvent }
  | { readonly kind: 'inline-outcome'; readonly outcome: InlineOutcomeEvent }
  | { readonly kind: 'inline-action'; readonly action: InlineActionBucket }
  | { readonly kind: 'generation-failed'; readonly failure: GenerationFailureBucket }
  | { readonly kind: 'import-outcome'; readonly outcome: ImportOutcomeKind }
  | { readonly kind: 'work-changed' }

export interface UsageProfile {
  readonly appVersion: AppVersion
  readonly platform: WeeklyFields['platform']
  readonly modelEndpoint: WeeklyFields['modelEndpoint']
  readonly has: readonly Possession[]
  readonly writingSkillTier?: WritingSkillTier
}

export interface WorkSampleExtra {
  readonly finalizedChars?: number
  readonly workModes?: readonly WorkMode[]
  readonly writingSkillTier?: WritingSkillTier
}

export interface WorkSampleSnapshot {
  readonly has: readonly Possession[]
  readonly finalizedChapters: number
  readonly extra?: WorkSampleExtra
}

export interface UsageState {
  readonly enabledMonday: string
  readonly newcomer: boolean
  readonly reached: readonly Milestone[]
  readonly longestWorkChapters: number
  readonly longestWorkChars: number
  readonly week: {
    readonly monday: string
    readonly id: string
    readonly days: readonly string[]
    readonly used: readonly UsedFeature[]
    readonly has: readonly Possession[]
    readonly workModes: readonly WorkMode[]
    readonly finalizedCount: number
    readonly writingSkillTier: WritingSkillTier
    readonly furthestStage: WeeklyFurthestStage
    readonly revisionApplied: number
    readonly revisionDiscarded: number
    readonly inlineAccepted: number
    readonly inlineDismissed: number
    readonly inlineActions: Readonly<Partial<Record<InlineActionBucket, number>>>
    readonly generationFailures: Readonly<Partial<Record<GenerationFailureBucket, number>>>
    readonly importCompleted: boolean
    readonly importFailedOrAbandoned: boolean
    readonly profile: UsageProfile
  }
  readonly outbox: readonly UsageReport[]
  readonly sentNewcomerReports: readonly SentUsageReport[]
  readonly lastSentAt: string | null
}

type NewId = () => string

const WEEK_MS = 7 * 86_400_000
const weeklyFormat = CURRENT_USAGE_REPORT_FORMAT.weekly
const weeklyFieldNames = Object.keys(weeklyFormat)
const BOOLEAN_USED_FEATURES = weeklyFieldNames.filter(
  (name): name is BooleanUsedFeature => name.startsWith('used') && !name.startsWith('used_'),
)
const YES_NO_USED_FEATURES = weeklyFieldNames.filter(
  (name): name is YesNoUsedFeature => name.startsWith('used_'),
)
const ALL_USED_FEATURES: readonly UsedFeature[] = [...BOOLEAN_USED_FEATURES, ...YES_NO_USED_FEATURES]
const POSSESSIONS = weeklyFieldNames.filter((name): name is Possession => name.startsWith('has'))

const PLATFORMS = weeklyFormat.platform
const MODEL_ENDPOINTS = weeklyFormat.modelEndpoint
const WORK_MODES: readonly WorkMode[] = weeklyFormat.primary_work_mode.filter(
  (mode): mode is WorkMode => mode !== 'none' && mode !== 'mixed',
)
const WRITING_SKILL_TIERS: readonly WritingSkillTier[] = weeklyFormat.writing_skill_tier
const FURTHEST_STAGES: readonly WeeklyFurthestStage[] = weeklyFormat.weekly_furthest_stage
const INLINE_ACTIONS: readonly InlineActionBucket[] = weeklyFormat.dominant_inline_action.filter(
  (action): action is InlineActionBucket => action !== 'none',
)
const GENERATION_FAILURES: readonly GenerationFailureBucket[] = weeklyFormat.dominant_generation_failure.filter(
  (failure): failure is GenerationFailureBucket => failure !== 'none',
)
const FIRST_PROJECT_STEPS: readonly FirstProjectStep[] = CURRENT_USAGE_REPORT_FORMAT.newcomer_step.step.filter(
  (step): step is FirstProjectStep => step.startsWith('first_project_'),
)

const STAGE_BY_FEATURE: Readonly<Partial<Record<UsedFeature, WeeklyFurthestStage>>> = {
  usedSingleChapter: 'draft',
  usedBatchWriting: 'draft',
  usedSelectionAi: 'draft',
  usedAnnotationRewrite: 'draft',
  usedReview: 'review',
  usedRevision: 'review',
  used_blueprint_inference: 'blueprint',
}

function mondayOf(now: Date): string {
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7))
  return localDay(monday)
}

const utcDay = (day: string) => new Date(`${day}T00:00:00Z`)
const including = <T>(list: readonly T[], item: T): readonly T[] => list.includes(item) ? list : [...list, item]
const flags = <Name extends string>(names: readonly Name[], on: readonly string[]) =>
  Object.fromEntries(names.map(name => [name, on.includes(name)])) as Record<Name, boolean>
const yesNoFlags = <Name extends string>(names: readonly Name[], on: readonly string[]) =>
  Object.fromEntries(names.map(name => [name, on.includes(name) ? 'yes' : 'no'])) as Record<Name, 'yes' | 'no'>

export function maxWritingSkillTier(left: WritingSkillTier | undefined, right: WritingSkillTier | undefined): WritingSkillTier {
  const leftRank = left ? WRITING_SKILL_TIERS.indexOf(left) : 0
  const rightRank = right ? WRITING_SKILL_TIERS.indexOf(right) : 0
  return WRITING_SKILL_TIERS[Math.max(leftRank, rightRank, 0)]!
}

function maxStage(left: WeeklyFurthestStage, right: WeeklyFurthestStage): WeeklyFurthestStage {
  return FURTHEST_STAGES[Math.max(FURTHEST_STAGES.indexOf(left), FURTHEST_STAGES.indexOf(right), 0)]!
}

const incrementBucket = <Key extends string>(
  counts: Readonly<Partial<Record<Key, number>>>,
  key: Key,
): Readonly<Partial<Record<Key, number>>> => ({ ...counts, [key]: (counts[key] ?? 0) + 1 })

function dominantBucket<Key extends string>(
  order: readonly Key[],
  counts: Readonly<Partial<Record<Key, number>>>,
): Key | 'none' {
  let best: Key | 'none' = 'none'
  let bestCount = 0
  for (const key of order) {
    const count = counts[key] ?? 0
    if (count > bestCount) {
      best = key
      bestCount = count
    }
  }
  return best
}

const newWeek = (now: Date, profile: UsageProfile, newId: NewId): UsageState['week'] => ({
  monday: mondayOf(now),
  id: newId(),
  days: [localDay(now)],
  used: [],
  has: [],
  workModes: [],
  finalizedCount: 0,
  writingSkillTier: 'none',
  furthestStage: 'none',
  revisionApplied: 0,
  revisionDiscarded: 0,
  inlineAccepted: 0,
  inlineDismissed: 0,
  inlineActions: {},
  generationFailures: {},
  importCompleted: false,
  importFailedOrAbandoned: false,
  profile,
})

export function enabledState(now: Date, newcomer: boolean, profile: UsageProfile, newId: NewId): UsageState {
  return {
    enabledMonday: mondayOf(now),
    newcomer,
    reached: [],
    longestWorkChapters: 0,
    longestWorkChars: 0,
    week: newWeek(now, profile, newId),
    outbox: [],
    sentNewcomerReports: [],
    lastSentAt: null,
  }
}

function statsAge({ enabledMonday, week }: UsageState): WeeklyFields['statsAge'] {
  const weeks = Math.round((utcDay(week.monday).getTime() - utcDay(enabledMonday).getTime()) / WEEK_MS) + 1
  if (weeks <= 1) return 'week_1'
  if (weeks <= 4) return 'weeks_2_4'
  return weeks <= 12 ? 'weeks_5_12' : 'weeks_13_plus'
}

function daysOpened(days: number): WeeklyFields['daysOpened'] {
  if (days <= 1) return '1'
  return days <= 3 ? '2-3' : '4-7'
}

function chapterBand(chapters: number): WeeklyFields['longestWorkChapters'] {
  if (chapters === 0) return '0'
  if (chapters < 10) return '1-9'
  if (chapters < 50) return '10-49'
  if (chapters < 100) return '50-99'
  return chapters < 300 ? '100-299' : '300+'
}

function weeklyFinalizedBand(count: number): WeeklyFields['weekly_finalized_chapters'] {
  if (count <= 0) return '0'
  if (count <= 2) return '1_2'
  if (count <= 5) return '3_5'
  return count <= 10 ? '6_10' : '11_plus'
}

function charsBand(chars: number): WeeklyFields['longest_work_chars_bucket'] {
  if (chars <= 0) return 'none'
  if (chars < 30_000) return 'under_30k'
  if (chars < 100_000) return '30k_100k'
  return chars < 300_000 ? '100k_300k' : '300k_plus'
}

function primaryWorkMode(modes: readonly WorkMode[]): WeeklyFields['primary_work_mode'] {
  if (modes.length === 0) return 'none'
  return modes.length === 1 ? modes[0]! : 'mixed'
}

function outcomeTendency<Positive extends string, Negative extends string>(
  positive: number,
  negative: number,
  mostlyPositive: Positive,
  mostlyNegative: Negative,
): 'none' | 'mixed' | Positive | Negative {
  const total = positive + negative
  if (total <= 0) return 'none'
  if (positive * 10 >= total * 7) return mostlyPositive
  if (negative * 10 >= total * 7) return mostlyNegative
  return 'mixed'
}

function importOutcomeOf(completed: boolean, failedOrAbandoned: boolean): WeeklyFields['import_outcome'] {
  if (completed && failedOrAbandoned) return 'mixed'
  if (completed) return 'completed'
  return failedOrAbandoned ? 'failed_or_abandoned' : 'none'
}

export function weeklyReport(state: UsageState): UsageReportV2 {
  const { week } = state
  const { profile } = week
  return {
    formatVersion: USAGE_REPORT_FORMAT_VERSION,
    kind: 'weekly',
    id: week.id,
    fields: {
      week: isoWeekOf(utcDay(week.monday)),
      appVersion: profile.appVersion,
      platform: profile.platform,
      statsAge: statsAge(state),
      daysOpened: daysOpened(week.days.length),
      longestWorkChapters: chapterBand(state.longestWorkChapters),
      modelEndpoint: profile.modelEndpoint,
      ...flags(BOOLEAN_USED_FEATURES, week.used),
      ...flags(POSSESSIONS, [...week.has, ...profile.has]),
      primary_work_mode: primaryWorkMode(week.workModes),
      weekly_finalized_chapters: weeklyFinalizedBand(week.finalizedCount),
      longest_work_chars_bucket: charsBand(state.longestWorkChars),
      writing_skill_tier: maxWritingSkillTier(week.writingSkillTier, profile.writingSkillTier),
      ...yesNoFlags(YES_NO_USED_FEATURES, week.used),
      weekly_furthest_stage: week.furthestStage,
      revision_outcome: outcomeTendency(week.revisionApplied, week.revisionDiscarded, 'mostly_applied', 'mostly_discarded'),
      inline_ai_outcome: outcomeTendency(week.inlineAccepted, week.inlineDismissed, 'mostly_accepted', 'mostly_dismissed'),
      dominant_inline_action: dominantBucket(INLINE_ACTIONS, week.inlineActions),
      dominant_generation_failure: dominantBucket(GENERATION_FAILURES, week.generationFailures),
      import_outcome: importOutcomeOf(week.importCompleted, week.importFailedOrAbandoned),
    },
  }
}

export function openedAt(state: UsageState, now: Date, profile: UsageProfile, newId: NewId): UsageState {
  if (mondayOf(now) <= state.week.monday) return { ...state, week: { ...state.week, days: including(state.week.days, localDay(now)), profile } }
  return {
    ...state,
    outbox: [...state.outbox.filter(report => report.kind !== 'weekly'), weeklyReport(state)],
    week: newWeek(now, profile, newId),
  }
}

export function used(state: UsageState, feature: UsedFeature): UsageState {
  const stage = STAGE_BY_FEATURE[feature]
  return {
    ...state,
    week: {
      ...state.week,
      used: including(state.week.used, feature),
      ...(stage ? { furthestStage: maxStage(state.week.furthestStage, stage) } : {}),
    },
  }
}

export function sawWork(
  state: UsageState,
  has: readonly Possession[],
  finalizedChapters: number,
  extra?: WorkSampleExtra,
): UsageState {
  return {
    ...state,
    longestWorkChapters: Math.max(state.longestWorkChapters, finalizedChapters),
    longestWorkChars: Math.max(state.longestWorkChars, extra?.finalizedChars ?? 0),
    week: {
      ...state.week,
      has: has.reduce(including, state.week.has),
      workModes: (extra?.workModes ?? []).reduce(including, state.week.workModes),
      writingSkillTier: maxWritingSkillTier(state.week.writingSkillTier, extra?.writingSkillTier),
    },
  }
}

function reach(state: UsageState, milestone: Milestone, report: UsageReport): UsageState {
  if (!state.newcomer || state.reached.includes(milestone)) return state
  if (
    (FIRST_PROJECT_STEPS as readonly Milestone[]).includes(milestone)
    && FIRST_PROJECT_STEPS.some(step => state.reached.includes(step))
  ) return state
  return { ...state, reached: [...state.reached, milestone], outbox: [...state.outbox, report] }
}

export function reachedStep(state: UsageState, step: NewcomerStep, newId: NewId): UsageState {
  const { appVersion, platform } = state.week.profile
  return reach(state, step, { formatVersion: USAGE_REPORT_FORMAT_VERSION, kind: 'newcomer_step', id: newId(), fields: { appVersion, platform, step } })
}

export function connectionFailed(state: UsageState, failure: ConnectionFailure, newId: NewId): UsageState {
  const { appVersion, platform } = state.week.profile
  return reach(state, 'first_connection_failure', {
    formatVersion: USAGE_REPORT_FORMAT_VERSION, kind: 'first_connection_failure', id: newId(), fields: { appVersion, platform, failure },
  })
}

function applyUsageEvent(state: UsageState, event: UsageEvent, newId: NewId): UsageState {
  switch (event.kind) {
    case 'used':
      return used(state, event.feature)
    case 'reached':
      return reachedStep(state, event.step, newId)
    case 'connection-failed':
      return connectionFailed(state, event.failure, newId)
    case 'finalized-chapter':
      return {
        ...state,
        week: {
          ...state.week,
          finalizedCount: state.week.finalizedCount + 1,
          furthestStage: maxStage(state.week.furthestStage, 'finalized'),
        },
      }
    case 'stage':
      return {
        ...state,
        week: { ...state.week, furthestStage: maxStage(state.week.furthestStage, event.stage) },
      }
    case 'revision-outcome':
      return {
        ...state,
        week: {
          ...state.week,
          revisionApplied: state.week.revisionApplied + (event.outcome === 'applied' ? 1 : 0),
          revisionDiscarded: state.week.revisionDiscarded + (event.outcome === 'discarded' ? 1 : 0),
          furthestStage: maxStage(state.week.furthestStage, 'review'),
        },
      }
    case 'inline-outcome':
      return {
        ...state,
        week: {
          ...state.week,
          inlineAccepted: state.week.inlineAccepted + (event.outcome === 'accepted' ? 1 : 0),
          inlineDismissed: state.week.inlineDismissed + (event.outcome === 'dismissed' ? 1 : 0),
          furthestStage: maxStage(state.week.furthestStage, 'draft'),
        },
      }
    case 'inline-action':
      return {
        ...state,
        week: {
          ...state.week,
          inlineActions: incrementBucket(state.week.inlineActions, event.action),
          furthestStage: maxStage(state.week.furthestStage, 'draft'),
        },
      }
    case 'generation-failed':
      return {
        ...state,
        week: {
          ...state.week,
          generationFailures: incrementBucket(state.week.generationFailures, event.failure),
        },
      }
    case 'import-outcome':
      return {
        ...state,
        week: {
          ...state.week,
          importCompleted: state.week.importCompleted || event.outcome === 'completed',
          importFailedOrAbandoned: state.week.importFailedOrAbandoned || event.outcome === 'failed_or_abandoned',
        },
      }
    case 'work-changed':
      return state
  }
}

export function applyUsageEvents(state: UsageState, events: readonly UsageEvent[], newId: NewId): UsageState {
  return events.reduce((current, event) => applyUsageEvent(current, event, newId), state)
}

export function answered(state: UsageState, report: UsageReport, status: number, now: Date): UsageState {
  const outbox = state.outbox.filter(queued => queued.id !== report.id)
  if (outbox.length === state.outbox.length) return state
  if (status === 204) {
    const sentAt = now.toISOString()
    return {
      ...state, outbox, lastSentAt: sentAt,
      sentNewcomerReports: report.kind === 'weekly' ? state.sentNewcomerReports : [...state.sentNewcomerReports, { fields: report.fields, sentAt }],
    }
  }
  return status >= 400 && status < 500 && status !== 429 ? { ...state, outbox } : state
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const isDay = (value: unknown): value is string => typeof value === 'string' && DAY.test(value) && !Number.isNaN(utcDay(value).getTime())
const isNonNegativeInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

const optNonNegInt = (value: unknown, fallback: number): number | null =>
  value === undefined ? fallback : isNonNegativeInt(value) ? value : null

const optBool = (value: unknown, fallback: boolean): boolean | null =>
  value === undefined ? fallback : typeof value === 'boolean' ? value : null

const parseEnum = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : null

const optEnum = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T | null =>
  value === undefined ? fallback : parseEnum(value, allowed)

const parseList = <T>(value: unknown, parseItem: (item: unknown) => T | null): readonly T[] | null => {
  if (!Array.isArray(value)) return null
  const out: T[] = []
  for (const item of value) {
    const parsed = parseItem(item)
    if (parsed === null) return null
    out.push(parsed)
  }
  return out
}

const parseEnumList = <T extends string>(value: unknown, allowed: readonly T[]): readonly T[] | null =>
  parseList(value, item => parseEnum(item, allowed))

const optEnumList = <T extends string>(value: unknown, allowed: readonly T[]): readonly T[] | null =>
  value === undefined ? [] : parseEnumList(value, allowed)

function parseCountMap<Key extends string>(
  value: unknown,
  allowed: readonly Key[],
): Readonly<Partial<Record<Key, number>>> | null {
  const out: Partial<Record<Key, number>> = {}
  if (value === undefined) return out
  if (!isRecord(value)) return null
  for (const [key, count] of Object.entries(value)) {
    const parsedKey = parseEnum(key, allowed)
    if (parsedKey === null || !isNonNegativeInt(count)) return null
    out[parsedKey] = count
  }
  return out
}

function parseProfile(raw: unknown): UsageProfile | null {
  if (!isRecord(raw) || typeof raw.appVersion !== 'string') return null
  const platform = parseEnum(raw.platform, PLATFORMS)
  const modelEndpoint = parseEnum(raw.modelEndpoint, MODEL_ENDPOINTS)
  const has = parseEnumList(raw.has, POSSESSIONS)
  const writingSkillTier = raw.writingSkillTier === undefined ? undefined : parseEnum(raw.writingSkillTier, WRITING_SKILL_TIERS)
  if (platform === null || modelEndpoint === null || has === null || writingSkillTier === null) return null
  return {
    appVersion: raw.appVersion as AppVersion,
    platform,
    modelEndpoint,
    has,
    ...(writingSkillTier !== undefined ? { writingSkillTier } : {}),
  }
}

export function parseUsageState(value: unknown): UsageState | null {
  if (!isRecord(value) || !isRecord(value.week)) return null
  const { week } = value
  if (!isDay(value.enabledMonday) || typeof value.newcomer !== 'boolean' || !isNonNegativeInt(value.longestWorkChapters)) return null
  if (value.lastSentAt !== null && typeof value.lastSentAt !== 'string') return null
  if (!isDay(week.monday) || typeof week.id !== 'string') return null

  const longestWorkChars = optNonNegInt(value.longestWorkChars, 0)
  const reached = parseList(value.reached, item => typeof item === 'string' ? item as Milestone : null)
  const outbox = parseList(value.outbox, item => acceptUsageReport(item) !== null ? item as UsageReport : null)
  const sentNewcomerReports = parseList(value.sentNewcomerReports, item => (
    isRecord(item) && isRecord(item.fields) && typeof item.sentAt === 'string'
      ? { fields: item.fields as UsageReport['fields'], sentAt: item.sentAt }
      : null
  ))
  const days = parseList(week.days, item => isDay(item) ? item : null)
  const usedFeatures = parseEnumList(week.used, ALL_USED_FEATURES)
  const has = parseEnumList(week.has, POSSESSIONS)
  const workModes = optEnumList(week.workModes, WORK_MODES)
  const finalizedCount = optNonNegInt(week.finalizedCount, 0)
  const writingSkillTier = optEnum(week.writingSkillTier, WRITING_SKILL_TIERS, 'none')
  const furthestStage = optEnum(week.furthestStage, FURTHEST_STAGES, 'none')
  const revisionApplied = optNonNegInt(week.revisionApplied, 0)
  const revisionDiscarded = optNonNegInt(week.revisionDiscarded, 0)
  const inlineAccepted = optNonNegInt(week.inlineAccepted, 0)
  const inlineDismissed = optNonNegInt(week.inlineDismissed, 0)
  const inlineActions = parseCountMap(week.inlineActions, INLINE_ACTIONS)
  const generationFailures = parseCountMap(week.generationFailures, GENERATION_FAILURES)
  const importCompleted = optBool(week.importCompleted, false)
  const importFailedOrAbandoned = optBool(week.importFailedOrAbandoned, false)
  const profile = parseProfile(week.profile)

  if (
    longestWorkChars === null
    || reached === null
    || outbox === null
    || sentNewcomerReports === null
    || days === null
    || usedFeatures === null
    || has === null
    || workModes === null
    || finalizedCount === null
    || writingSkillTier === null
    || furthestStage === null
    || revisionApplied === null
    || revisionDiscarded === null
    || inlineAccepted === null
    || inlineDismissed === null
    || inlineActions === null
    || generationFailures === null
    || importCompleted === null
    || importFailedOrAbandoned === null
    || profile === null
  ) return null

  const normalized: UsageState = {
    enabledMonday: value.enabledMonday,
    newcomer: value.newcomer,
    reached,
    longestWorkChapters: value.longestWorkChapters,
    longestWorkChars,
    week: {
      monday: week.monday,
      id: week.id,
      days,
      used: usedFeatures,
      has,
      workModes,
      finalizedCount,
      writingSkillTier,
      furthestStage,
      revisionApplied,
      revisionDiscarded,
      inlineAccepted,
      inlineDismissed,
      inlineActions,
      generationFailures,
      importCompleted,
      importFailedOrAbandoned,
      profile,
    },
    outbox,
    sentNewcomerReports,
    lastSentAt: value.lastSentAt,
  }
  return acceptUsageReport(weeklyReport(normalized)) !== null ? normalized : null
}
