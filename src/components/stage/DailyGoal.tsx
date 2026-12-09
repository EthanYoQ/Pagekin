import { useEffect, useId, useRef, useState } from 'react'
import { ipc } from '../../services/ipc-client'
import { draftUnitName } from '../../shared/draft-units'
import { resolveWritingLanguage } from '../../shared/writing-language'
import { dayDate, localDay, type WritingDayRow, type WritingStatsSnapshot } from '../../shared/writing-stats'
import { activeInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { useProjectStore } from '../../stores/project-store'
import { Popover } from '../ui/Popover'
import { ProgressRing } from './ProgressRing'

const GOAL_LIMIT = 1_000_000
const DAY_CHECK_MS = 60_000

function useWritingStats(projectPath: string | undefined) {
  const [snapshot, setSnapshot] = useState<WritingStatsSnapshot | null>(null)

  useEffect(() => {
    let alive = true
    let broadcasts = 0
    let today: string | undefined
    const show = (next: WritingStatsSnapshot) => {
      today = next.today
      setSnapshot(next)
    }
    const read = () => {
      const startedAt = broadcasts
      void ipc.invoke('writing-stats:read').then(next => { if (alive && startedAt === broadcasts) show(next) }, () => {})
    }
    read()
    const stop = ipc.on('writing-stats:changed', next => {
      broadcasts += 1
      show(next)
    })
    const timer = setInterval(() => { if (localDay(new Date()) !== today) read() }, DAY_CHECK_MS)
    return () => {
      alive = false
      stop()
      clearInterval(timer)
    }
  }, [projectPath])

  return snapshot
}

interface GoalState {
  saved: number
  pending: number | null
  failed: boolean
}

function useDailyGoal() {
  const [state, setState] = useState<GoalState>({ saved: 0, pending: null, failed: false })
  const saving = useRef(false)
  const queued = useRef<number | null>(null)
  const savedThisSession = useRef(false)

  useEffect(() => {
    let alive = true
    void ipc.invoke('config:get').then(config => {
      if (alive && !savedThisSession.current) setState(current => ({ ...current, saved: config?.dailyWordGoal ?? 0 }))
    }, () => {})
    return () => { alive = false }
  }, [])

  const send = async (next: number) => {
    saving.current = true
    const saved = await ipc.invoke('config:set', { dailyWordGoal: next }).then(result => result.success, () => false)
    if (saved) savedThisSession.current = true
    const after = queued.current
    queued.current = null
    setState(current => ({ saved: saved ? next : current.saved, pending: after, failed: after === null && !saved }))
    if (after === null) saving.current = false
    else void send(after)
  }

  const commit = (next: number) => {
    if (next === (state.pending ?? state.saved)) return
    setState(current => ({ ...current, pending: next, failed: false }))
    if (saving.current) queued.current = next
    else void send(next)
  }

  const dismissFailure = () => setState(current => (current.failed ? { ...current, failed: false } : current))

  return { goal: state.pending ?? state.saved, failed: state.failed, commit, dismissFailure }
}

function GoalField({ goal, failed, unit, onCommit }: { goal: number; failed: boolean; unit: string; onCommit: (goal: number) => void }) {
  const text = useLocaleStore(s => s.text)
  const [draft, setDraft] = useState<string | null>(null)
  const cancelled = useRef(false)
  const goalId = useId()

  const finish = () => {
    const parsed = Number(draft)
    if (!cancelled.current && draft !== null && draft.trim() !== '' && Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= GOAL_LIMIT) onCommit(parsed)
    cancelled.current = false
    setDraft(null)
  }

  return (
    <div className="stage-goal-setting">
      <label htmlFor={goalId}>{text('每日目标', 'Daily goal', '毎日の目標')}</label>
      <input
        id={goalId}
        className="pi-input"
        type="number"
        min={0}
        max={GOAL_LIMIT}
        step={100}
        value={draft ?? String(goal)}
        onChange={event => setDraft(event.target.value)}
        onKeyDownCapture={event => { if (event.key === 'Escape') cancelled.current = true }}
        onKeyDown={event => { if (event.key === 'Enter') finish() }}
        onBlur={finish}
      />
      <span>{unit}</span>
      {failed
        ? <em role="alert">{text('目标没能保存，已恢复原来的目标。请稍后再改一次。', 'Couldn’t save the goal, so the previous one is back. Try again in a moment.', '目標を保存できなかったため、元の目標に戻しました。少し待ってからもう一度変更してください。')}</em>
        : <em>{text('按 Enter 保存，设为 0 表示不设目标', 'Press Enter to save. Set 0 for no goal', 'Enter で保存。0 にすると目標なし')}</em>}
    </div>
  )
}

const totalOf = (row: WritingDayRow | undefined) => (row ? row.author + row.ai : 0)

export default function DailyGoal() {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(activeInterfaceLocale)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const writingLanguage = useProjectStore(s => s.currentProject?.novelConfig.writingLanguage)
  const snapshot = useWritingStats(projectPath)
  const { goal, failed, commit, dismissFailure } = useDailyGoal()

  const unit = draftUnitName(resolveWritingLanguage(writingLanguage), locale)
  const number = new Intl.NumberFormat(locale)
  const rows = snapshot?.recent ?? []
  const todayTotal = totalOf(rows.at(-1))
  const progress = goal > 0
    ? text(`今日 ${number.format(todayTotal)} / ${number.format(goal)} ${unit}`, `Today ${number.format(todayTotal)} / ${number.format(goal)} ${unit}`, `今日 ${number.format(todayTotal)} / ${number.format(goal)} ${unit}`)
    : text(`今日 ${number.format(todayTotal)} ${unit}`, `Today ${number.format(todayTotal)} ${unit}`, `今日 ${number.format(todayTotal)} ${unit}`)
  const widest = Math.max(1, ...rows.map(totalOf))
  const dayLabel = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' })

  return (
    <Popover
      label={progress}
      title={text('每日写作', 'Daily writing', '毎日の執筆')}
      align="end"
      onClose={dismissFailure}
      trigger={{
        className: 'stage-goal',
        size: 'sm',
        content: <>{goal > 0 && <ProgressRing size={18} stroke={2} ratio={todayTotal / goal} />}<span className="stage-goal-text">{progress}</span></>,
      }}
    >
      <GoalField goal={goal} failed={failed} unit={unit} onCommit={commit} />
      {rows.every(row => totalOf(row) === 0)
        ? <p className="stage-goal-empty">{text('今天还没开始写。保存正文后，这里会按天记下字数。', 'Nothing written yet today. Save a chapter and your daily count shows up here.', '今日はまだ書いていません。本文を保存すると、ここに日ごとの字数が記録されます。')}</p>
        : (
          <div className="stage-goal-days">
            <div className="stage-goal-legend">
              <span data-side="author">{text('手写（含编辑器里采用的改写）', 'By you (incl. accepted editor rewrites)', '手書き（エディターで採用した書き換えを含む）')}</span>
              <span data-side="ai">{text('AI 整章生成与修稿合并', 'AI chapter drafts and merged revisions', 'AI の章生成と推敲の反映')}</span>
            </div>
            <ol className="stage-goal-list">
              {rows.map((row, index) => (
                <li key={row.day} className="stage-goal-row" aria-current={index === rows.length - 1 ? 'date' : undefined}>
                  <span className="stage-goal-day">{dayLabel.format(dayDate(row.day))}</span>
                  <span className="stage-goal-bar" aria-hidden="true">
                    <span data-side="author" style={{ width: `${(row.author / widest) * 100}%` }} />
                    <span data-side="ai" style={{ width: `${(row.ai / widest) * 100}%` }} />
                  </span>
                  <span className="stage-goal-count">{number.format(totalOf(row))}</span>
                </li>
              ))}
            </ol>
          </div>
        )}
      <p className="stage-goal-note">{text('按本机日期计。导入的稿子不计入。', 'Counted by this computer’s date. Imported chapters are not counted.', 'このパソコンの日付で数えます。取り込んだ原稿は数えません。')}</p>
    </Popover>
  )
}
