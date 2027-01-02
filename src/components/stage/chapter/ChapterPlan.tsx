import { useEffect, useRef, useState } from 'react'
import { PenLine } from 'lucide-react'
import { useChapterStartReserved } from '../../../services/chapter-start-reservation'
import { blueprintWritePrefill } from '../../../services/chapter-write-launch'
import { useEditorStore, type EditorTab } from '../../../stores/editor-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { openBuiltinEditor } from '../../../stores/open-builtin-editor'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { Notice } from '../../ui/Notice'
import { useStageView } from '../use-stage-work'
import WriteChapterPopover from '../write/WriteChapterPopover'
import { openDraftInChapterView, swapChapterTab } from './chapter-tab-routing'
import { createAuthorDraft } from './create-author-draft'
import ChapterHead from './ChapterHead'
import DeletionCleanupNotices from './DeletionCleanupNotices'
import ReplacementImpactNotices from './ReplacementImpactNotices'
import { useChapterBlueprint } from './use-chapter-blueprint'
import { useDraftUnits } from '../../../hooks/useDraftUnits'
import { getChapterRoleLabels } from '../../../shared/chapter-role'

export default function ChapterPlan({ tab, chapterNumber, projectKey }: { tab: EditorTab; chapterNumber: number; projectKey: string }) {
  const text = useLocaleStore(s => s.text)
  const draftUnits = useDraftUnits()
  const focus = useStageStore(s => s.focus)
  const wordsPerChapter = useProjectStore(s => s.currentProject?.novelConfig.wordsPerChapter)
  const { blueprint, failed: blueprintFailed, reload: reloadBlueprint } = useChapterBlueprint(chapterNumber, projectKey)
  const { chapters } = useStageView()
  const row = chapters.find(candidate => candidate.number === chapterNumber)
  const roleLabels = getChapterRoleLabels(blueprint?.role)
  const draft = row?.draft ?? null
  const [creating, setCreating] = useState(false)
  const creatingRef = useRef(false)
  const mountedRef = useRef(true)
  const createdDraftIdRef = useRef<number | null>(null)
  const startReserved = useChapterStartReserved(projectKey, chapterNumber)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    createdDraftIdRef.current = null
  }, [chapterNumber, projectKey])

  useEffect(() => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!draft || !session || creatingRef.current || useEditorStore.getState().activeTabId !== tab.id) return
    const stillCurrent = () => mountedRef.current && useEditorStore.getState().activeTabId === tab.id
    void swapChapterTab(tab.id, () => openDraftInChapterView(draft, row?.title ?? '', session, stillCurrent))
  }, [draft, row?.title, tab.id])

  const writeRequest = useStageStore(s => s.writeRequest)
  useEffect(() => {
    if ((blueprint === null || draft !== null) && writeRequest?.chapterNumber === chapterNumber) {
      useStageStore.setState({ writeRequest: null })
    }
  }, [blueprint, draft, chapterNumber, writeRequest])

  const editBlueprint = () => openBuiltinEditor('chapter-card-editor', text('章节蓝图', 'Chapter blueprint', '章のブループリント'), 'chapter-card', undefined, chapterNumber)
  const target = wordsPerChapter && wordsPerChapter > 0 ? draftUnits.amount(wordsPerChapter) : null

  const startByHand = async () => {
    if (creatingRef.current || row?.running) return
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session || !isProjectSessionPath(session, projectKey)) return
    creatingRef.current = true
    setCreating(true)
    try {
      await createAuthorDraft({
        chapterNumber,
        chapterTitle: blueprint?.title ?? row?.title ?? '',
        tabId: tab.id,
        session,
        text,
        existingDraft: draft,
        recoveredDraftId: createdDraftIdRef.current,
        onDraftCreated: draftId => { createdDraftIdRef.current = draftId },
        canSwapTab: () => mountedRef.current && useEditorStore.getState().activeTabId === tab.id,
      })
    } finally {
      creatingRef.current = false
      if (mountedRef.current && isProjectSessionCurrent(session)) setCreating(false)
    }
  }

  const blueprintMissing = blueprint === null
  const blueprintReady = Boolean(blueprint) || blueprintMissing || blueprintFailed

  return (
    <div className="stage-ch" data-focus={focus || undefined}>
      <div className="stage-ch-scroll">
        <article className="stage-ch-page">
          <ChapterHead
            chapterNumber={chapterNumber}
            role={blueprint?.role}
            title={blueprint?.title ?? row?.title ?? ''}
            step={0}
            focus={focus}
            version={(
              <span className="stage-ch-version stage-ch-version-chip">
                {target ? text(`尚无草稿 · 目标 ${target}`, `No draft yet · target ${target}`, `草稿なし・目標${target}`) : text('尚无草稿', 'No draft yet', '草稿なし')}
              </span>
            )}
          />
          {blueprintReady && (
            <div className="stage-ch-actions">
              {blueprint && (
                <WriteChapterPopover
                  chapterNumber={chapterNumber}
                  blueprint={blueprintWritePrefill(blueprint)}
                  label={text('写作此章', 'Write this chapter', 'この章を執筆')}
                  align="start"
                  disabled={creating}
                />
              )}
              <Button
                variant={blueprint ? 'secondary' : 'primary'}
                disabled={Boolean(row?.running) || creating || startReserved}
                aria-busy={creating || undefined}
                onClick={() => void startByHand()}
              >
                <PenLine size={14} aria-hidden />
                {creating ? text('建稿中…', 'Creating…', '作成中…') : text('自己起笔', 'Write it myself', '自分で書き始める')}
              </Button>
              {blueprintMissing && (
                <Button variant="secondary" disabled={creating} onClick={editBlueprint}>
                  {text('规划章节蓝图', 'Plan chapter blueprint', '章のブループリントを計画')}
                </Button>
              )}
              {(row?.running || blueprint || blueprintMissing) && (
                <span className="stage-ch-hint">
                  {row?.running
                    ? text('这一章正在写，完成后会在这里换成草稿', 'This chapter is being written; the draft replaces this page when it is done', 'この章を執筆中です。完了すると、ここに草稿が表示されます。')
                    : blueprint
                      ? text('按本章蓝图写作，不再重复填写参数', 'Writes from this chapter’s blueprint; nothing to fill in again', 'この章のブループリントに沿って執筆します。設定を入力し直す必要はありません。')
                      : text('无需蓝图或 AI 模型即可直接手写；要让 AI 按章起草，先规划本章蓝图', 'Write directly without a blueprint or AI model. Plan a blueprint first if you want AI to draft this chapter.', 'ブループリントやAIモデルなしですぐ手書きできます。AIに起草させる場合は先に章を計画してください。')}
                </span>
              )}
            </div>
          )}
          <div className="stage-ch-notices">
            <DeletionCleanupNotices projectKey={projectKey} chapterNumber={chapterNumber} />
            <ReplacementImpactNotices projectKey={projectKey} chapterNumber={chapterNumber} showOwn={false} />
            {row?.running && (
              <Notice
                tone="info"
                title={text('正在写这一章', 'Writing this chapter', 'この章を執筆中')}
                actions={<Button variant="secondary" size="sm" onClick={() => navigate({ kind: 'run', facet: 'output' })}>{text('查看运行', 'Open run', '実行状況を見る')}</Button>}
              />
            )}
            {blueprintFailed && (
              <Notice
                tone="warn"
                title={text('读取本章蓝图失败', 'Could not read this chapter’s blueprint', 'この章のブループリントを読み込めませんでした。')}
                actions={<Button variant="secondary" size="sm" onClick={reloadBlueprint}>{text('重新读取', 'Read again', '再読み込み')}</Button>}
              >
                {text('写作此章按本章蓝图写，读到之后才能开始。', 'Writing follows this chapter’s blueprint, so it can start once the blueprint is read.', 'この章の執筆は、ブループリントを読み込んでから開始できます。')}
              </Notice>
            )}
            {blueprintMissing && (
              <Notice
                tone="info"
                title={text('这一章还没有蓝图', 'This chapter has no blueprint yet', 'この章にはまだブループリントがありません。')}
              >
                {text('直接手写不需要蓝图，定稿后也可反推补齐；要让 AI 按章起草，先规划本章蓝图。', 'You can write by hand without a blueprint and infer one after finalizing. Plan a blueprint first if you want AI to draft this chapter.', 'ブループリントなしですぐ手書きでき、定稿後に逆推定で補うこともできます。AIに起草させる場合は先に章を計画してください。')}
              </Notice>
            )}
          </div>
          {blueprint && (
            <section className="stage-ch-plan" aria-label={text('本章蓝图', 'Chapter blueprint', 'この章のブループリント')}>
              <div className="stage-ch-plan-head">
                <h2 className="stage-ch-plan-title">{text('本章蓝图', 'Chapter blueprint', 'この章のブループリント')}<small>{text('只读 · 写作以此为准', 'Read-only · writing follows it', '読み取り専用・執筆時の指針')}</small></h2>
                <Button variant="text" size="sm" onClick={editBlueprint}>{text('在蓝图中编辑', 'Edit in blueprint', 'ブループリントで編集')}</Button>
              </div>
              <dl className="stage-ch-plan-grid">
                <dt>{text('定位', 'Role', '章の役割')}</dt><dd>{roleLabels ? text(roleLabels.zhCN, roleLabels.enUS, roleLabels.jaJP) : blueprint.role || '—'}</dd>
                <dt>{text('出场角色', 'Characters', '登場人物')}</dt>
                <dd>{blueprint.characters.length > 0
                  ? <span className="stage-ch-chips">{blueprint.characters.map(name => <span key={name} className="stage-ch-chip">{name}</span>)}</span>
                  : '—'}</dd>
                <dt>{text('本章目的', 'Purpose', 'この章の目的')}</dt><dd>{blueprint.purpose || '—'}</dd>
                <dt>{text('关键事件', 'Key events', '主な出来事')}</dt><dd>{blueprint.keyEvents || '—'}</dd>
                {blueprint.userGuidance && <><dt>{text('作者指导', 'Author guidance', '作者の指示')}</dt><dd>{blueprint.userGuidance}</dd></>}
              </dl>
            </section>
          )}
          {blueprintReady && !row?.running && (
            <div className="stage-ch-blank">
              <b>{text('这一章还是空白', 'This chapter is still blank', 'この章はまだ白紙です。')}</b>
              {blueprint
                ? text('点「写作此章」由 AI 按蓝图起草，或点「自己起笔」直接手写。', 'Choose “Write this chapter” for an AI draft from the blueprint, or “Write it myself” to write directly.', '「この章を執筆」でAIに草稿を書かせるか、「自分で書き始める」で直接執筆できます。')
                : text('点「自己起笔」直接手写正文，无需先配置 AI 模型或规划蓝图。', 'Choose “Write it myself” to start writing directly. No AI model or blueprint is needed.', '「自分で書き始める」から、AIモデルやブループリントなしで直接執筆を始められます。')}
            </div>
          )}
        </article>
      </div>
    </div>
  )
}
