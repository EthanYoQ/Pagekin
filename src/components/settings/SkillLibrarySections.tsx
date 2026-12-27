import { useId } from 'react'
import { ChevronRight, MoreHorizontal, ScrollText } from 'lucide-react'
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
import { EmptyState } from '../ui/EmptyState'
import { Menu, type MenuGroupSpec } from '../ui/Menu'
import ProjectSettingsLock from './ProjectSettingsLock'
import {
  brokenBindingLabel,
  brokenBindingReason,
  canEditWritingSkillInPlace,
  formatCompatibilityReasons,
  languageLabel,
  localizedSkillDescription,
  localizedSkillLabel,
  shortIncompatibilitySummary,
  skillLabel,
  SOURCE_COPY,
  STAGE_COPY,
  STAGE_DESC,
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
  const baseId = useId()

  return (
    <ProjectSettingsLock>
      <section className="skills-section" aria-labelledby="writing-skill-bindings-title">
        <div className="skills-section-head">
          <h2 id="writing-skill-bindings-title" className="skills-section-title">
            {text('本作品的阶段 Skill', 'Stage skills for this book', 'この作品の工程別 Skill')}
          </h2>
        </div>
        {!hasOpenProject && (
          <p className="skills-section-note">
            {text('打开一部作品后，就能给各阶段选定 Skill。', 'Open a book to assign skills to each stage.', '作品を開くと各工程に Skill を割り当てられます。')}
          </p>
        )}
        <div className="stage-set-rows">
          {WRITING_SKILL_STAGES.map((stage) => {
            const diagnosis = stageDiagnoses[stage]
            const broken = diagnosis.status !== 'unbound' && diagnosis.status !== 'valid'
            const selectValue = stageSelectValue(diagnosis)
            const selectId = `${baseId}-stage-${stage}`
            const errorId = `${baseId}-stage-error-${stage}`
            return (
              <div key={stage} className="stage-set-row">
                <div>
                  <label htmlFor={selectId} className="stage-set-row-title">
                    {stageCopy(text, stage)}
                  </label>
                  <p className="stage-set-row-desc">{text(...STAGE_DESC[stage])}</p>
                </div>
                <div className="stage-set-row-ctl">
                  <select
                    id={selectId}
                    className="stage-select"
                    value={selectValue}
                    onChange={event => onUpdateBinding(stage, event.target.value)}
                    disabled={busy || !hasOpenProject}
                    aria-invalid={broken || undefined}
                    aria-describedby={broken ? errorId : undefined}
                    aria-label={text(`${STAGE_COPY[stage][0]} Skill`, `${STAGE_COPY[stage][1]} skill`, `${STAGE_COPY[stage][2]} Skill`)}
                  >
                    <option value="">{text('不启用', 'Disabled', '使用しない')}</option>
                    {broken && (
                      <option value={diagnosis.boundId} disabled>
                        {brokenBindingLabel(diagnosis, text)}
                      </option>
                    )}
                    {selectableSkills.map(skill => (
                      <option key={skill.skillId} value={skill.skillId}>
                        {localizedSkillLabel(skill, text)}
                      </option>
                    ))}
                  </select>
                </div>
                {broken && (
                  <div className="stage-set-row-extra">
                    <div
                      id={errorId}
                      role="alert"
                      aria-label={text(`${STAGE_COPY[stage][0]}失效绑定`, `${STAGE_COPY[stage][1]} invalid binding`, `${STAGE_COPY[stage][2]}の無効な割り当て`)}
                      className="skills-invalid-field"
                    >
                      <div className="skills-invalid-line">
                        <p className="skills-invalid-msg">
                          {text('这个 Skill 失效了，生成会被拦下。', 'This skill is invalid and blocks generation.', 'この Skill は無効なため生成できません。')}
                        </p>
                        <Button variant="text" size="sm" onClick={() => onUpdateBinding(stage, '')} disabled={busy}>
                          {text('清除绑定', 'Clear binding', '割り当てを解除')}
                        </Button>
                      </div>
                      <details className="skills-details">
                        <summary>
                          <ChevronRight size={14} aria-hidden />
                          <span>{text('查看原因', 'View reason', '理由を見る')}</span>
                        </summary>
                        <div className="skills-details-body">
                          <p>{brokenBindingReason(diagnosis, text)}</p>
                        </div>
                      </details>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>

      <section className="skills-section" aria-labelledby="writing-skill-library-title">
        <div className="skills-section-head">
          <h2 id="writing-skill-library-title" className="skills-section-title">
            {text('Skill 库', 'Skill library', 'Skill ライブラリ')}
          </h2>
          {visibleSkills.length > 0 && (
            <span className="skills-section-count">{visibleSkills.length}</span>
          )}
        </div>
        {visibleSkills.length === 0 ? (
          <EmptyState
            icon={<ScrollText />}
            heading={text('还没有可用的 Skill', 'No skills available', '利用できる Skill はありません')}
            description={text('从上方导入或新建一个写作 Skill。', 'Import or create a writing skill from the buttons above.', '上のボタンから執筆 Skill をインポートまたは作成できます。')}
            action={null}
          />
        ) : (
          <ul className="stage-set-models">
            {visibleSkills.map((skill) => {
              const activeStages = WRITING_SKILL_STAGES.filter((stage) => {
                const diagnosis = stageDiagnoses[stage]
                return diagnosis.status === 'valid' && diagnosis.skill.skillId === skill.skillId
              })
              const compatibilityReasons = writingSkillCompatibilityReasons(
                skill,
                hasOpenProject ? writingLanguage : undefined,
              )
              const effectiveCompatible = skill.writingSkill.compatible && compatibilityReasons.length === 0
              const displayLabel = localizedSkillLabel(skill, text)
              const rawLabel = skillLabel(skill)
              const canEditInPlace = canEditWritingSkillInPlace(skill)
              const activeStageText = activeStages.length > 0
                ? text(
                    `已用于 ${activeStages.map(stage => stageCopy(text, stage)).join('、')}`,
                    `Used in ${activeStages.map(stage => stageCopy(text, stage)).join(', ')}`,
                    `${activeStages.map(stage => stageCopy(text, stage)).join('・')}で使用中`,
                  )
                : null
              const metaLine = [
                languageLabel(skill.writingSkill.metadata.language, text),
                text(
                  `适合 ${stageCopy(text, skill.writingSkill.suggestedStage)}`,
                  `Best for ${stageCopy(text, skill.writingSkill.suggestedStage)}`,
                  `${stageCopy(text, skill.writingSkill.suggestedStage)}向け`,
                ),
                activeStageText,
              ].filter(Boolean).join(' · ')

              const menuGroups: MenuGroupSpec[] = [
                {
                  id: 'edit',
                  items: [
                    {
                      id: 'fork',
                      label: text('复制并编辑…', 'Copy & edit…', '複製して編集…'),
                      disabled: busy,
                      onSelect: () => onForkSkill(skill),
                    },
                    ...(canEditInPlace ? [{
                      id: 'edit-in-place',
                      label: text('编辑…', 'Edit…', '編集…'),
                      disabled: busy,
                      onSelect: () => onEditSkill(skill),
                    }] : []),
                  ],
                },
                ...(skill.source !== 'builtin' ? [{
                  id: 'danger',
                  tone: 'danger' as const,
                  items: [{
                    id: 'remove',
                    label: skill.source === 'user'
                      ? text('卸载…', 'Uninstall…', 'アンインストール…')
                      : text('删除…', 'Delete…', '削除…'),
                    disabled: busy || (skill.source === 'project' && !hasOpenProject),
                    onSelect: () => onRemoveSkill(skill),
                  }],
                }] : []),
              ]

              return (
                <li
                  key={skill.skillId}
                  data-skill-card={skill.skillId}
                  className="stage-set-model skills-card"
                  data-default={activeStages.length > 0 || undefined}
                >
                  <span className="stage-set-model-mark" aria-hidden="true">
                    <ScrollText size={16} />
                  </span>
                  <div className="stage-set-model-text">
                    <div className="stage-set-model-name">
                      <span>{displayLabel}</span>
                      <span className="skills-badge-muted">
                        {text(...SOURCE_COPY[skill.source])}
                      </span>
                    </div>
                    {localizedSkillDescription(skill, text) && (
                      <p className="skills-card-desc">{localizedSkillDescription(skill, text)}</p>
                    )}
                    <p className="stage-set-model-meta">{metaLine}</p>
                    {!effectiveCompatible && compatibilityReasons.length > 0 && (
                      <div className="skills-card-warn">
                        <span className="skills-card-warn-text">
                          {shortIncompatibilitySummary(compatibilityReasons, text)}
                        </span>
                        <details className="skills-details">
                          <summary>
                            <ChevronRight size={14} aria-hidden />
                            <span>{text('查看原因', 'View reason', '理由を見る')}</span>
                          </summary>
                          <div className="skills-details-body">
                            <p>{formatCompatibilityReasons(compatibilityReasons, text)}</p>
                          </div>
                        </details>
                      </div>
                    )}
                  </div>
                  <div className="skills-card-actions">
                    <Button
                      variant="text"
                      size="sm"
                      onClick={() => onViewSkill(skill)}
                      disabled={busy}
                      aria-label={text(`查看 ${displayLabel}`, `View ${displayLabel}`, `${displayLabel}を表示`)}
                    >
                      {text('查看', 'View', '表示')}
                    </Button>
                    <Menu
                      label={text(`「${rawLabel}」更多操作`, `More actions for ${rawLabel}`, `「${rawLabel}」のその他の操作`)}
                      icon={<MoreHorizontal size={14} aria-hidden="true" />}
                      size="sm"
                      align="end"
                      groups={menuGroups}
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </ProjectSettingsLock>
  )
}
