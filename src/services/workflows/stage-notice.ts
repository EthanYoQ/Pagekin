import { localize, type InterfaceLocale } from '../../i18n/core'
import { finalizationGap, finalizationGapTitle } from '../../shared/finalization-gap'
import type { StageNotice } from '../../shared/ipc-channels'
import type { WorkflowRun } from '../../stores/workflow-store'

export type BackgroundNotice =
  | { stage: 'draft' | 'review' | 'revise' | 'finalize'; chapterNumber: number }
  | { stage: 'batch'; startChapter: number; endChapter: number }

export const FINALIZE_POST_PROCESS_KEY = 'finalizePostProcess'

const STAGE_NAME = {
  draft: ['写作', 'draft', '執筆'],
  review: ['审稿', 'review', 'レビュー'],
  revise: ['修稿', 'revision', '改稿'],
  finalize: ['定稿', 'finalization', '定稿'],
} as const

export function stageNotice(
  locale: InterfaceLocale,
  notice: BackgroundNotice,
  run: Pick<WorkflowRun, 'status' | 'steps' | 'finalizeOutcome' | 'confirmationPause'>,
): StageNotice | null {
  if (run.status !== 'completed' && run.status !== 'failed' && run.status !== 'awaiting_confirmation') return null
  const text = (zh: string, en: string, ja: string) => localize(locale, zh, en, ja)
  const done = text('回到书童查看结果。', 'Return to Pagekin to see the result.', 'Pagekinに戻って結果を確認してください。')
  const why = text('回到书童查看原因。', 'Return to Pagekin to see why.', 'Pagekinに戻って理由を確認してください。')

  if (notice.stage === 'batch') {
    const { startChapter, endChapter } = notice
    if (run.status === 'completed') {
      return {
        title: startChapter === endChapter
          ? text(`第 ${startChapter} 章批量创作完成`, `Batch writing finished for chapter ${startChapter}`, `第${startChapter}章の一括執筆が完了しました`)
          : text(`第 ${startChapter} 至 ${endChapter} 章批量创作完成`, `Batch writing finished for chapters ${startChapter}–${endChapter}`, `第${startChapter}〜${endChapter}章の一括執筆が完了しました`),
        body: done,
      }
    }
    const finished = run.steps.filter(step => step.status === 'completed').length
    const stoppedAt = run.confirmationPause?.chapterNumber ?? Math.min(startChapter + finished, endChapter)
    if (run.status === 'awaiting_confirmation') {
      return {
        title: text(
          `第 ${stoppedAt} 章草稿偏短，待确认`,
          `Chapter ${stoppedAt} short draft needs confirmation`,
          `第${stoppedAt}章の草稿は短めのため確認待ち`,
        ),
        body: text(
          `第 ${stoppedAt} 章草稿偏短，已保存，待你确认后再继续自动定稿。`,
          `Chapter ${stoppedAt} draft is short and saved. Confirm before resuming auto-finalization.`,
          `第${stoppedAt}章の草稿は短めのため保存しました。確認してから自動確定を再開してください。`,
        ),
      }
    }
    return {
      title: text(`批量创作停在第 ${stoppedAt} 章`, `Batch writing stopped at chapter ${stoppedAt}`, `一括執筆は第${stoppedAt}章で停止しました`),
      body: finished === 0 ? why : text(
        `已完成 ${finished} 章，回到书童查看原因。`,
        `${finished} ${finished === 1 ? 'chapter is' : 'chapters are'} done. Return to Pagekin to see why.`,
        `${finished}章は完了しています。Pagekinに戻って理由を確認してください。`,
      ),
    }
  }

  const { chapterNumber } = notice
  const [zh, en, ja] = STAGE_NAME[notice.stage]
  if (run.status === 'failed') {
    return { title: text(`第 ${chapterNumber} 章${zh}没完成`, `Chapter ${chapterNumber} ${en} didn't finish`, `第${chapterNumber}章の${ja}が完了しませんでした`), body: why }
  }
  if (run.status === 'awaiting_confirmation') {
    return {
      title: text(`第 ${chapterNumber} 章${zh}待确认`, `Chapter ${chapterNumber} ${en} needs confirmation`, `第${chapterNumber}章の${ja}は確認待ち`),
      body: text('回到书童确认后再继续。', 'Return to Pagekin to confirm and continue.', 'Pagekinに戻って確認してから続けてください。'),
    }
  }
  const gap = finalizationGap(run)
  if (gap) {
    return {
      title: finalizationGapTitle(gap, text),
      body: gap.retryable ? text('回到书童查看并重试。', 'Return to Pagekin to check and retry.', 'Pagekinに戻って確認・再試行してください。') : why,
    }
  }
  return { title: text(`第 ${chapterNumber} 章${zh}完成`, `Chapter ${chapterNumber} ${en} finished`, `第${chapterNumber}章の${ja}が完了しました`), body: done }
}
