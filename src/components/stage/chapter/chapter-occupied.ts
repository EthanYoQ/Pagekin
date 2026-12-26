import type { LocalizedText } from '../../../i18n/core'
import { chapterLabel } from '../../../shared/chapter-label'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { useWorkflowStore, workflowResourceKey, type WorkflowRun } from '../../../stores/workflow-store'
import { actionToast, type ActionToastAction } from '../../ui/ActionToast'

export type OccupiedAction = 'finalize' | 'review' | 'refine' | 'start'

const OCCUPIED_ACTION_VERB: Record<OccupiedAction, readonly [string, string, string]> = {
  finalize: ['定稿', 'finalize', '定稿'],
  review: ['审稿', 'review', 'レビュー'],
  refine: ['修稿', 'revise', '改稿'],
  start: ['起笔', 'start writing', '執筆開始'],
}

type Occupier = 'cancelling' | 'run' | 'batch-chapter' | 'paused-batch-chapter' | 'batch-shared' | 'paused-batch-shared'

function occupierOf(run: WorkflowRun, chapterNumber: number): Occupier {
  if (run.status === 'cancelling') return 'cancelling'
  if (run.type !== 'batch_generate') return 'run'
  const holds = run.resourceKeys?.includes(workflowResourceKey('chapter', chapterNumber)) ? 'chapter' : 'shared'
  return run.status === 'paused' ? `paused-batch-${holds}` : `batch-${holds}`
}

const OCCUPIED_REASON: Record<Occupier, (title: string, verbZh: string, verbEn: string, verbJa: string) => readonly [string, string, string]> = {
  'cancelling': (title, verbZh, verbEn, verbJa) => [
    `「${title}」正在取消，${verbZh}要等它停下。`,
    `“${title}” is being cancelled. Wait for it to stop before you ${verbEn}.`,
    `「${title}」のキャンセル中です。${verbJa}する前に、停止するまでお待ちください。`,
  ],
  'run': (title, verbZh, verbEn, verbJa) => [
    `「${title}」还在进行，等它结束后再${verbZh}。`,
    `“${title}” is still running. ${verbEn[0].toUpperCase()}${verbEn.slice(1)} after it finishes.`,
    `「${title}」は実行中です。終了後に${verbJa}できます。`,
  ],
  'batch-chapter': (title, verbZh, verbEn, verbJa) => [
    `批量创作「${title}」正在进行，占着这一章。取消批量创作后就能${verbZh}，已写好的草稿都会保留。`,
    `The batch “${title}” is running and holds this chapter. Cancel the batch to ${verbEn} now; drafts already written are kept.`,
    `一括執筆「${title}」がこの章を使用中です。一括執筆をキャンセルすると${verbJa}でき、執筆済みの草稿は保持されます。`,
  ],
  'paused-batch-chapter': (title, verbZh, verbEn, verbJa) => [
    `批量创作「${title}」已暂停，但还占着这一章。取消批量创作后就能${verbZh}，已写好的草稿都会保留。`,
    `The batch “${title}” is paused but still holds this chapter. Cancel the batch to ${verbEn} now; drafts already written are kept.`,
    `一括執筆「${title}」は一時停止中ですが、この章を使用しています。一括執筆をキャンセルすると${verbJa}でき、執筆済みの草稿は保持されます。`,
  ],
  'batch-shared': (title, verbZh, verbEn, verbJa) => [
    `批量创作「${title}」占着角色状态和章节要点，暂时不能${verbZh}这一章。等它结束或取消它就能${verbZh}，草稿不会丢。`,
    `The batch “${title}” is using the character states and chapter notes, so you can’t ${verbEn} this chapter yet. Wait for it to finish or cancel it; drafts are kept.`,
    `一括執筆「${title}」が人物の状態と章の要点を使用中のため、この章を${verbJa}できません。終了を待つかキャンセルすると${verbJa}でき、草稿は保持されます。`,
  ],
  'paused-batch-shared': (title, verbZh, verbEn, verbJa) => [
    `批量创作「${title}」已暂停，但仍占着角色状态和章节要点，暂时不能${verbZh}这一章。取消它就能${verbZh}，草稿不会丢。`,
    `The batch “${title}” is paused but still holds the character states and chapter notes, so you can’t ${verbEn} this chapter yet. Cancel it to ${verbEn}; drafts are kept.`,
    `一時停止中の一括執筆「${title}」が人物の状態と章の要点を使用しているため、この章を${verbJa}できません。一括執筆をキャンセルすると${verbJa}でき、草稿は保持されます。`,
  ],
}

export function explainChapterOccupied(
  run: WorkflowRun,
  chapterNumber: number,
  action: OccupiedAction,
  text: LocalizedText,
  omitUnchangedPrefix: boolean,
): void {
  const [verbZh, verbEn, verbJa] = OCCUPIED_ACTION_VERB[action]
  const chapter = chapterLabel(chapterNumber, text)
  const occupier = occupierOf(run, chapterNumber)
  const cancellable = occupier !== 'cancelling' && occupier !== 'run'
  const reason = text(...OCCUPIED_REASON[occupier](run.title, verbZh, verbEn, verbJa))
  const actions: ActionToastAction[] = [
    ...(cancellable ? [{ label: text('取消批量创作', 'Cancel batch', '一括執筆をキャンセル'), onClick: () => useWorkflowStore.getState().cancelWorkflow(run.id) }] : []),
    { label: text('查看运行', 'Open run', '実行状況を見る'), variant: 'ghost', onClick: () => navigate({ kind: 'run', facet: 'output', runId: run.id }) },
  ]
  actionToast.show({
    type: 'warning',
    message: text(
      `${chapter}还不能${verbZh}\n\n${omitUnchangedPrefix ? '' : '正文保持原样。'}${reason}`,
      `You can’t ${verbEn} ${chapter} yet\n\n${omitUnchangedPrefix ? '' : 'The draft is unchanged. '}${reason}`,
      `${chapter}はまだ${verbJa}できません。\n\n${omitUnchangedPrefix ? '' : '本文はそのままです。'}${reason}`,
    ),
    actions,
    duration: 12000,
  })
}
