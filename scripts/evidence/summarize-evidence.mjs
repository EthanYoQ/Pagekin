import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DISPOSITION_STATUSES = Object.freeze({
  FIXED: Object.freeze({ label: '原始问题已经解决，原有能力得到保留', countsAsFixed: true, separateSection: false }),
  MITIGATED: Object.freeze({ label: '问题仍然存在，但影响降低', countsAsFixed: false, separateSection: false }),
  DEFERRED: Object.freeze({ label: '已确认问题，暂时延期', countsAsFixed: false, separateSection: false }),
  SCOPE_CHANGED: Object.freeze({ label: '维护者明确同意改变产品要求', countsAsFixed: false, separateSection: true }),
  UNVERIFIED: Object.freeze({ label: '尚无充分证据', countsAsFixed: false, separateSection: false }),
  FAILED: Object.freeze({ label: '已确认验证失败', countsAsFixed: false, separateSection: false }),
})

export const DECISION_CARD_FIELDS = Object.freeze([
  Object.freeze({ key: 'whatToDecide', heading: '要决定什么' }),
  Object.freeze({ key: 'beforeExperience', heading: '用户之前能做什么' }),
  Object.freeze({ key: 'afterGainOrLoss', heading: '用户以后会得到或失去什么' }),
  Object.freeze({ key: 'options', heading: '有哪些选择' }),
  Object.freeze({ key: 'reversibility', heading: '能否恢复' }),
  Object.freeze({ key: 'ifNoReply', heading: '不回复会怎样' }),
])

const TECHNICAL_DOMAIN_PATTERN = /(?:架构|重构|数据库迁移|数据迁移|技术方案|并发|锁机制|代码拆分|框架|依赖选型|实现方案)/u
const APPROVAL_FRAMING_PATTERN = /(?:批准|同意|审批|采用|通过|是否)/u
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

export function summarizeDispositions(dispositions = [], { expectedIssueIds = null } = {}) {
  const counts = Object.fromEntries(Object.keys(DISPOSITION_STATUSES).map(status => [status, 0]))
  const seenIds = new Set()
  for (const item of dispositions) {
    if (!item || typeof item !== 'object') throw new Error('DISPOSITION_INVALID')
    const validId = (typeof item.issueId === 'number' && Number.isInteger(item.issueId)) || nonEmpty(item.issueId)
    if (!validId) throw new Error('DISPOSITION_ISSUE_ID_MISSING')
    const idKey = String(item.issueId)
    if (seenIds.has(idKey)) throw new Error(`DUPLICATE_DISPOSITION_ISSUE_ID:${idKey}`)
    seenIds.add(idKey)
    if (!nonEmpty(item.title)) throw new Error(`DISPOSITION_TITLE_MISSING:${idKey}`)
    if (!nonEmpty(item.summary)) throw new Error(`DISPOSITION_SUMMARY_MISSING:${idKey}`)
    if (!Object.hasOwn(DISPOSITION_STATUSES, item.status)) throw new Error(`UNKNOWN_DISPOSITION_STATUS:${item.status}`)
    counts[item.status] += 1
  }
  if (Array.isArray(expectedIssueIds)) {
    for (const id of expectedIssueIds) {
      if (!seenIds.has(String(id))) throw new Error(`MISSING_EXPECTED_ISSUE_DISPOSITION:${id}`)
    }
  }
  return {
    total: dispositions.length, counts, fixedCount: counts.FIXED, scopeChangedCount: counts.SCOPE_CHANGED,
    unresolvedCount: counts.MITIGATED + counts.DEFERRED + counts.UNVERIFIED + counts.FAILED,
  }
}

export function validateDecisionCard(card) {
  if (!card || typeof card !== 'object') throw new Error('DECISION_CARD_INVALID')
  for (const field of DECISION_CARD_FIELDS) {
    const value = card[field.key]
    if (field.key === 'options') {
      if (!Array.isArray(value) || value.length < 1 || value.length > 3 || value.some(o => !nonEmpty(o))) throw new Error('DECISION_CARD_OPTIONS_INVALID')
      continue
    }
    if (!nonEmpty(value)) throw new Error(`DECISION_CARD_FIELD_MISSING:${field.key}`)
  }
  if (TECHNICAL_DOMAIN_PATTERN.test(card.whatToDecide) && APPROVAL_FRAMING_PATTERN.test(card.whatToDecide)) {
    throw new Error(`FORBIDDEN_TECHNICAL_DECISION_TITLE:${card.whatToDecide}`)
  }
  return true
}

