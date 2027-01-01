import { useEffect, useRef } from 'react'
import { pluralEn } from '../../../shared/plural-en'
import { useCharacterStore } from '../../../stores/character-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { Button } from '../../ui/Button'
import { Notice } from '../../ui/Notice'
import { useCharacterRepairs } from '../run/use-character-repairs'
import { refreshStageWork } from '../use-stage-work'
import CharacterProfile from './CharacterProfile'
import CharacterRoster from './CharacterRoster'
import CharacterSuggestions from './CharacterSuggestions'

function useRefreshSpineOnRosterChange(): void {
  const revision = useCharacterStore(s => s.rosterRevision)
  const seen = useRef(revision)
  useEffect(() => {
    if (revision === null || revision === seen.current) return
    seen.current = revision
    void refreshStageWork(useLocaleStore.getState().text)
  }, [revision])
}

function CharacterRepairsNotice() {
  const text = useLocaleStore(s => s.text)
  const { records } = useCharacterRepairs()
  if (records.length === 0) return null
  const count = records.length
  return (
    <div className="cast-repairs-notice">
      <Notice
        tone="warn"
        title={text(
          `有 ${count} 章定稿的角色状态尚待补修`,
          `${count} finalized ${pluralEn(count, 'chapter')} still ${pluralEn(count, 'needs', 'need')} character state repair`,
          `${count}章の定稿で人物状態の補修が残っています`,
        )}
        actions={(
          <Button
            variant="secondary"
            size="sm"
            onClick={() => navigate({ kind: 'run', facet: 'output' })}
          >
            {text('前往待修清单', 'Open repair list', '補修一覧を開く')}
          </Button>
        )}
      >
        {text(
          '角色名单尚未同步这些章节的最新状态，可前往待修清单补修',
          'The cast may not reflect those chapters yet. Open the repair list to update them.',
          '登場人物一覧にこれらの章の最新状態が未反映です。補修一覧から補修できます',
        )}
      </Notice>
    </div>
  )
}

export default function StageCharacters({ projectKey }: { projectKey: string }) {
  const text = useLocaleStore(s => s.text)
  useRefreshSpineOnRosterChange()
  return (
    <div className="cast-page" role="region" aria-label={text('角色名单', 'Cast', '登場人物一覧')}>
      <CharacterRepairsNotice />
      <CharacterSuggestions />
      <div className="cast-body">
        <CharacterRoster projectKey={projectKey} />
        <CharacterProfile projectKey={projectKey} />
      </div>
    </div>
  )
}
