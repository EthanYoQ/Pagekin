import type { LocalizedText } from '../../../i18n/core'
import type { ContinuityCheckNode } from '../../../shared/blueprint-continuity-check'
import { continuitySinceJa } from '../../../shared/blueprint-relation-conflict'
import { CHARACTER_STATE_FIELDS } from '../../editor/character-state-fields'

export function basisLine(node: ContinuityCheckNode, text: LocalizedText): string {
  if (node.aspect === 'story_secret') {
    const scope = node.targetName ? text(`（知情范围：${node.targetName}）`, ` (known by: ${node.targetName})`, `（把握：${node.targetName}）`) : ''
    return text(
      `故事秘密「${node.subjectName}」${scope}：${node.value}`,
      `Story secret “${node.subjectName}”${scope}: ${node.value}`,
      `物語の秘密「${node.subjectName}」${scope}：${node.value}`,
    )
  }
  if (node.aspect === 'narrative_thread') {
    const span = node.targetName ? ` (${node.targetName})` : ''
    return text(
      `叙事线索「${node.subjectName}」${span}：${node.value}`,
      `Narrative thread “${node.subjectName}”${span}: ${node.value}`,
      `伏線・物語ライン「${node.subjectName}」${span}：${node.value}`,
    )
  }
  if (node.aspect === 'blueprint_plan') {
    const chapter = /^bp:(\d+)$/u.exec(node.eventId)?.[1]
    const zhPrefix = chapter ? `第 ${chapter} 章蓝图` : node.since.zhCN
    const enPrefix = chapter
      ? `Chapter ${chapter} blueprint`
      : node.since.enUS.charAt(0).toUpperCase() + node.since.enUS.slice(1)
    const jaPrefix = chapter ? `第${chapter}章ブループリント` : continuitySinceJa(node.since.zhCN)
    return text(
      `${zhPrefix}（${node.subjectName}）：${node.value}`,
      `${enPrefix} (${node.subjectName}): ${node.value}`,
      `${jaPrefix}（${node.subjectName}）：${node.value}`,
    )
  }
  const { zhCN, enUS } = node.since
  const sinceJa = continuitySinceJa(zhCN)
  const since = enUS.charAt(0).toUpperCase() + enUS.slice(1)
  if (node.aspect === 'relation') return text(`${zhCN}，${node.subjectName}和${node.targetName}是「${node.value}」`, `${since}, ${node.subjectName}’s relation to ${node.targetName} is “${node.value}”`, `${sinceJa}、${node.subjectName}と${node.targetName}の関係は「${node.value}」`)
  const [, zh, en, ja] = CHARACTER_STATE_FIELDS.find(([field]) => field === node.aspect)!
  const label = (value: string) => value.replace(/\s*[（(].*$/u, '')
  return text(`${zhCN}，${node.subjectName}的${label(zh)}是「${node.value}」`, `${since}, ${node.subjectName}’s ${label(en).toLowerCase()} is “${node.value}”`, `${sinceJa}、${node.subjectName}の${label(ja)}は「${node.value}」`)
}