export function renderDecisionCard(card) {
  validateDecisionCard(card)
  const lines = [`### 决策卡：${card.whatToDecide.trim()}`, '']
  for (const field of DECISION_CARD_FIELDS) {
    lines.push(`**${field.heading}**`)
    if (field.key === 'options') for (const opt of card.options) lines.push(`- ${opt.trim()}`)
    else lines.push(card[field.key].trim())
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

export function renderEvidenceSummary(report, { review = null, dispositions = [], decisionCards = [], expectedIssueIds = null } = {}) {
  if (!report || typeof report !== 'object' || !report.coverage || !report.externalRequests) throw new Error('INVALID_EVIDENCE_REPORT')
  if (review !== null) {
    if (typeof review !== 'object' || review.schemaVersion !== 1 || !Array.isArray(review.dispositions)) throw new Error('INVALID_REVIEW_RECORD')
    if (review.headSha !== report.headSha) throw new Error(`REVIEW_SHA_MISMATCH:${review.headSha}!=${report.headSha}`)
    if (review.verdict !== report.verdict) throw new Error(`REVIEW_VERDICT_MISMATCH:${review.verdict}!=${report.verdict}`)
  }
  const effectiveDispositions = review ? review.dispositions : dispositions
  const effectiveCards = review?.decisionCards ?? decisionCards
  const percent = report.coverage.expected === 0 ? '0.00%' : `${((report.coverage.passed / report.coverage.expected) * 100).toFixed(2)}%`
  const lines = [
    '# 统一证据核验汇总', '',
    `- 总体裁决：\`${report.verdict}\`（退出码 \`${report.exitCode}\`）`,
    `- 冻结提交：\`${report.headSha}\``,
    `- 验收配置：\`${report.profile}\``,
    `- 有效覆盖：\`${report.coverage.passed}/${report.coverage.expected}\`（${percent}）`,
    `- 构建校验：\`${report.build ? `${report.build.status} (${report.build.code})` : 'NOT_PROVIDED'}\``,
    `- 外连三态：CLEAR \`${report.externalRequests.clear}\` / DETECTED \`${report.externalRequests.detected}\` / UNKNOWN \`${report.externalRequests.unknown}\``,
  ]
  if (report.reasons.length > 0) lines.push(`- 阻断/未验原因：${report.reasons.map(r => `\`${r}\``).join('、')}`)
  if (report.forced.length > 0) lines.push(`- 强杀退出：${report.forced.length} 条`)
  if (report.duplicates.length > 0) lines.push(`- 重复执行：${report.duplicates.length} 组（未计入重复分子）`)
  if (report.missing.length > 0) lines.push(`- 未达标预期场景：${report.missing.length} 条`)
  if (report.failed.length > 0) lines.push(`- 明确失败记录：${report.failed.length} 条`)
  if (report.unverified.length > 0) lines.push(`- 证据不足记录：${report.unverified.length} 条`)

  if (effectiveDispositions.length > 0 || Array.isArray(expectedIssueIds)) {
    const summary = summarizeDispositions(effectiveDispositions, { expectedIssueIds })
    lines.push('', '## 问题处置统计', '',
      `- 计入已修复（FIXED）：${summary.fixedCount}`,
      `- 范围变更（SCOPE_CHANGED，单独统计）：${summary.scopeChangedCount}`,
      `- 尚未彻底修复（MITIGATED / DEFERRED / UNVERIFIED / FAILED）：${summary.unresolvedCount}`, '',
      '| 状态 | 说明 | 数量 | 计入已修复 |', '|---|---|---:|---|')
    for (const [status, meta] of Object.entries(DISPOSITION_STATUSES)) {
      lines.push(`| \`${status}\` | ${meta.label} | ${summary.counts[status]} | ${meta.countsAsFixed ? '是' : meta.separateSection ? '单独统计' : '否'} |`)
    }
  }
  if (effectiveCards.length > 0) {
    lines.push('', '## 待维护者决策事项', '')
    for (const card of effectiveCards) lines.push(renderDecisionCard(card), '')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function main() {
  try {
    const args = process.argv.slice(2)
    const options = { report: null, review: null, out: null }
    for (let i = 0; i < args.length; i += 1) {
      const value = args[i + 1]
      if (['--report', '--review', '--out'].includes(args[i]) && (!value || value.startsWith('--'))) throw new Error(`Missing value for ${args[i]}`)
      if (args[i] === '--report') options.report = path.resolve(args[++i])
      else if (args[i] === '--review') options.review = path.resolve(args[++i])
      else if (args[i] === '--out') options.out = path.resolve(args[++i])
      else throw new Error(`Unknown argument: ${args[i]}`)
    }
    if (!options.report) throw new Error('Missing required --report <json-file>')
    const report = JSON.parse(fs.readFileSync(options.report, 'utf8'))
    const review = options.review ? JSON.parse(fs.readFileSync(options.review, 'utf8')) : null
    const markdown = renderEvidenceSummary(report, { review })
    if (options.out) { fs.mkdirSync(path.dirname(options.out), { recursive: true }); fs.writeFileSync(options.out, markdown, 'utf8') }
    else process.stdout.write(markdown)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exit(2)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
