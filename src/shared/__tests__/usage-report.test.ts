import { afterEach, describe, expect, it } from 'vitest'
import { acceptUsageReport, isoWeekOf, USAGE_REPORT_FORMAT_VERSION, USAGE_REPORT_FORMATS, USAGE_REPORT_MAX_BYTES, type UsageReport } from '../usage-report'

const id = '3f0c1f2e-8a4b-4c5d-9e6f-0123456789ab'

const weeklyV1 = {
  formatVersion: 1,
  kind: 'weekly',
  id,
  fields: {
    week: '2027-W03',
    appVersion: '1.5.6',
    platform: 'windows',
    statsAge: 'weeks_2_4',
    daysOpened: '2-3',
    longestWorkChapters: '50-99',
    modelEndpoint: 'cloud',
    usedSingleChapter: true,
    usedBatchWriting: false,
    usedSelectionAi: true,
    usedAnnotationRewrite: false,
    usedReview: true,
    usedRevision: true,
    usedKnowledgeSearch: false,
    usedKnowledgeImport: false,
    usedPlotTree: false,
    usedExport: true,
    usedReopenFinalized: false,
    usedCloudBackup: false,
    hasArchitecture: true,
    hasBlueprint: true,
    hasImitation: false,
    hasImportedManuscript: false,
    hasStageModels: false,
    hasCustomPrompts: false,
    hasWritingSkills: true,
  },
} as const

const weekly: UsageReport = {
  formatVersion: 2,
  kind: 'weekly',
  id,
  fields: {
    ...weeklyV1.fields,
    primary_work_mode: 'original',
    weekly_finalized_chapters: '3_5',
    longest_work_chars_bucket: '100k_300k',
    writing_skill_tier: 'custom_single',
    used_continuity_check: 'yes',
    used_foreshadowing: 'yes',
    used_blueprint_inference: 'no',
    used_postprocess_regen: 'no',
    weekly_furthest_stage: 'finalized',
    revision_outcome: 'mostly_applied',
    inline_ai_outcome: 'mostly_accepted',
    dominant_inline_action: 'polish',
    dominant_generation_failure: 'none',
    import_outcome: 'none',
  },
}
const stepV1 = { formatVersion: 1, kind: 'newcomer_step', id, fields: { appVersion: '1.5.6', platform: 'macos', step: 'first_draft' } } as const
const step: UsageReport = { formatVersion: 2, kind: 'newcomer_step', id, fields: { appVersion: '1.5.6', platform: 'macos', step: 'first_draft' } }
const failureV1 = { formatVersion: 1, kind: 'first_connection_failure', id, fields: { appVersion: '1.6.0-Preview', platform: 'macos', failure: 'proxy' } } as const
const failure: UsageReport = { formatVersion: 2, kind: 'first_connection_failure', id, fields: { appVersion: '1.6.0-Preview', platform: 'macos', failure: 'proxy' } }

const withField = (name: string, value: unknown) => ({ ...weekly, fields: { ...weekly.fields, [name]: value } })
const withoutField = (name: string) => ({ ...weekly, fields: Object.fromEntries(Object.entries(weekly.fields).filter(([key]) => key !== name)) })

