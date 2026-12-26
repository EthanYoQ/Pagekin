import { localDay } from '../../../src/shared/writing-stats'
import {
  acceptUsageReport,
  isoWeekOf,
  USAGE_REPORT_FORMAT_VERSION,
  USAGE_REPORT_FORMATS,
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
export type ImportOutcomeKind = Exclude<WeeklyFields['import_outcome'], 'none'>
export type RevisionOutcomeEvent = 'applied' | 'discarded'
export type InlineOutcomeEvent = 'accepted' | 'dismissed'
type Milestone = NewcomerStep | 'first_connection_failure'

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
const weeklyFieldNames = Object.keys(USAGE_REPORT_FORMATS[USAGE_REPORT_FORMAT_VERSION]!.weekly!)
const BOOLEAN_USED_FEATURES = weeklyFieldNames.filter(name => name.startsWith('used') && !name.startsWith('used_')) as BooleanUsedFeature[]
const YES_NO_USED_FEATURES = weeklyFieldNames.filter(name => name.startsWith('used_')) as YesNoUsedFeature[]
const ALL_USED_FEATURES: readonly UsedFeature[] = [...BOOLEAN_USED_FEATURES, ...YES_NO_USED_FEATURES]
const POSSESSIONS = weeklyFieldNames.filter(name => name.startsWith('has')) as Possession[]

const WORK_MODES: readonly WorkMode[] = ['original', 'imitation', 'manuscript_continuation']
const WRITING_SKILL_TIERS: readonly WritingSkillTier[] = ['none', 'builtin_only', 'custom_single', 'custom_bundle']
const FURTHEST_STAGES: readonly WeeklyFurthestStage[] = ['none', 'setup', 'outline', 'characters', 'blueprint', 'draft', 'review', 'finalized']
const INLINE_ACTIONS: readonly InlineActionBucket[] = ['polish', 'expand', 'condense', 'rewrite', 'continue']
const GENERATION_FAILURES: readonly GenerationFailureBucket[] = [
  'context_overflow', 'timeout_or_network', 'rate_limit_or_quota', 'auth_or_endpoint', 'parse_or_contract', 'source_changed', 'other',
]
const FIRST_PROJECT_STEPS: readonly NewcomerStep[] = ['first_project_original', 'first_project_imitation', 'first_project_manuscript']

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

export const finalizedChapter = (state: UsageState): UsageState => ({
  ...state,
  week: {
    ...state.week,
    finalizedCount: state.week.finalizedCount + 1,
    furthestStage: maxStage(state.week.furthestStage, 'finalized'),
  },
})

export const reachedStage = (state: UsageState, stage: WeeklyFurthestStage): UsageState => ({
  ...state,
  week: { ...state.week, furthestStage: maxStage(state.week.furthestStage, stage) },
})

export const recordedRevisionOutcome = (state: UsageState, outcome: RevisionOutcomeEvent): UsageState => ({
  ...state,
  week: {
    ...state.week,
    revisionApplied: state.week.revisionApplied + (outcome === 'applied' ? 1 : 0),
    revisionDiscarded: state.week.revisionDiscarded + (outcome === 'discarded' ? 1 : 0),
    furthestStage: maxStage(state.week.furthestStage, 'review'),
  },
})

export const recordedInlineOutcome = (state: UsageState, outcome: InlineOutcomeEvent): UsageState => ({
  ...state,
  week: {
    ...state.week,
    inlineAccepted: state.week.inlineAccepted + (outcome === 'accepted' ? 1 : 0),
    inlineDismissed: state.week.inlineDismissed + (outcome === 'dismissed' ? 1 : 0),
    furthestStage: maxStage(state.week.furthestStage, 'draft'),
  },
})

export const recordedInlineAction = (state: UsageState, action: InlineActionBucket): UsageState => ({
  ...state,
  week: {
    ...state.week,
    inlineActions: incrementBucket(state.week.inlineActions, action),
    furthestStage: maxStage(state.week.furthestStage, 'draft'),
  },
})

export const recordedGenerationFailure = (state: UsageState, failure: GenerationFailureBucket): UsageState => ({
  ...state,
  week: {
    ...state.week,
    generationFailures: incrementBucket(state.week.generationFailures, failure),
  },
})

export const recordedImportOutcome = (state: UsageState, outcome: ImportOutcomeKind): UsageState => ({
  ...state,
  week: {
    ...state.week,
    importCompleted: state.week.importCompleted || outcome === 'completed',
    importFailedOrAbandoned: state.week.importFailedOrAbandoned || outcome === 'failed_or_abandoned',
  },
})

function reach(state: UsageState, milestone: Milestone, report: UsageReport): UsageState {
  if (!state.newcomer || state.reached.includes(milestone)) return state
  if (
    FIRST_PROJECT_STEPS.includes(milestone as NewcomerStep)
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
const listOf = (value: unknown, accepts: (item: unknown) => boolean) => Array.isArray(value) && value.every(accepts)
const isNonNegativeInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

function parseCountMap<Key extends string>(
  value: unknown,
  allowed: readonly Key[],
): Readonly<Partial<Record<Key, number>>> | null {
  const out: Partial<Record<Key, number>> = {}
  if (value === undefined) return out
  if (!isRecord(value)) return null
  for (const [key, count] of Object.entries(value)) {
    if (!allowed.includes(key as Key) || !isNonNegativeInt(count)) return null
    out[key as Key] = count
  }
  return out
}

export function parseUsageState(value: unknown): UsageState | null {
  if (!isRecord(value) || !isRecord(value.week)) return null
  const { week } = value
  const rawProfile = week.profile
  if (!isRecord(rawProfile)) return null
  const longestWorkChars = value.longestWorkChars === undefined ? 0 : value.longestWorkChars
  const workModes = week.workModes === undefined ? [] : week.workModes
  const finalizedCount = week.finalizedCount === undefined ? 0 : week.finalizedCount
  const writingSkillTier = week.writingSkillTier === undefined ? 'none' : week.writingSkillTier
  const profileWritingSkillTier = rawProfile.writingSkillTier === undefined ? undefined : rawProfile.writingSkillTier
  const furthestStage = week.furthestStage === undefined ? 'none' : week.furthestStage
  const revisionApplied = week.revisionApplied === undefined ? 0 : week.revisionApplied
  const revisionDiscarded = week.revisionDiscarded === undefined ? 0 : week.revisionDiscarded
  const inlineAccepted = week.inlineAccepted === undefined ? 0 : week.inlineAccepted
  const inlineDismissed = week.inlineDismissed === undefined ? 0 : week.inlineDismissed
  const importCompleted = week.importCompleted === undefined ? false : week.importCompleted
  const importFailedOrAbandoned = week.importFailedOrAbandoned === undefined ? false : week.importFailedOrAbandoned
  const inlineActions = parseCountMap(week.inlineActions, INLINE_ACTIONS)
  const generationFailures = parseCountMap(week.generationFailures, GENERATION_FAILURES)

  const valid = isDay(value.enabledMonday)
    && typeof value.newcomer === 'boolean'
    && isNonNegativeInt(value.longestWorkChapters)
    && isNonNegativeInt(longestWorkChars)
    && (value.lastSentAt === null || typeof value.lastSentAt === 'string')
    && listOf(value.reached, item => typeof item === 'string')
    && listOf(value.outbox, item => acceptUsageReport(item) !== null)
    && listOf(value.sentNewcomerReports, item => isRecord(item) && isRecord(item.fields) && typeof item.sentAt === 'string')
    && isDay(week.monday)
    && typeof week.id === 'string'
    && listOf(week.days, isDay)
    && listOf(week.used, item => ALL_USED_FEATURES.includes(item as UsedFeature))
    && listOf(week.has, item => POSSESSIONS.includes(item as Possession))
    && listOf(workModes, item => WORK_MODES.includes(item as WorkMode))
    && isNonNegativeInt(finalizedCount)
    && WRITING_SKILL_TIERS.includes(writingSkillTier as WritingSkillTier)
    && (profileWritingSkillTier === undefined || WRITING_SKILL_TIERS.includes(profileWritingSkillTier as WritingSkillTier))
    && FURTHEST_STAGES.includes(furthestStage as WeeklyFurthestStage)
    && isNonNegativeInt(revisionApplied)
    && isNonNegativeInt(revisionDiscarded)
    && isNonNegativeInt(inlineAccepted)
    && isNonNegativeInt(inlineDismissed)
    && inlineActions !== null
    && generationFailures !== null
    && typeof importCompleted === 'boolean'
    && typeof importFailedOrAbandoned === 'boolean'
    && listOf(rawProfile.has, item => POSSESSIONS.includes(item as Possession))

  if (!valid) return null

  const normalized: UsageState = {
    enabledMonday: value.enabledMonday as string,
    newcomer: value.newcomer as boolean,
    reached: value.reached as readonly Milestone[],
    longestWorkChapters: value.longestWorkChapters as number,
    longestWorkChars: longestWorkChars as number,
    week: {
      monday: week.monday as string,
      id: week.id as string,
      days: week.days as readonly string[],
      used: week.used as readonly UsedFeature[],
      has: week.has as readonly Possession[],
      workModes: workModes as readonly WorkMode[],
      finalizedCount: finalizedCount as number,
      writingSkillTier: writingSkillTier as WritingSkillTier,
      furthestStage: furthestStage as WeeklyFurthestStage,
      revisionApplied: revisionApplied as number,
      revisionDiscarded: revisionDiscarded as number,
      inlineAccepted: inlineAccepted as number,
      inlineDismissed: inlineDismissed as number,
      inlineActions: inlineActions!,
      generationFailures: generationFailures!,
      importCompleted: importCompleted as boolean,
      importFailedOrAbandoned: importFailedOrAbandoned as boolean,
      profile: {
        appVersion: rawProfile.appVersion as AppVersion,
        platform: rawProfile.platform as WeeklyFields['platform'],
        modelEndpoint: rawProfile.modelEndpoint as WeeklyFields['modelEndpoint'],
        has: rawProfile.has as readonly Possession[],
        ...(profileWritingSkillTier !== undefined ? { writingSkillTier: profileWritingSkillTier as WritingSkillTier } : {}),
      },
    },
    outbox: value.outbox as readonly UsageReport[],
    sentNewcomerReports: value.sentNewcomerReports as readonly SentUsageReport[],
    lastSentAt: value.lastSentAt as string | null,
  }
  return acceptUsageReport(weeklyReport(normalized)) !== null ? normalized : null
}
