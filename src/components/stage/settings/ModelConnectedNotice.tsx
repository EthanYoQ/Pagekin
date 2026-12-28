import type { ModelProfile } from '../../../shared/ipc-channels'
import { resolveModelProfileReasoningSource } from '../../../shared/provider-presets'
import { isAutoProbeControlledCoverage, isAutoProbeCoverageComplete, isAutoProbeRecordFresh, isMatchingAutoProbeRecord } from '../../../shared/reasoning-auto-probe'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { Notice } from '../../ui/Notice'

export default function ModelConnectedNotice({ model }: { model: ModelProfile }) {
  const text = useLocaleStore(s => s.text)
  const autoProbePhase = useLLMStore(s => s.autoProbeStates[model.id]?.phase)
  const name = model.name || model.modelName

  const isRunning = autoProbePhase === 'running'
  const record = model.reasoningAutoProbe
  const status = !isRunning && record && isMatchingAutoProbeRecord(model) && isAutoProbeRecordFresh(record)
    ? record.status : undefined
  const showProbed = (status === 'probed' || !record && autoProbePhase === 'probed') && resolveModelProfileReasoningSource(model) === 'probed'
  const fullCoverage = showProbed && isAutoProbeCoverageComplete(model)
  const controlledCoverage = showProbed && isAutoProbeControlledCoverage(model)

  return (
    <Notice tone="ok" title={text(`「${name}」已连通`, `“${name}” is connected`, `「${name}」に接続できました`)}>
      {isRunning && (
        <p data-auto-probe-notice="running">
          {text(
            '正在自动适配思考控制（会发送几次很短的测试请求）…',
            'Adapting reasoning control automatically (a few short test requests will be sent)…',
            '思考制御を自動で調整しています（短いテストリクエストを数回送信します）…',
          )}
        </p>
      )}
      {status === 'non-reasoning' && (
        <p data-auto-probe-notice="non-reasoning">
          {text('未检测到思考输出。', 'No reasoning output was detected.', '思考出力は検出されませんでした。')}
        </p>
      )}
      {(status === 'uncontrollable' || status === 'unobservable') && (
        <p data-auto-probe-notice={status}>
          {text('未能验证思考控制，生成时仍会使用安全上限。', 'Reasoning control could not be verified. Safety limits still apply.', '思考制御を確認できませんでした。生成時の安全上限は引き続き適用されます。')}
        </p>
      )}
      {showProbed && (
        <p data-auto-probe-notice={fullCoverage ? 'probed-full' : controlledCoverage ? 'probed-capped' : 'probed-partial'}>
          {fullCoverage
            ? text(
                '已自动适配思考控制，后续按各环节推荐档位运行。',
                'Reasoning control adapted automatically. Each stage will use its recommended level.',
                '思考制御を自動で調整しました。各工程は推奨レベルで動作します。',
              )
            : controlledCoverage
              ? text(
                  '已自动适配思考控制，将按模型已验证的就近安全档位运行。',
                  'Reasoning control adapted automatically. Stages will use the closest verified safe level.',
                  '思考制御を自動で調整しました。各工程は検証済みの安全な近似レベルで動作します。',
                )
              : text(
                  '已自动适配思考控制（部分环节仍按服务商默认）。',
                  'Reasoning control adapted automatically (some stages still use provider default).',
                  '思考制御を自動で調整しました（一部の工程はプロバイダーのデフォルトのままです）。',
                )}
        </p>
      )}
    </Notice>
  )
}