describe('acceptUsageReport', () => {
  it('当前格式版本升级为 2 且同时保留格式 1 与格式 2', () => {
    expect(USAGE_REPORT_FORMAT_VERSION).toBe(2)
    expect(Object.keys(USAGE_REPORT_FORMATS).map(Number).sort()).toEqual([1, 2])
  })

  it.each([weeklyV1, stepV1, failureV1])('兼容收下格式 1 的 $kind', report => {
    expect(acceptUsageReport(report)).toEqual(report)
  })

  it.each([weekly, step, failure])('收下格式 2 的 $kind', report => {
    expect(acceptUsageReport(report)).toEqual(report)
  })

  it('格式 2 最大值周报严格在 4096 字节上限以内', () => {
    const largest = {
      ...weekly,
      fields: {
        ...weekly.fields,
        appVersion: '999.999.999-Preview',
        primary_work_mode: 'manuscript_continuation',
        weekly_finalized_chapters: '11_plus',
        longest_work_chars_bucket: '300k_plus',
        writing_skill_tier: 'custom_bundle',
        used_continuity_check: 'yes',
        used_foreshadowing: 'yes',
        used_blueprint_inference: 'yes',
        used_postprocess_regen: 'yes',
        weekly_furthest_stage: 'finalized',
        revision_outcome: 'mostly_discarded',
        inline_ai_outcome: 'mostly_dismissed',
        dominant_inline_action: 'continue',
        dominant_generation_failure: 'rate_limit_or_quota',
        import_outcome: 'failed_or_abandoned',
      },
    }
    expect(acceptUsageReport(largest)).toEqual(largest)
    expect(Buffer.byteLength(JSON.stringify(largest), 'utf8')).toBeLessThan(USAGE_REPORT_MAX_BYTES)
  })

  it.each(['windows', 'macos', 'linux'])('收下来自 %s 的报告', platform => {
    const report = withField('platform', platform)
    expect(acceptUsageReport(report)).toEqual(report)
  })

  it.each(['none', 'completed', 'failed_or_abandoned', 'mixed'] as const)('收下格式 2 的 import_outcome=%s', outcome => {
    const report = withField('import_outcome', outcome)
    expect(acceptUsageReport(report)).toEqual(report)
  })

  it.each([
    'stats_enabled',
    'model_configured',
    'model_connected',
    'first_project_original',
    'first_project_imitation',
    'first_project_manuscript',
    'architecture_generated',
    'blueprint_generated',
    'first_draft',
    'first_finalized',
  ] as const)('收下格式 2 新用户的 %s', name => {
    const report = { ...step, fields: { ...step.fields, step: name } }
    expect(acceptUsageReport(report)).toEqual(report)
  })

  it.each(['first_project_original', 'first_project_imitation', 'first_project_manuscript'] as const)(
    '格式 1 不接受格式 2 新增的首书模式步骤 %s',
    name => {
      expect(acceptUsageReport({ ...stepV1, fields: { ...stepV1.fields, step: name } })).toBeNull()
    },
  )

  it.each([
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
  ] as const)('收下首次连接失败的 %s', category => {
    const report = { ...failure, fields: { ...failure.fields, failure: category } }
    expect(acceptUsageReport(report)).toEqual(report)
  })

  it('任何一个字段填入作品文字都拒收', () => {
    for (const report of [weeklyV1, weekly, step, failure]) {
      for (const name of Object.keys(report.fields)) {
        for (const text of ['青铜门后的女孩', '', `${(report.fields as Record<string, unknown>)[name]} `]) {
          expect(acceptUsageReport({ ...report, fields: { ...report.fields, [name]: text } }), name).toBeNull()
        }
      }
    }
  })

  it.each([
    ['字段里多一项', withField('title', '某书')],
    ['少一个字段', withoutField('usedExport')],
    ['格式 2 少了新增字段', withoutField('primary_work_mode')],
    ['格式 1 夹带格式 2 字段', { ...weeklyV1, fields: { ...weeklyV1.fields, primary_work_mode: 'original' } }],
    ['格式 2 缺少新增字段仅带格式 1 字段', { ...weeklyV1, formatVersion: 2 }],
    ['信封里多一项', { ...weekly, deviceId: id }],
    ['未知选项', withField('platform', 'freebsd')],
    ['格式 2 枚举填了布尔值', withField('used_continuity_check', true)],
    ['用数字代替是否', withField('usedExport', 1)],
    ['不存在的周', withField('week', '2027-W54')],
    ['版本号带附加文字', withField('appVersion', '1.5.6-secret')],
    ['不是随机号', { ...weekly, id: 'ethan-pc' }],
    ['没见过的格式版本', { ...weekly, formatVersion: 3 }],
    ['格式版本写成字符串', { ...weekly, formatVersion: '2' }],
    ['没见过的种类', { ...weekly, kind: 'toString' }],
    ['另一种报告的字段', { ...weekly, fields: step.fields }],
    ['字段是数组', { ...weekly, fields: [] }],
    ['空值', null],
    ['文字', 'weekly'],
  ])('拒收：%s', (_name, value) => {
    expect(acceptUsageReport(value)).toBeNull()
  })

  it('按字段表的顺序重排，不留下发送方的键序', () => {
    const reversed = { ...step, fields: Object.fromEntries(Object.entries(step.fields).reverse()) }
    expect(JSON.stringify(acceptUsageReport(reversed)?.fields)).toBe(JSON.stringify(step.fields))
  })

  describe('加了新格式版本以后', () => {
    afterEach(() => { delete USAGE_REPORT_FORMATS[3] })

    it('旧版本照收，每个版本只按自己的字段校验', () => {
      USAGE_REPORT_FORMATS[3] = { newcomer_step: { ...USAGE_REPORT_FORMATS[2]!.newcomer_step, theme: ['light', 'dark'] } }
      const next = { ...step, formatVersion: 3, fields: { ...step.fields, theme: 'dark' } }

      expect(acceptUsageReport(stepV1)).toEqual(stepV1)
      expect(acceptUsageReport(step)).toEqual(step)
      expect(acceptUsageReport(next)).toEqual(next)
      expect(acceptUsageReport({ ...next, formatVersion: 2 })).toBeNull()
      expect(acceptUsageReport({ ...step, formatVersion: 3 })).toBeNull()
    })
  })
})

describe('isoWeekOf', () => {
  it.each([
    ['2026-12-12T00:00:00Z', '2026-W50'],
    ['2026-12-31T23:59:59Z', '2026-W53'],
    ['2027-01-03T23:59:59Z', '2026-W53'],
    ['2027-01-04T00:00:00Z', '2027-W01'],
    ['2024-12-30T00:00:00Z', '2025-W01'],
  ])('%s 属于 %s', (date, week) => {
    expect(isoWeekOf(new Date(date))).toBe(week)
  })
})
