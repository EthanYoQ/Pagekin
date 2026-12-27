interface Grammar<Text extends string> {
  readonly grammar: RegExp
  readonly text?: Text
}

type FieldRule = readonly (string | boolean)[] | Grammar<string>
type FieldValue<Rule> = Rule extends readonly (infer Option)[] ? Option : Rule extends Grammar<infer Text> ? Text : never
type ReportFormat = Readonly<Record<string, Readonly<Record<string, FieldRule>>>>

export type WeekLabel = `${number}-W${number}`
type ReleaseVersion = `${number}.${number}.${number}`
export type AppVersion = ReleaseVersion | `${ReleaseVersion}-Preview`

const week: Grammar<WeekLabel> = { grammar: /^20\d{2}-W(?:0[1-9]|[1-4]\d|5[0-3])$/ }
const appVersion: Grammar<AppVersion> = { grammar: /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-Preview)?$/ }
const reportId = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/

const platform = ['windows', 'macos', 'linux'] as const
const yesOrNo = [true, false] as const
const yesNoText = ['yes', 'no'] as const

const FORMAT_1 = {
  weekly: {
    week,
    appVersion,
    platform,
    statsAge: ['week_1', 'weeks_2_4', 'weeks_5_12', 'weeks_13_plus'],
    daysOpened: ['1', '2-3', '4-7'],
    longestWorkChapters: ['0', '1-9', '10-49', '50-99', '100-299', '300+'],
    modelEndpoint: ['cloud', 'local', 'both', 'none'],
    usedSingleChapter: yesOrNo,
    usedBatchWriting: yesOrNo,
    usedSelectionAi: yesOrNo,
    usedAnnotationRewrite: yesOrNo,
    usedReview: yesOrNo,
    usedRevision: yesOrNo,
    usedKnowledgeSearch: yesOrNo,
    usedKnowledgeImport: yesOrNo,
    usedPlotTree: yesOrNo,
    usedExport: yesOrNo,
    usedReopenFinalized: yesOrNo,
    usedCloudBackup: yesOrNo,
    hasArchitecture: yesOrNo,
    hasBlueprint: yesOrNo,
    hasImitation: yesOrNo,
    hasImportedManuscript: yesOrNo,
    hasStageModels: yesOrNo,
    hasCustomPrompts: yesOrNo,
    hasWritingSkills: yesOrNo,
  },
  newcomer_step: {
    appVersion,
    platform,
    step: ['stats_enabled', 'model_configured', 'model_connected', 'architecture_generated', 'blueprint_generated', 'first_draft', 'first_finalized'],
  },
  first_connection_failure: {
    appVersion,
    platform,
    failure: [
      'credential',
      'timeout',
      'unreachable',
      'proxy',
      'no_balance',
      'model_not_found',
      'address_not_found',
      'web_page',
      'rate_limited',
      'not_enabled',
      'server_error',
      'provider',
      'other',
    ],
  },
} as const satisfies ReportFormat

const FORMAT_2 = {
  weekly: {
    ...FORMAT_1.weekly,
    primary_work_mode: ['none', 'original', 'imitation', 'manuscript_continuation', 'mixed'],
    weekly_finalized_chapters: ['0', '1_2', '3_5', '6_10', '11_plus'],
    longest_work_chars_bucket: ['none', 'under_30k', '30k_100k', '100k_300k', '300k_plus'],
    writing_skill_tier: ['none', 'builtin_only', 'custom_single', 'custom_bundle'],
    used_continuity_check: yesNoText,
    used_foreshadowing: yesNoText,
    used_blueprint_inference: yesNoText,
    used_postprocess_regen: yesNoText,
    weekly_furthest_stage: ['none', 'setup', 'outline', 'characters', 'blueprint', 'draft', 'review', 'finalized'],
    revision_outcome: ['none', 'mostly_applied', 'mixed', 'mostly_discarded'],
    inline_ai_outcome: ['none', 'mostly_accepted', 'mixed', 'mostly_dismissed'],
    dominant_inline_action: ['none', 'polish', 'expand', 'condense', 'rewrite', 'continue'],
    dominant_generation_failure: ['none', 'context_overflow', 'timeout_or_network', 'rate_limit_or_quota', 'auth_or_endpoint', 'parse_or_contract', 'source_changed', 'other'],
    import_outcome: ['none', 'completed', 'failed_or_abandoned', 'mixed'],
  },
  newcomer_step: {
    appVersion,
    platform,
    step: [
      ...FORMAT_1.newcomer_step.step,
      'first_project_original',
      'first_project_imitation',
      'first_project_manuscript',
    ],
  },
  first_connection_failure: FORMAT_1.first_connection_failure,
} as const satisfies ReportFormat

