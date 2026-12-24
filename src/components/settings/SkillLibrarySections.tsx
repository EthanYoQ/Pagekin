import {
  Copy,
  Eye,
  OctagonAlert,
  Pencil,
  Trash2,
} from 'lucide-react'
import type { WritingLanguage } from '../../shared/writing-language'
import {
  WRITING_SKILL_STAGES,
  type WritingSkillStage,
} from '../../shared/writing-skills'
import type { LoadedSkill } from '../../services/agent/skill-registry'
import {
  writingSkillCompatibilityReasons,
  type StageBindingDiagnosis,
} from '../../services/agent/writing-skill-bindings'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { NativeSelect } from '../ui/NativeSelect'
import ProjectSettingsLock from './ProjectSettingsLock'
import { SETTINGS_FIELD } from './settings-field'
import { cn } from '../../lib/utils'
import {
  brokenBindingLabel,
  brokenBindingReason,
  canEditWritingSkillInPlace,
  formatBytes,
  formatCompatibilityReasons,
  localizedSkillDescription,
  localizedSkillLabel,
  skillLabel,
  SOURCE_COPY,
  STAGE_COPY,
  stageCopy,
  stageSelectValue,
} from './skill-settings-model'

export function SkillLibrarySections({
  busy,
  hasOpenProject,
  writingLanguage,
  visibleSkills,
  selectableSkills,
  stageDiagnoses,
  onUpdateBinding,
  onViewSkill,
  onForkSkill,
  onEditSkill,
  onRemoveSkill,
}: {
  busy: boolean
  hasOpenProject: boolean
  writingLanguage: WritingLanguage
  visibleSkills: readonly LoadedSkill[]
  selectableSkills: readonly LoadedSkill[]
  stageDiagnoses: Record<WritingSkillStage, StageBindingDiagnosis>
  onUpdateBinding: (stage: WritingSkillStage, skillId: string) => void
  onViewSkill: (skill: LoadedSkill) => void
  onForkSkill: (skill: LoadedSkill) => void
  onEditSkill: (skill: LoadedSkill) => void
  onRemoveSkill: (skill: LoadedSkill) => void
}) {
  const text = useLocaleStore(state => state.text)

  return (
    <ProjectSettingsLock>
      <section className="space-y-3" aria-labelledby="writing-skill-bindings-title">
        <div>
          <h3 id="writing-skill-bindings-title" className="text-sm font-semibold text-[var(--ink)]">
            {text('当前项目阶段绑定', 'Current project stage bindings', 'このプロジェクトの工程別割り当て')}
          </h3>
          <p className="mt-1 text-xs text-[var(--ink-3)]">
            {hasOpenProject
              ? text('每个阶段最多启用一个 Skill；工作流启动时会冻结当次内容。', 'Each stage uses at most one skill; its content is frozen when the workflow starts.', '各工程に割り当てられる Skill は1つまでです。実行開始時の内容をその回の実行が終わるまで使います。')
              : text('请先打开项目再绑定 Skill。', 'Open a project to bind skills.', 'プロジェクトを開いてから Skill を割り当ててください。')}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {WRITING_SKILL_STAGES.map((stage) => {
            const diagnosis = stageDiagnoses[stage]
            const broken = diagnosis.status !== 'unbound' && diagnosis.status !== 'valid'
            const selectValue = stageSelectValue(diagnosis)
            return (
              <div key={stage} className="space-y-1.5">
                <label className="block space-y-1 text-xs text-[var(--ink-2)]">
                  <span>{stageCopy(text, stage)}</span>
                  <NativeSelect
                    className={cn(SETTINGS_FIELD, broken && 'border-[var(--danger-line)] text-[var(--danger)]')}
                    value={selectValue}
                    onChange={event => onUpdateBinding(stage, event.target.value)}
                    disabled={busy || !hasOpenProject}
                    aria-invalid={broken || undefined}
                    aria-label={text(`${STAGE_COPY[stage][0]} Skill`, `${STAGE_COPY[stage][1]} skill`, `${STAGE_COPY[stage][2]} Skill`)}
                  >
                    <option value="">{text('不启用', 'Disabled', '使用しない')}</option>
                    {broken && (
                      <option value={diagnosis.boundId} disabled>
                        {brokenBindingLabel(diagnosis, text)}
                      </option>
                    )}
                    {selectableSkills.map(skill => (
                      <option key={skill.skillId} value={skill.skillId}>{localizedSkillLabel(skill, text)}</option>
                    ))}
                  </NativeSelect>
                </label>
                {broken && (
                  <div
                    role="alert"
                    aria-label={text(`${STAGE_COPY[stage][0]}失效绑定`, `${STAGE_COPY[stage][1]} invalid binding`, `${STAGE_COPY[stage][2]}の無効な割り当て`)}
                    className="rounded-[var(--radius-lg)] border border-[var(--danger-line)] bg-[var(--danger-soft)] px-3 py-2.5 text-xs"
                  >
                    <div className="flex items-start gap-2">
                      <OctagonAlert size={15} aria-hidden className="mt-0.5 shrink-0 text-[var(--danger)]" />
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="font-medium text-[var(--danger)]">
                          {text('当前绑定已失效，生成将无法开始', 'This binding is invalid and blocks generation', 'この割り当ては無効なため生成を開始できません')}
                        </p>
                        <p className="break-words leading-5 text-[var(--ink)]">
                          {brokenBindingReason(diagnosis, text)}
                        </p>
                      </div>
                    </div>
                    <div className="mt-2 flex justify-end">
                      <Button variant="danger" size="sm" onClick={() => onUpdateBinding(stage, '')} disabled={busy}>
                        <Trash2 size={13} aria-hidden />
                        {text('清除失效绑定', 'Clear invalid binding', '無効な割り当てを解除')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>

      <section className="space-y-2" aria-labelledby="writing-skill-library-title">
        <h3 id="writing-skill-library-title" className="text-sm font-semibold text-[var(--ink)]">
          {text('Skill 库', 'Skill library', 'Skill ライブラリ')}
        </h3>
        {visibleSkills.length === 0 ? (
          <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--rule)] py-8 text-center text-xs text-[var(--ink-3)]">
            {text('暂无可用 Skill', 'No skills available', '利用できる Skill はありません。')}
          </div>
        ) : visibleSkills.map((skill) => {
          const activeStages = WRITING_SKILL_STAGES.filter((stage) => {
            const diagnosis = stageDiagnoses[stage]
            return diagnosis.status === 'valid' && diagnosis.skill.skillId === skill.skillId
          })
          const compatibilityReasons = writingSkillCompatibilityReasons(
            skill,
            hasOpenProject ? writingLanguage : undefined,
          )
          const effectiveCompatible = skill.writingSkill.compatible && compatibilityReasons.length === 0
          const damaged = compatibilityReasons.includes('bundle-damaged')
          let statusLabel = text('不兼容', 'Incompatible', '非対応')
          if (effectiveCompatible) statusLabel = text('兼容', 'Compatible', '対応')
          else if (damaged) statusLabel = text('已损坏', 'Damaged', '破損')
          const displayLabel = localizedSkillLabel(skill, text)
          const rawLabel = skillLabel(skill)
          const canEditInPlace = canEditWritingSkillInPlace(skill)

          return (
            <div key={skill.skillId} className="flex flex-wrap items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--rule)] bg-[var(--paper)] px-4 py-3">
              <div className="min-w-0 flex-1 basis-60">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-[var(--ink)]">{displayLabel}</span>
                  <span className="rounded-full bg-[var(--sunken)] px-2 py-0.5 text-[0.68rem] text-[var(--ink-3)]">
                    {text(SOURCE_COPY[skill.source][0], SOURCE_COPY[skill.source][1], SOURCE_COPY[skill.source][2])}
                  </span>
                  <span className={`text-[0.68rem] ${effectiveCompatible ? 'text-[var(--ok)]' : 'text-[var(--warn)]'}`}>
                    {statusLabel}
                  </span>
                </div>
                <p className="mt-1 text-xs leading-5 text-[var(--ink-3)]">{localizedSkillDescription(skill, text)}</p>
                {!effectiveCompatible && compatibilityReasons.length > 0 && (
                  <p className="mt-1 text-xs leading-5 text-[var(--ink-2)]">
                    {formatCompatibilityReasons(compatibilityReasons, text)}
                  </p>
                )}
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[0.7rem] text-[var(--ink-2)]">
                  <span>{text('版本', 'Version', 'バージョン')}: {skill.metadata.version ?? '—'}</span>
                  <span>{text('语言', 'Language', '言語')}: {skill.writingSkill.metadata.language}</span>
                  <span>{text('大小', 'Size', 'サイズ')}: {formatBytes(skill.writingSkill.utf8Bytes)}</span>
                  <span>{text('启用阶段', 'Enabled stage', '使用する工程')}: {activeStages.length ? activeStages.map(stage => stageCopy(text, stage)).join(text('、', ', ', '、')) : text('未启用', 'None', '未使用')}</span>
                </div>
              </div>
              <Button
                variant="text"
                size="sm"
                onClick={() => onViewSkill(skill)}
                disabled={busy}
                aria-label={text(`查看 ${displayLabel}`, `View ${displayLabel}`, `${displayLabel}を表示`)}
              >
                <Eye size={13} aria-hidden />
                {text('查看', 'View', '表示')}
              </Button>
              <Button
                variant="text"
                size="sm"
                onClick={() => onForkSkill(skill)}
                disabled={busy}
                aria-label={text(`复制并编辑 ${displayLabel}…`, `Copy & edit ${displayLabel}…`, `${displayLabel}を複製して編集…`)}
              >
                <Copy size={13} aria-hidden />
                {text('复制并编辑…', 'Copy & edit…', '複製して編集…')}
              </Button>
              {canEditInPlace && (
                <Button
                  variant="text"
                  size="sm"
                  onClick={() => onEditSkill(skill)}
                  disabled={busy}
                  aria-label={text(`编辑 ${rawLabel}`, `Edit ${rawLabel}`, `${rawLabel}を編集`)}
                >
                  <Pencil size={13} aria-hidden />
                  {text('编辑…', 'Edit…', '編集…')}
                </Button>
              )}
              {skill.source !== 'builtin' && (
                <Button
                  variant="icon"
                  size="sm"
                  onClick={() => onRemoveSkill(skill)}
                  disabled={busy || (skill.source === 'project' && !hasOpenProject)}
                  aria-label={skill.source === 'user'
                    ? text(`卸载 ${rawLabel}`, `Uninstall ${rawLabel}`, `${rawLabel}をアンインストール`)
                    : text(`删除 ${rawLabel}`, `Delete ${rawLabel}`, `${rawLabel}を削除`)}
                >
                  <Trash2 size={14} />
                </Button>
              )}
            </div>
          )
        })}
      </section>
    </ProjectSettingsLock>
  )
}
