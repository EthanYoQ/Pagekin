import { Eye, EyeOff } from 'lucide-react'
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
    return text('知情', 'Knows', '把握済み')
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
      return text(
        `第 ${secret.revealChapter} 章揭晓前不会写漏`,
        `Hidden until Ch. ${secret.revealChapter}`,
        `第${secret.revealChapter}章まで伏せる`,
      )
    }
    return text('还不知道', 'Does not know yet', '未把握')
  }

  return (
    <div
      className="cast-field cast-secrets-field"
      role="region"
      aria-label={text(`${characterName}知道的秘密`, `Secrets known by ${characterName}`, `${characterName}が知っている秘密`)}
    >
      <div className="cast-field-label">
        <span>{text('知道的秘密', 'Secrets known', '知っている秘密')}</span>
        <Button variant="text" size="sm" onClick={() => navigate({ kind: 'stage', stage: 'setup' })}>
          {text('在设定页管理', 'Manage in Setup', '設定ページで管理')}
        </Button>
      </div>
      <ul className="cast-secrets-list">
        {known.map(secret => (
          <li key={secret.id} className="cast-secrets-row" data-known="true">
            <Eye size={14} className="cast-secrets-icon" aria-hidden="true" />
            <span className="cast-secrets-row-title">{secret.title}</span>
            <span className="cast-secrets-row-status">{knownLabel(secret)}</span>
          </li>
        ))}
        {unknown.map((secret, index) => (
          <li
            key={secret.id}
            className="cast-secrets-row"
            data-known="false"
            data-group-start={(known.length > 0 && index === 0) || undefined}
          >
            <EyeOff size={14} className="cast-secrets-icon" aria-hidden="true" />
            <span className="cast-secrets-row-title">{secret.title}</span>
            <span className="cast-secrets-row-status">{unknownLabel(secret)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
