import { Eye, Lock } from 'lucide-react'
import {
  effectiveCharacterKnownChapter,
  effectivePublicRevealChapter,
  isStorySecretKnownByCharacter,
  type StorySecret,
} from '../../../shared/story-secrets'
import { useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { Button } from '../../ui/Button'
import { useStorySecrets } from '../setup/use-story-secrets'

export default function CharacterSecretsSummary({
  projectKey,
  characterId,
  characterName,
}: {
  projectKey: string
  characterId: string | undefined
  characterName: string
}) {
  const text = useLocaleStore(s => s.text)
  const { secrets, status } = useStorySecrets(projectKey)

  if (status !== 'ready' || secrets.length === 0 || !characterId) return null

  const known = secrets.filter(secret => isStorySecretKnownByCharacter(secret, characterId))
  const unknown = secrets.filter(secret => !isStorySecretKnownByCharacter(secret, characterId))

  const knownLabel = (secret: StorySecret) => {
    if (secret.visibility === 'public') return text('已公开', 'Public', '公開済み')
    if (secret.revealedInFinalizedChapter !== null) {
      return text(
        `第 ${secret.revealedInFinalizedChapter} 章已揭晓`,
        `Revealed Ch. ${secret.revealedInFinalizedChapter}`,
        `第${secret.revealedInFinalizedChapter}章で公開済み`,
      )
    }
    if (secret.publiclyKnownFromChapter === 1) {
      return text('第 1 章起公开', 'Public Ch. 1', '第1章で公開')
    }
    return text('知情者', 'Informed', '関係者')
  }

  const unknownLabel = (secret: StorySecret) => {
    const knownFrom = effectiveCharacterKnownChapter(secret, characterId)
    if (knownFrom !== null) {
      const publicFrom = effectivePublicRevealChapter(secret)
      if (publicFrom !== null && knownFrom === publicFrom) {
        return text(`第 ${knownFrom} 章起公开`, `Public Ch. ${knownFrom}`, `第${knownFrom}章で公開`)
      }
      return text(`第 ${knownFrom} 章起知晓`, `Learns Ch. ${knownFrom}`, `第${knownFrom}章から把握`)
    }
    if (secret.revealChapter !== null) {
      return text(`计划第 ${secret.revealChapter} 章揭晓`, `Reveal Ch. ${secret.revealChapter}`, `第${secret.revealChapter}章予定`)
    }
    return text('未定揭晓章', 'Reveal unset', '公開章未定')
  }

  return (
    <section className="cast-secrets" aria-label={text('角色知情视图', 'Character secret visibility', '人物の秘密把握状況')}>
      <div className="cast-secrets-head">
        <div>
          <h2 className="cast-secrets-title">{text('秘密知情视图', 'Story secret visibility', '物語の秘密の把握状況')}</h2>
          <p className="cast-secrets-note">
            {text(
              `按设定页登记的故事秘密，显示「${characterName}」当前知晓与未知的真相。`,
              `Shows which registered story secrets ${characterName} knows or does not know.`,
              `作品設定に登録された秘密のうち、「${characterName}」が知っているものと知らないものを表示します。`,
            )}
          </p>
        </div>
        <Button variant="text" size="sm" onClick={() => navigate({ kind: 'stage', stage: 'setup' })}>
          {text('去设定页管理', 'Manage in Setup', '設定ページで管理')}
        </Button>
      </div>

      <div className="cast-secrets-columns">
        <div className="cast-secrets-col">
          <h3 className="cast-secrets-col-title" data-kind="known">
            <Eye size={13} aria-hidden="true" />
            {text(`已知真相（${known.length}）`, `Known (${known.length})`, `把握済み（${known.length}）`)}
          </h3>
          {known.length > 0 ? (
            <ul className="cast-secrets-list">
              {known.map(secret => (
                <li key={secret.id} className="cast-secrets-item">
                  <span className="cast-secrets-item-title">{secret.title}</span>
                  <span className="cast-secrets-item-meta">{knownLabel(secret)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="cast-secrets-empty">{text('暂无已知秘密', 'No known secrets', '把握済みの秘密はありません')}</p>
          )}
        </div>

        <div className="cast-secrets-col">
          <h3 className="cast-secrets-col-title" data-kind="unknown">
            <Lock size={13} aria-hidden="true" />
            {text(`视角禁区（${unknown.length}）`, `Unknown (${unknown.length})`, `未把握（${unknown.length}）`)}
          </h3>
          {unknown.length > 0 ? (
            <ul className="cast-secrets-list">
              {unknown.map(secret => (
                <li key={secret.id} className="cast-secrets-item">
                  <span className="cast-secrets-item-title">{secret.title}</span>
                  <span className="cast-secrets-item-meta">{unknownLabel(secret)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="cast-secrets-empty">{text('无未公开禁区', 'No hidden secrets', '未把握の秘密はありません')}</p>
          )}
        </div>
      </div>
    </section>
  )
}
