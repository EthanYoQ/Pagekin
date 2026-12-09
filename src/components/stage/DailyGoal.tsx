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
  const [goal, setGoal] = useState(0)
  const savedGoal = useRef(0)
  const latestSave = useRef(0)
  const savedOrder = useRef(0)

  useEffect(() => {
    let alive = true
    void ipc.invoke('writing-stats:read').then(next => { if (alive) setSnapshot(next) }, () => {})
    void ipc.invoke('config:get').then(config => {
      if (!alive) return
      savedGoal.current = config?.dailyWordGoal ?? 0
      setGoal(savedGoal.current)
    }, () => {})
    const stop = ipc.on('writing-stats:changed', setSnapshot)
    return () => { alive = false; stop() }
  }, [projectPath])

  const today = snapshot?.today
  useEffect(() => {
    const timer = setInterval(() => {
      if (localDay(new Date()) !== today) void ipc.invoke('writing-stats:read').then(setSnapshot, () => {})
    }, DAY_CHECK_MS)
    return () => clearInterval(timer)
  }, [today])

  const saveGoal = async (next: number) => {
    const order = ++latestSave.current
    setGoal(next)
    const saved = await ipc.invoke('config:set', { dailyWordGoal: next }).then(result => result.success, () => false)
    if (saved && order > savedOrder.current) {
      savedOrder.current = order
      savedGoal.current = next
    }
    if (order !== latestSave.current || saved) return true
    setGoal(savedGoal.current)
    return false
  }
  return { snapshot, goal, saveGoal }
}

function GoalField({ goal, unit, onSave }: { goal: number; unit: string; onSave: (goal: number) => Promise<boolean> }) {
  const text = useLocaleStore(s => s.text)
  const [goalInput, setGoalInput] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const goalId = useId()

  const changeGoal = (value: string) => {
    setGoalInput(value)
    const parsed = Number(value)
    if (value.trim() === '' || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > GOAL_LIMIT) return
    setFailed(false)
    void onSave(parsed).then(saved => {
      if (saved) return
      setFailed(true)
      setGoalInput(null)
    })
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
        value={goalInput ?? String(goal)}
        onChange={event => changeGoal(event.target.value)}
        onBlur={() => setGoalInput(null)}
      />
      <span>{unit}</span>
      {failed
        ? <em role="alert">{text('目标没能保存，已恢复原来的目标。请稍后再改一次。', 'Couldn’t save the goal, so the previous one is back. Try again in a moment.', '目標を保存できなかったため、元の目標に戻しました。少し待ってからもう一度変更してください。')}</em>
        : <em>{text('设为 0 表示不设目标', 'Set 0 for no goal', '0 にすると目標なし')}</em>}
    </div>
  )
}

const totalOf = (row: WritingDayRow | undefined) => (row ? row.author + row.ai : 0)

export default function DailyGoal() {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(activeInterfaceLocale)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const writingLanguage = useProjectStore(s => s.currentProject?.novelConfig.writingLanguage)
  const { snapshot, goal, saveGoal } = useWritingStats(projectPath)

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
      trigger={{
        className: 'stage-goal',
        size: 'sm',
        content: <>{goal > 0 && <ProgressRing size={18} stroke={2} ratio={todayTotal / goal} />}<span className="stage-goal-text">{progress}</span></>,
      }}
    >
      <GoalField goal={goal} unit={unit} onSave={saveGoal} />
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