type FormatMap = { readonly 1: typeof FORMAT_1; readonly 2: typeof FORMAT_2 }
type CurrentFormat = typeof FORMAT_2
export type UsageReportKind = keyof CurrentFormat
export type UsageReportFields<Kind extends UsageReportKind> = {
  readonly [Field in keyof CurrentFormat[Kind]]: FieldValue<CurrentFormat[Kind][Field]>
}
type ReportForVersion<Version extends keyof FormatMap> = {
  readonly [Kind in keyof FormatMap[Version]]: {
    readonly formatVersion: Version
    readonly kind: Kind
    readonly id: string
    readonly fields: {
      readonly [Field in keyof FormatMap[Version][Kind]]: FieldValue<FormatMap[Version][Kind][Field]>
    }
  }
}[keyof FormatMap[Version]]

export type UsageReportV1 = ReportForVersion<1>
export type UsageReportV2 = ReportForVersion<2>
export type UsageReport = UsageReportV1 | UsageReportV2

export const USAGE_REPORT_FORMAT_VERSION = 2
export const USAGE_REPORT_MAX_BYTES = 4096
export const CURRENT_USAGE_REPORT_FORMAT = FORMAT_2
export const USAGE_REPORT_FORMATS: Record<number, ReportFormat> = { 1: FORMAT_1, 2: FORMAT_2 }

export interface AcceptedUsageReport {
  readonly id: string
  readonly kind: string
  readonly formatVersion: number
  readonly fields: Readonly<Record<string, string | boolean>>
}

const ENVELOPE = ['formatVersion', 'kind', 'id', 'fields']

function recordWithExactly(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Object.keys(value).length !== keys.length) return null
  return keys.every(key => Object.hasOwn(value, key)) ? value as Record<string, unknown> : null
}

function accepts(rule: FieldRule, value: unknown): value is string | boolean {
  return 'grammar' in rule
    ? typeof value === 'string' && rule.grammar.test(value)
    : (rule as readonly unknown[]).includes(value)
}

export function acceptUsageReport(value: unknown): AcceptedUsageReport | null {
  const envelope = recordWithExactly(value, ENVELOPE)
  if (!envelope) return null
  const { formatVersion, kind, id } = envelope
  if (typeof formatVersion !== 'number' || typeof kind !== 'string' || typeof id !== 'string' || !reportId.test(id)) return null
  const format = USAGE_REPORT_FORMATS[formatVersion]
  if (!format || !Object.hasOwn(format, kind)) return null
  const rules = Object.entries(format[kind])
  const received = recordWithExactly(envelope.fields, rules.map(([name]) => name))
  if (!received) return null
  const fields: Record<string, string | boolean> = {}
  for (const [name, rule] of rules) {
    const field = received[name]
    if (!accepts(rule, field)) return null
    fields[name] = field
  }
  return { id, kind, formatVersion, fields }
}

export function isoWeekOf(utcDate: Date): WeekLabel {
  const thursday = new Date(utcDate)
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7))
  const year = thursday.getUTCFullYear()
  const dayOfYear = (Date.UTC(year, thursday.getUTCMonth(), thursday.getUTCDate()) - Date.UTC(year, 0, 1)) / 86_400_000
  return `${year}-W${String(Math.floor(dayOfYear / 7) + 1).padStart(2, '0')}` as WeekLabel
}
