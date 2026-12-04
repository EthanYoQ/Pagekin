import { FileText, FolderOpen, Play, ExternalLink } from 'lucide-react'
import type { ToolArtifact } from '../../../services/agent/tool-registry'
import { useLocaleStore } from '../../../stores/locale-store'
import { openArtifactInEditor } from './artifact-open'

interface Props {
  artifact: ToolArtifact
}

function ArtifactIcon({ type }: { type: ToolArtifact['type'] }) {
  switch (type) {
    case 'file_created':
      return <FileText size={13} />
    case 'file_modified':
      return <FolderOpen size={13} />
    case 'workflow_started':
      return <Play size={13} />
    case 'tab_opened':
      return <ExternalLink size={13} />
    default:
      return <FileText size={13} />
  }
}

function typeLabel(
  type: ToolArtifact['type'],
  text: ReturnType<typeof useLocaleStore.getState>['text'],
): string {
  switch (type) {
    case 'file_created': return text('新建文件', 'New file', '新規ファイル')
    case 'file_modified': return text('已修改', 'Modified', '変更済み')
    case 'workflow_started': return text('工作流', 'Workflow', 'ワークフロー')
    case 'tab_opened': return text('已打开', 'Opened', '表示済み')
    default: return ''
  }
}

export default function ArtifactCard({ artifact }: Props) {
  const { type, name } = artifact
  const text = useLocaleStore(s => s.text)

  const handleClick = () => { void openArtifactInEditor(artifact) }

  return (
    <div className="artifact-card" onClick={handleClick}>
      <div className="artifact-icon">
        <ArtifactIcon type={type} />
      </div>
      <span className="artifact-name">{name}</span>
      <span className="artifact-type">{typeLabel(type, text)}</span>
    </div>
  )
}
