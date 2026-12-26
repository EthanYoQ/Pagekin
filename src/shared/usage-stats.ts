import type { Failure } from './failure'
import type { UsageReport, UsageReportFields } from './usage-report'

type WeeklyFields = UsageReportFields<'weekly'>
export type BooleanUsedFeature = {
  [Key in keyof WeeklyFields]: Key extends `used${string}` ? (WeeklyFields[Key] extends boolean ? Key : never) : never
}[keyof WeeklyFields]
export type YesNoUsedFeature = {
  [Key in keyof WeeklyFields]: Key extends `used_${string}` ? (WeeklyFields[Key] extends 'yes' | 'no' ? Key : never) : never
}[keyof WeeklyFields]
export type UsedFeature = BooleanUsedFeature | YesNoUsedFeature
export type ScreenMarkedFeature = 'usedKnowledgeSearch' | 'usedExport' | 'inlineAiAccepted' | 'inlineAiDismissed'

export interface SentUsageReport {
  readonly fields: UsageReport['fields']
  readonly sentAt: string
}

export type UsageStatsView =
  | { readonly state: 'unavailable' }
  | {
    readonly state: 'unasked' | 'on' | 'off' | 'stopped'
    readonly upcoming: readonly UsageReport[]
    readonly sentNewcomerReports: readonly SentUsageReport[]
    readonly lastSentAt: string | null
  }

export interface UsageStatsChannels {
  'usage-stats:read': { args: []; return: UsageStatsView }
  'usage-stats:choose': { args: [enabled: boolean]; return: { success: boolean; failure?: Failure } }
  'usage-stats:mark-used': { args: [feature: ScreenMarkedFeature]; return: void }
}
